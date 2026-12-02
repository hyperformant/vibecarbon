/**
 * Hetzner Cloud DNS Operations
 *
 * DNS management through the Hetzner Cloud API (api.hetzner.cloud/v1).
 * Uses the same API token as server operations — no additional credentials needed.
 *
 * The Cloud API uses `/zones/{id}/rrsets` for record management (not `/records`).
 * Updates are ATOMIC via POST .../rrsets/{name}/{type}/actions/set_records —
 * never delete + create when the rrset exists (that gap had authoritative
 * NODATA mid-rewrite, which downstream resolvers negative-cache for the SOA
 * minimum TTL). PUT on rrsets is not the update endpoint (422); delete +
 * create survives only as the fallback for a failed action or a TTL change.
 *
 * API Documentation: https://docs.hetzner.cloud/
 */

import {
  bearerHeaders,
  bearerJsonHeaders,
  pairDeleteResult,
  relativeToFqdn,
  setupApexAndWildcard,
  setupHaRecords,
  wholeZone,
  writeARecords,
} from './dns-backend-helpers.js';
import { fetchWithRetry } from './fetch-retry.js';
import { HetznerProvider } from './providers/hetzner.js';
import { listHetznerPages } from './providers/hetzner-pagination.js';

const API_BASE = HetznerProvider.API_BASE;

// Default TTL for HA records (low for fast failover propagation)
const HA_TTL = 60;
// Default TTL for standard records (low to prevent stale DNS between test runs)
const DEFAULT_TTL = 60;

// ============================================================================
// HELPERS
// ============================================================================

// Hetzner applies rrset writes asynchronously: the write returns an Action
// that is still "running" while the old value is served. A write is done, and
// what it returns is what the rrset holds (the failover flip judges the rrset
// by it, upsertApexAndWildcard), only once the Action reads `success`.
const ACTION_POLL_MS = 500;
const ACTION_DEADLINE_MS = 60_000;

/**
 * Wait for the Cloud API Action a DNS write returned to finish. This awaits
 * completion against a fixed deadline; it does not re-issue the write.
 *
 * @param {string} apiToken
 * @param {{ id: number|string, status?: string, error?: { message?: string } }|undefined} action
 * @returns {Promise<void>}
 */
async function awaitAction(apiToken, action) {
  if (!action || action.id == null || action.status === 'success') return;
  const deadline = Date.now() + ACTION_DEADLINE_MS;
  let current = action;
  while (true) {
    if (current.status === 'error') {
      throw new Error(
        `Hetzner DNS action ${action.id} failed: ${current.error?.message || 'unknown error'}`,
      );
    }
    if (current.status === 'success') return;
    if (Date.now() >= deadline) {
      throw new Error(
        `Hetzner DNS action ${action.id} did not finish within ${ACTION_DEADLINE_MS / 1000}s`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, ACTION_POLL_MS));
    const response = await fetchWithRetry(`${API_BASE}/actions/${action.id}`, {
      headers: bearerHeaders(apiToken),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(
        `Hetzner DNS API error: ${error.error?.message || response.statusText} (HTTP ${response.status}) while waiting on action ${action.id}`,
      );
    }
    current = (await response.json()).action ?? current;
  }
}

/**
 * Convert an FQDN to a zone-relative name for the Hetzner DNS API.
 *
 * Hetzner DNS records use names relative to the zone:
 *   example.com       (zone: example.com)  → "@"
 *   *.example.com     (zone: example.com)  → "*"
 *   sub.example.com   (zone: example.com)  → "sub"
 *   a.b.example.com   (zone: example.com)  → "a.b"
 *
 * @param {string} fqdn - Fully qualified domain name
 * @param {string} zoneName - Zone name (e.g. "example.com")
 * @returns {string} Zone-relative record name
 */
function fqdnToRelative(fqdn, zoneName) {
  // Strip trailing dots
  const clean = fqdn.replace(/\.$/, '');
  const zone = zoneName.replace(/\.$/, '');

  if (clean === zone) return '@';
  if (clean === `*.${zone}`) return '*';
  if (clean.endsWith(`.${zone}`)) {
    return clean.slice(0, -(zone.length + 1));
  }
  // If no match, return as-is (caller may have already passed a relative name)
  return clean;
}

// zoneId → zone name, so the uniform record CRUD (which receives only a
// zoneId, like every other backend) doesn't refetch the zone per call.
// Zone names are immutable on Hetzner (rename = delete + recreate with a
// new id), so a process-lifetime cache is safe.
const zoneNameCache = new Map();

async function zoneNameForId(apiToken, zoneId) {
  const cached = zoneNameCache.get(zoneId);
  if (cached) return cached;
  const zone = await getZone(apiToken, zoneId);
  zoneNameCache.set(zoneId, zone.name);
  return zone.name;
}

// The most pages one listing reads, and each listing's page size: 5,000 zones,
// 10,000 rrsets. Both walks used to follow next_page with no bound.
const MAX_PAGES = 100;
const ZONES_PER_PAGE = 50;
const RRSETS_PER_PAGE = 100;

/**
 * Every row of a paged listing, or an error: a page that failed and a walk
 * past MAX_PAGES both throw, since part of the list would read as "no such
 * zone" or "no record at that name".
 * @param {string} apiToken
 * @param {string} path - e.g. '/zones'
 * @param {string} key - response array key (e.g. 'zones')
 * @param {number} perPage
 * @param {string} pastGuard - the error a walk past MAX_PAGES throws
 * @returns {Promise<object[]>}
 */
async function listWhole(apiToken, path, key, perPage, pastGuard) {
  const { items, complete, status } = await listHetznerPages({
    path,
    key,
    token: apiToken,
    perPage,
    maxPages: MAX_PAGES,
    apiBase: API_BASE,
    fetchImpl: fetchWithRetry,
  });
  if (complete) return items;
  throw new Error(
    status === undefined ? pastGuard : `Hetzner DNS API error: HTTP ${status} listing ${key}`,
  );
}

// ============================================================================
// LOW-LEVEL API FUNCTIONS
// ============================================================================

/**
 * Get all DNS zones in the Hetzner Cloud project.
 *
 * @param {string} apiToken - Hetzner Cloud API token
 * @returns {Promise<Array>} Array of zone objects
 */
export async function getZones(apiToken) {
  return listWhole(
    apiToken,
    '/zones',
    'zones',
    ZONES_PER_PAGE,
    `the Hetzner project has more than ${MAX_PAGES * ZONES_PER_PAGE} zones, more than vibecarbon reads`,
  );
}

/**
 * Get a single DNS zone by ID.
 *
 * @param {string} apiToken - Hetzner Cloud API token
 * @param {string} zoneId - Zone ID
 * @returns {Promise<object>} Zone object (includes `name`)
 */
export async function getZone(apiToken, zoneId) {
  const response = await fetchWithRetry(`${API_BASE}/zones/${zoneId}`, {
    headers: bearerHeaders(apiToken),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(`Hetzner DNS API error: ${error.error?.message || response.statusText}`);
  }

  const data = await response.json();
  return data.zone;
}

/**
 * List all rrsets (record sets) in a DNS zone.
 *
 * @param {string} apiToken - Hetzner Cloud API token
 * @param {string} zoneId - Zone ID
 * @returns {Promise<Array>} Array of rrset objects
 */
export async function getRrsets(apiToken, zoneId) {
  return listWhole(
    apiToken,
    `/zones/${zoneId}/rrsets`,
    'rrsets',
    RRSETS_PER_PAGE,
    wholeZone(true, MAX_PAGES * RRSETS_PER_PAGE).pastGuard,
  );
}

/**
 * Create or update a DNS record (uniform backend contract: FQDN in,
 * zone-relative conversion internal, `value` field).
 *
 * Uses the /rrsets endpoint. If a matching rrset (same type + name) exists,
 * deletes it first then creates a new one (PUT is not supported on rrsets).
 *
 * @param {string} apiToken - Hetzner Cloud API token
 * @param {string} zoneId - Zone ID
 * @param {object} config - Record config
 * @param {string} config.type - Record type (A, AAAA, CNAME, etc.)
 * @param {string} config.name - Record name (FQDN — converted to relative internally)
 * @param {string} config.value - Record value (e.g. IP address)
 * @param {number} [config.ttl] - TTL in seconds (default: DEFAULT_TTL = 60)
 * @returns {Promise<object>} Created rrset object
 */
export async function createDNSRecord(apiToken, zoneId, config) {
  const { type, name, value, ttl = DEFAULT_TTL } = config;
  const zoneName = await zoneNameForId(apiToken, zoneId);
  const relativeName = fqdnToRelative(name, zoneName);

  const existing = await getRrsets(apiToken, zoneId);
  const match = existing.find((r) => r.type === type && r.name === relativeName);

  if (match) {
    // ATOMIC in-place replace via the set_records action. The old path here
    // was delete + create ("PUT is not supported") — but PUT's 422 says
    // "can't update records with THIS endpoint" because the update lives at
    // POST .../rrsets/{name}/{type}/actions/set_records (live-verified
    // 2026-08-29: 201, command set_rrset_records, value replaced, TTL kept).
    // The delete+create window had the authoritative servers answering
    // NODATA for the name mid-rewrite, and any resolver that queried inside
    // it cached that nothing-answer for the zone's SOA minimum TTL (3600s) —
    // e4 2026-08-29: an intermediary resolver poisoned mid-verify broke the
    // browser check for an hour against a healthy deploy. Atomic replace
    // closes the window; delete + create remains only as the fallback when
    // the action itself fails (and for a TTL change, which set_records
    // does not touch).
    const canSetInPlace = (match.ttl ?? ttl) === ttl;
    if (canSetInPlace) {
      const setResponse = await fetchWithRetry(
        `${API_BASE}/zones/${zoneId}/rrsets/${relativeName}/${type}/actions/set_records`,
        {
          method: 'POST',
          headers: bearerJsonHeaders(apiToken),
          body: JSON.stringify({ records: [{ value }] }),
        },
      );
      if (setResponse.ok) {
        const data = await setResponse.json().catch(() => ({}));
        await awaitAction(apiToken, data.action);
        return data.rrset ?? { name: relativeName, type, ttl, records: [{ value }] };
      }
      // Fall through to delete + create — better a brief gap than a failure.
    }
    const delResponse = await fetchWithRetry(
      `${API_BASE}/zones/${zoneId}/rrsets/${relativeName}/${type}`,
      {
        method: 'DELETE',
        headers: bearerHeaders(apiToken),
      },
    );
    if (!delResponse.ok) {
      const error = await delResponse.json().catch(() => ({}));
      throw new Error(
        `Failed to remove existing DNS record: ${error.error?.message || delResponse.statusText}`,
      );
    }
    await awaitAction(apiToken, (await delResponse.json().catch(() => ({}))).action);
  }

  // Create new rrset
  const response = await fetchWithRetry(`${API_BASE}/zones/${zoneId}/rrsets`, {
    method: 'POST',
    headers: bearerJsonHeaders(apiToken),
    body: JSON.stringify({
      name: relativeName,
      type,
      ttl,
      records: [{ value }],
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(`Failed to create DNS record: ${error.error?.message || response.statusText}`);
  }

  const data = await response.json();
  await awaitAction(apiToken, data.action);
  return data.rrset;
}

/** @typedef {import('./dns-backend-helpers.js').ARecord} ARecord */

/**
 * An rrset's values as ARecords. Hetzner keys an rrset by (name, type) (every
 * endpoint addresses it as `/rrsets/{name}/{type}`) and a write replaces the
 * set whole, so each value carries that key as its id: the set a write
 * returned names every record at the name, and the list can hold no other.
 * @param {{records?: Array<{value?: unknown}>}|null|undefined} rrset
 * @param {string} relativeName
 * @param {string} type
 * @returns {ARecord[]}
 */
function rrsetARecords(rrset, relativeName, type) {
  const id = `${relativeName}/${type}`;
  return (Array.isArray(rrset?.records) ? rrset.records : [])
    .filter((rec) => typeof rec?.value === 'string')
    .map((rec) => ({ id, value: rec.value }));
}

/**
 * Every A record at a name as the zone's rrset list shows it (rrsetARecords).
 * Empty when the name has no A rrset. A list can lag a write, so the failover
 * flip uses it only to find records other than the ones it wrote
 * (flipAndVerifyDns); on Hetzner the written set is all of them.
 *
 * @param {string} apiToken
 * @param {string} zoneId - Zone ID
 * @param {string} name - Record name (FQDN)
 * @returns {Promise<ARecord[]>}
 */
export async function readARecords(apiToken, zoneId, name) {
  const zoneName = await zoneNameForId(apiToken, zoneId);
  const relativeName = fqdnToRelative(name, zoneName);
  const rrsets = await getRrsets(apiToken, zoneId);
  return rrsets
    .filter((r) => r.type === 'A' && r.name === relativeName)
    .flatMap((r) => rrsetARecords(r, relativeName, 'A'));
}

/**
 * Every A record in the zone whose value is `address`, by fully qualified
 * name. The deploy asks before it releases an address the domain used to
 * point at (lib/deploy/k8s/retired-reserved-ip.js): a record outside the
 * apex and the wildcard, one the user added, would hand its name to whoever
 * the address goes to next. Throws when the zone's records cannot be listed.
 *
 * @param {string} apiToken
 * @param {string} zoneId - Zone identity
 * @param {string} address - an IPv4 address
 * @returns {Promise<string[]>} sorted, each name once
 */
export async function findARecordsAt(apiToken, zoneId, address) {
  const zoneName = await zoneNameForId(apiToken, zoneId);
  const rrsets = await getRrsets(apiToken, zoneId);
  const names = rrsets
    .filter((r) => r.type === 'A' && (r.records ?? []).some((rec) => rec.value === address))
    .map((r) => relativeToFqdn(r.name, zoneName));
  return [...new Set(names)].sort();
}

/**
 * A record delete the DNS API refused: the record still exists. A 404 is a
 * record already gone, never one of these. destroy reports each as a leak.
 * @typedef {{name: string, target: string, reason: string}} DnsDeleteFailure
 */

/**
 * Delete a DNS rrset by FQDN and type — but only if every value in the
 * rrset belongs to this caller's stack.
 *
 * Hetzner stores DNS records as rrsets (one row per name+type, with an
 * array of values). The destroy path historically wiped the rrset
 * unconditionally, which was fine for single-tenant zones but blasted
 * shared zones when e2e scenarios reused the same root domain
 * (the 2026-05-16 matrix saw compose-ha's destroy zero compose's
 * `e1.carbonstack.dev` mid-verify).
 *
 * Ownership rule:
 *   - If every value in the rrset is in `ownedIps`, DELETE the rrset.
 *   - If any value is NOT owned, preserve the entire rrset (we don't
 *     PATCH out individual records — Hetzner's API forces delete+recreate
 *     anyway, and a stale recreate risks dropping the others' values).
 *   - If `ownedIps` is empty, preserve (safer default when envConfig
 *     has no IPs to verify against).
 *
 * Result shape is the uniform backend contract (counts, like
 * cloudflare-dns.js — Hetzner's all-or-nothing rrset semantics map onto
 * it as: deleted = every value in the rrset when the delete fires, else
 * 0 with the unowned values in `skippedTargets`).
 *
 * @param {string} apiToken - Hetzner Cloud API token
 * @param {string} zoneId - Zone ID
 * @param {string} name - Record name (FQDN)
 * @param {string[]} ownedIps - IPs that belong to this caller's stack
 * @param {string} [type='A'] - Record type
 * @returns {Promise<{deleted: number, skipped: number, total: number, skippedTargets: string[], failed: DnsDeleteFailure[]}>}
 */
export async function deleteDNSRecord(apiToken, zoneId, name, ownedIps, type = 'A') {
  const zoneName = await zoneNameForId(apiToken, zoneId);
  const relativeName = fqdnToRelative(name, zoneName);

  // Inspect the rrset before deleting. The list endpoint surfaces all
  // values for a (name, type) tuple as a single rrset row.
  const rrsets = await getRrsets(apiToken, zoneId);
  const match = rrsets.find((r) => r.type === type && r.name === relativeName);

  if (!match) {
    return { deleted: 0, skipped: 0, total: 0, skippedTargets: [], failed: [] };
  }

  const values = (match.records || []).map((r) => r.value);
  const owned = new Set(ownedIps || []);
  const unowned = values.filter((v) => !owned.has(v));

  if (unowned.length > 0) {
    // At least one value belongs to someone else — leave the whole rrset
    // alone. Surfaces to the caller so they can log what was preserved.
    return {
      deleted: 0,
      skipped: unowned.length,
      total: values.length,
      skippedTargets: unowned,
      failed: [],
    };
  }

  const response = await fetchWithRetry(
    `${API_BASE}/zones/${zoneId}/rrsets/${relativeName}/${type}`,
    {
      method: 'DELETE',
      headers: bearerHeaders(apiToken),
    },
  );

  // One rrset DELETE, all or nothing; a 404 is the rrset already gone.
  const fqdn = String(name).replace(/\.$/, '');
  const refused = !response.ok && response.status !== 404;
  return {
    deleted: response.ok ? values.length : 0,
    skipped: 0,
    total: values.length,
    skippedTargets: [],
    failed: refused
      ? values.map((target) => ({ name: fqdn, target, reason: `HTTP ${response.status}` }))
      : [],
  };
}

/**
 * Delete the apex + wildcard A-record pair for a domain, ownership-filtered
 * (same `ownedIps` contract as `deleteDNSRecord` above). Uniform-contract
 * twin of cloudflare-dns.js's deleteApexAndWildcard: deploy always creates
 * both records, so every destroy path must delete both too — the destroy
 * paths used to hand-roll this pair per site, which is how the wildcard
 * orphan class (M3 Task 9i) happened on the Cloudflare side.
 *
 * @param {string} apiToken - Hetzner Cloud API token
 * @param {string} zoneId - Zone ID
 * @param {string} domain - Apex domain (the wildcard record is `*.<domain>`)
 * @param {string[]} ownedIps - IPs that belong to this caller's stack
 * @returns {Promise<{deletedAny: boolean, preservedTargets: string[], failed: DnsDeleteFailure[]}>}
 */
export async function deleteApexAndWildcard(apiToken, zoneId, domain, ownedIps) {
  const [root, wildcard] = await Promise.all([
    deleteDNSRecord(apiToken, zoneId, domain, ownedIps),
    deleteDNSRecord(apiToken, zoneId, `*.${domain}`, ownedIps),
  ]);
  return pairDeleteResult(root, wildcard);
}

/**
 * Create/update the apex + wildcard A records for a domain, both pointed at
 * the same IP (HA_TTL). Shared by scale.js's post-scale DNS update and
 * failover.js's `HA_DNS_STRATEGIES.hetzner.updateDns` — both flows repoint
 * every subdomain (api, registry, ...) at whichever server IP is currently
 * primary. Extracted in C6b; behavior is unchanged from the two call
 * sites' former inline copies.
 *
 * Returns what each write says the rrset now holds (rrsetARecords). Creating
 * an rrset answers with it under `rrset`. set_records answers with the Action
 * alone, and createDNSRecord waits for it: `success` is Hetzner's word that
 * the set holds exactly the records sent, so those are what it returns. The
 * failover flip judges the records it wrote by this, not by the list.
 *
 * @param {object} auth
 * @param {string} auth.token - Hetzner Cloud API token
 * @param {string} auth.zoneId - DNS zone ID
 * @param {string} domain - Apex domain (the wildcard record is `*.<domain>`)
 * @param {string} ip - Target IP address
 * @returns {Promise<Record<string, ARecord[]>>} by name: the apex, then the wildcard
 */
export async function upsertApexAndWildcard(auth, domain, ip) {
  const { token, zoneId } = auth;
  const zoneName = await zoneNameForId(token, zoneId);
  return writeARecords(
    [
      { type: 'A', name: domain, value: ip, ttl: HA_TTL },
      { type: 'A', name: `*.${domain}`, value: ip, ttl: HA_TTL },
    ],
    async (config) =>
      rrsetARecords(
        await createDNSRecord(token, zoneId, config),
        fqdnToRelative(config.name, zoneName),
        config.type,
      ),
  );
}

// ============================================================================
// HIGH-LEVEL SETUP FUNCTIONS
// ============================================================================

/**
 * Set up Hetzner DNS for a simple single-server deployment.
 * Creates root A and wildcard A records.
 *
 * @param {string} apiToken - Hetzner Cloud API token
 * @param {string} zoneId - DNS zone ID
 * @param {string} domain - Domain name (e.g. "app.example.com")
 * @param {string} serverIp - Server IP address
 * @param {object} [options] - Options
 * @param {Function} [options.onProgress] - Progress callback (skips internal spinners)
 * @returns {Promise<object>} Setup result, without the record (the other
 *   backends return theirs; nothing reads it)
 */
export async function setupSimple(apiToken, zoneId, domain, serverIp, options = {}) {
  return setupApexAndWildcard({
    label: 'Hetzner',
    domain,
    ip: serverIp,
    ttl: DEFAULT_TTL,
    write: (config) => createDNSRecord(apiToken, zoneId, config),
    withRecord: false,
    onProgress: options.onProgress,
  });
}

/**
 * Set up Hetzner DNS for an HA deployment.
 * Creates root A and wildcard A records pointing to the primary server,
 * with a low TTL for fast failover propagation.
 *
 * Note: Hetzner DNS has no health checks or load balancers.
 * Failover is triggered manually via `vibecarbon failover`.
 *
 * @param {string} apiToken - Hetzner Cloud API token
 * @param {string} zoneId - DNS zone ID
 * @param {string} domain - Domain name
 * @param {Array} servers - Array of { name, ip } objects (primary first)
 * @param {{onProgress?: (msg: string) => void}} [options] - onProgress: the
 *   caller owns the line, so no spinner of our own starts
 * @returns {Promise<object>} Setup result
 */
export async function setupHA(apiToken, zoneId, domain, servers, options = {}) {
  return setupHaRecords({
    label: 'Hetzner',
    domain,
    servers,
    ttl: HA_TTL,
    write: (config) => createDNSRecord(apiToken, zoneId, config),
    onProgress: options.onProgress,
  });
}
