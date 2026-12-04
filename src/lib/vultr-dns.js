/**
 * Vultr DNS through API v2 (api.vultr.com/v2), with the instance API key.
 *
 * The zone id is the domain NAME (`/v2/domains/{dns-domain}/records`);
 * `getZones` returns `{id, name}` with both the same, to match the id-keyed
 * backends. Pagination is a cursor whose end is an EMPTY STRING, walked by
 * walkVultrCursor (providers/vultr.js). PATCH answers 204 with no body, so an
 * update returns the record it wrote.
 *
 * The reference gives no minimum ttl; we send 60 and the e2e propagation check
 * would catch a floor. The apex is written as the empty string, and reads
 * match either the relative or the fully-qualified name, so an update never
 * becomes a duplicate create.
 */

import {
  aRecordsAt,
  bearerHeaders,
  bearerJsonHeaders,
  deleteOwnedRecords,
  dnsBackend,
  matching,
  RECORD_TTL,
  toRelativeName,
  wholeZone,
} from './dns-backend-helpers.js';
import { fetchWithRetry } from './fetch-retry.js';
import { WALK_MAX_PAGES, WALK_PAGE_SIZE, walkVultrCursor } from './providers/vultr.js';

const API_BASE = 'https://api.vultr.com/v2';

// ============================================================================
// HELPERS
// ============================================================================

/**
 * Convert an FQDN to a zone-relative name for the Vultr DNS API.
 *
 *   example.com      (zone: example.com) → ""   (apex is the empty string)
 *   *.example.com    (zone: example.com) → "*"
 *   sub.example.com  (zone: example.com) → "sub"
 *   a.b.example.com  (zone: example.com) → "a.b"
 *
 * @param {string} fqdn - Fully qualified domain name
 * @param {string} zoneName - Zone name (e.g. "example.com")
 * @returns {string} Zone-relative record name
 */
function fqdnToRelative(fqdn, zoneName) {
  return toRelativeName(fqdn, zoneName, '');
}

/**
 * Vultr's error envelope is `{error, status}`; the same shape every
 * VultrProvider call site already unwraps. Never interpolate the token.
 * @param {Response} response
 * @param {string} prefix
 * @returns {Promise<Error>}
 */
async function apiError(response, prefix) {
  const body = await response.json().catch(() => ({}));
  return new Error(`${prefix}: ${body.error || response.statusText || `HTTP ${response.status}`}`);
}

/**
 * Cursor-paginated collection walk (Vultr's `meta.links.next` idiom), through
 * walkVultrCursor (providers/vultr.js): Vultr's per_page maximum,
 * 500, and a 20-page guard, 10,000 records, far beyond any zone we manage. A
 * page that fails throws the API's error. Past the guard the walk stops: by
 * default with what it has read, or, given `pastGuard`, by throwing it, for a
 * caller that must not take part of the collection for the whole
 * (deleteDNSRecord).
 *
 * @param {string} apiToken
 * @param {string} path - e.g. '/domains'
 * @param {string} key - response array key (e.g. 'domains')
 * @param {string} errorPrefix
 * @param {{pastGuard?: string}} [options] - the error a walk past the guard throws
 * @returns {Promise<object[]>}
 */
async function walkCursor(apiToken, path, key, errorPrefix, { pastGuard } = {}) {
  const walk = await walkVultrCursor({ headers: bearerHeaders(apiToken) }, path, key);
  if (walk.response) throw await apiError(walk.response, errorPrefix);
  if (!walk.complete && pastGuard) throw new Error(pastGuard);
  return walk.items;
}

/**
 * Every record in a zone.
 * @param {string} apiToken
 * @param {string} zoneName - the domain name (Vultr's zone identity)
 * @param {{whole?: boolean}} [options] - whole: throw rather than return
 *   part of a zone longer than the walk reads
 * @returns {Promise<object[]>}
 */
async function getRecords(apiToken, zoneName, { whole = false } = {}) {
  return walkCursor(
    apiToken,
    `/domains/${zoneName}/records`,
    'records',
    'Vultr DNS API error',
    wholeZone(whole, WALK_MAX_PAGES * WALK_PAGE_SIZE),
  );
}

// ============================================================================
// LOW-LEVEL API FUNCTIONS
// ============================================================================

/**
 * Get all DNS zones (domains) in the Vultr account.
 *
 * @param {string} apiToken - Vultr API key
 * @returns {Promise<Array<{id: string, name: string}>>}
 */
export async function getZones(apiToken) {
  const domains = await walkCursor(apiToken, '/domains', 'domains', 'Vultr DNS API error');
  // The name IS the id on Vultr — see the module header.
  return domains.map((d) => ({ id: d.domain, name: d.domain }));
}

/**
 * Create or update a DNS record.
 *
 * Update-or-create, never blind-create: a second deploy into the same zone
 * must repoint the existing record rather than stack a second A record beside
 * it (two A records at the apex would round-robin traffic at a dead IP).
 *
 * @param {string} apiToken - Vultr API key
 * @param {string} zoneId - Zone identity — the domain NAME on Vultr
 * @param {object} config
 * @param {string} config.type - Record type (A, AAAA, CNAME, ...)
 * @param {string} config.name - Record name (FQDN — converted to relative here)
 * @param {string} config.value - Record value (e.g. IP address)
 * @param {number} [config.ttl] - TTL in seconds (default 60)
 * @returns {Promise<object>} The created/updated record
 */
export async function createDNSRecord(apiToken, zoneId, config) {
  const { type, name, value, ttl = RECORD_TTL } = config;
  const relativeName = fqdnToRelative(name, zoneId);

  const existing = await getRecords(apiToken, zoneId);
  const match = matching(existing, relativeName, String(name).replace(/\.$/, ''), type)[0];

  const headers = bearerJsonHeaders(apiToken);

  if (match) {
    // PATCH takes only the mutable attributes — `type` is fixed at create.
    const response = await fetchWithRetry(`${API_BASE}/domains/${zoneId}/records/${match.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ name: relativeName, data: value, ttl }),
    });
    if (!response.ok) throw await apiError(response, 'Failed to update DNS record');
    // 204 No Content — there is no body to parse, so report what we wrote.
    return { ...match, name: relativeName, data: value, ttl };
  }

  const response = await fetchWithRetry(`${API_BASE}/domains/${zoneId}/records`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ type, name: relativeName, data: value, ttl }),
  });
  if (!response.ok) throw await apiError(response, 'Failed to create DNS record');
  const data = await response.json();
  return data.record;
}

/** @typedef {import('./dns-backend-helpers.js').ARecord} ARecord */

/**
 * Every A record at a name, with its id, as the zone's record list shows it.
 * Empty when the name has no A record; a stale second record must stay
 * visible. A list can lag a write, so the failover flip uses it only to find
 * records other than the ones it wrote (flipAndVerifyDns).
 *
 * @param {string} apiToken
 * @param {string} zoneId - Zone identity
 * @param {string} name - Record name (FQDN)
 * @returns {Promise<ARecord[]>}
 */
export async function readARecords(apiToken, zoneId, name) {
  const records = await getRecords(apiToken, zoneId);
  return aRecordsAt(records, fqdnToRelative(name, zoneId), name);
}

/** @typedef {import('./dns-backend-helpers.js').DnsDeleteFailure} DnsDeleteFailure */

/**
 * Delete a DNS record, but only if its target IP belongs to this caller.
 *
 * One row per record, so ownership is filtered per record (count shape). A
 * record is ours only if its `data` is in `ownedIps`; others are kept and
 * listed in `skippedTargets`. An empty `ownedIps` refuses every delete
 * (2026-05-16: a destroy zeroed a neighbour's record in a shared zone).
 * Reads the whole zone or throws, so a partial read never reports a live
 * record gone; destroy reports the throw as a leak.
 *
 * @param {string} apiToken - Vultr API key
 * @param {string} zoneId - Zone identity — the domain NAME on Vultr
 * @param {string} name - Record name (FQDN)
 * @param {string[]} ownedIps - IPs that belong to this caller's stack
 * @param {string} [type='A'] - Record type
 * @returns {Promise<{deleted: number, skipped: number, total: number, skippedTargets: string[], failed: DnsDeleteFailure[]}>}
 */
export async function deleteDNSRecord(apiToken, zoneId, name, ownedIps, type = 'A') {
  const all = await getRecords(apiToken, zoneId, { whole: true });
  return deleteOwnedRecords(
    all,
    { relativeName: fqdnToRelative(name, zoneId), name, type, ownedIps },
    (record) =>
      fetchWithRetry(`${API_BASE}/domains/${zoneId}/records/${record.id}`, {
        method: 'DELETE',
        headers: bearerHeaders(apiToken),
      }),
  );
}

// setupSimple, setupHA, upsertApexAndWildcard and deleteApexAndWildcard, from
// this backend's record writer and delete (dnsBackend). The POST answers with
// the record under `record` (`id`, `data`). The PATCH answers 204 with no body:
// that 2xx is Vultr's word that the record it addressed by id now holds the
// address sent, and createDNSRecord returns it so. The failover flip judges
// the records it wrote by these.
export const { setupSimple, setupHA, upsertApexAndWildcard, deleteApexAndWildcard } = dnsBackend({
  label: 'Vultr',
  records: (token, zoneId) => ({
    write: (config) => createDNSRecord(token, zoneId, config),
    remove: (name, ownedIps) => deleteDNSRecord(token, zoneId, name, ownedIps),
  }),
});
