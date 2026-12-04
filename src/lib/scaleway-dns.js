/**
 * Scaleway DNS (domain/v2beta1), with the secret key sent as `X-Auth-Token`.
 * Three differences, pinned in tests/unit/lib/scaleway-dns.test.ts:
 *  1. `zoneId` is the zone NAME; zoneName() rejoins `domain` + `subdomain`.
 *  2. Every change is one PATCH of the zone's records (`changes`), deletes
 *     too; a pair's PATCHes run in sequence, since each bumps the zone serial.
 *  3. A domain must be onboarded as an external domain first (403 "domain not
 *     found" until then; scaleway-guided-setup.js onboardDomain). Validate the
 *     `_scaleway-challenge` TXT FIRST, then move the nameservers: moved first,
 *     the challenge can never resolve and validation deadlocks.
 * TTL 60 is accepted as-is. Never call DeleteExternalDomain on destroy: the
 * domain is account-level and serves every environment in the zone.
 */

import {
  aRecordsAt,
  dnsBackend,
  matching,
  pairDeleteResult,
  RECORD_TTL,
  recordsOwnedAt,
  toRelativeName,
  wholeZone,
} from './dns-backend-helpers.js';
import { fetchWithRetry } from './fetch-retry.js';

const API_BASE = 'https://api.scaleway.com';
const DOMAIN_API = `${API_BASE}/domain/v2beta1`;

// Scaleway paginates with page/page_size and reports `total_count`. 100 is
// accepted on every collection here; the walk stops on a short page, so the
// guard only exists so a server-side pagination bug can't spin a deploy
// forever. 100 x 20 = 2000 records, far beyond any zone we manage.
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

/** Scaleway's nameservers — where an onboarded domain must be delegated. */
export const NAMESERVERS = ['ns0.dom.scw.cloud', 'ns1.dom.scw.cloud'];

/**
 * The TXT record name that proves ownership of an external domain. Written in
 * the domain's CURRENT (non-Scaleway) DNS zone — which is a host we may or may
 * not hold a credential for; see dns-provider.js#locateDomainBackend.
 */
export const EXTERNAL_DOMAIN_CHALLENGE_NAME = '_scaleway-challenge';

/**
 * How long Scaleway keeps re-checking for the ownership TXT before deleting
 * the registration outright ("If it has not been set within 48 hours, the
 * external domain will be deleted from the service" —
 * docs-content add-external-domain.mdx). The separate 14-day ceiling covers
 * the whole process including the nameserver move.
 */
export const VALIDATION_WINDOW_HOURS = 48;
export const ONBOARDING_WINDOW_DAYS = 14;

// ============================================================================
// HELPERS
// ============================================================================

/**
 * Convert an FQDN to a zone-relative name for the Scaleway DNS API.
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
 * The zone's own name, rejoined from Scaleway's split representation. A root
 * zone reports an EMPTY `subdomain`; a delegated child reports the label.
 * @param {{domain: string, subdomain?: string}} zone
 * @returns {string}
 */
function zoneName(zone) {
  const sub = String(zone.subdomain ?? '').trim();
  return sub ? `${sub}.${zone.domain}` : zone.domain;
}

/** @param {string} apiToken */
function authHeaders(apiToken) {
  // The SECRET key alone authenticates the REST path — same header every
  // ScalewayProvider call site uses. Never interpolate it into a URL or error.
  return { 'X-Auth-Token': apiToken };
}

/** @param {string} apiToken */
function jsonHeaders(apiToken) {
  return { ...authHeaders(apiToken), 'Content-Type': 'application/json' };
}

/**
 * Scaleway's error envelope is `{message, type, resource, fields}` (scw/errors.go).
 * A 403 "domain not found" is the single most confusing one this backend can
 * produce — it does NOT mean the credential is wrong, it means the account does
 * not manage that domain yet — so it gets the onboarding pointer attached.
 * Never interpolate the token.
 * @param {Response} response
 * @param {string} prefix
 * @returns {Promise<Error>}
 */
async function apiError(response, prefix) {
  const body = await response.json().catch(() => ({}));
  const message = body.message || response.statusText || `HTTP ${response.status}`;
  const hint =
    response.status === 403 && /domain not found/i.test(String(body.message ?? ''))
      ? ', Scaleway does not manage this domain yet. Add it as an external domain and prove ' +
        `ownership with a ${EXTERNAL_DOMAIN_CHALLENGE_NAME} TXT record first (vibecarbon offers ` +
        'this when it finds no zone for your domain).'
      : '';
  return new Error(`${prefix}: ${message}${hint}`);
}

/**
 * Walk a page/page_size collection to completion. Scaleway reports
 * `total_count`, but the terminating condition here is a SHORT PAGE — that
 * works whether or not the count is present and cannot loop on a stale count.
 * Past MAX_PAGES full pages the walk stops: by default with what it has read,
 * or, given `pastGuard`, by throwing it, for a caller that must not take part
 * of the collection for the whole (deleteDNSRecord). Such a
 * walk reads one page more first: a collection of exactly MAX_PAGES full
 * pages ends on a short (empty) page there and is whole, not past the guard.
 *
 * @param {string} apiToken
 * @param {string} path - e.g. '/dns-zones'
 * @param {string} key - response array key (e.g. 'dns_zones')
 * @param {string} errorPrefix
 * @param {{pastGuard?: string}} [options] - the error a walk past the guard throws
 * @returns {Promise<object[]>}
 */
async function walkPages(apiToken, path, key, errorPrefix, { pastGuard } = {}) {
  const items = [];
  const lastPage = pastGuard ? MAX_PAGES + 1 : MAX_PAGES;

  for (let page = 1; page <= lastPage; page++) {
    const response = await fetchWithRetry(
      `${DOMAIN_API}${path}?page=${page}&page_size=${PAGE_SIZE}`,
      { headers: authHeaders(apiToken) },
    );

    if (!response.ok) throw await apiError(response, errorPrefix);

    const data = await response.json();
    const rows = Array.isArray(data[key]) ? data[key] : [];
    items.push(...rows);

    if (rows.length < PAGE_SIZE) return items;
  }

  if (pastGuard) throw new Error(pastGuard);
  return items;
}

/**
 * Every record in a zone.
 * @param {string} apiToken
 * @param {string} zone - the zone NAME (Scaleway's zone identity)
 * @param {{whole?: boolean}} [options] - whole: throw rather than return
 *   part of a zone longer than the walk reads
 * @returns {Promise<object[]>}
 */
async function getRecords(apiToken, zone, { whole = false } = {}) {
  return walkPages(
    apiToken,
    `/dns-zones/${zone}/records`,
    'records',
    'Scaleway DNS API error',
    wholeZone(whole, MAX_PAGES * PAGE_SIZE),
  );
}

/**
 * TXT payloads travel QUOTED on this API (`"token"`, not `token`) — the shape
 * a live add was verified in. Everything else (A/AAAA/CNAME) is sent verbatim.
 * Idempotent: an already-quoted value is left alone.
 * @param {string} type
 * @param {string} value
 * @returns {string}
 */
function wireData(type, value) {
  const raw = String(value);
  if (type !== 'TXT') return raw;
  return raw.startsWith('"') && raw.endsWith('"') ? raw : `"${raw}"`;
}

/**
 * The one mutation primitive: PATCH the zone's records with a `changes` array.
 * Returns the raw Response so callers choose their own failure posture —
 * creates throw, deletes swallow (the sibling contract).
 *
 * @param {string} apiToken
 * @param {string} zone - the zone NAME
 * @param {object[]} changes - RecordChange items (add / set / delete / clear)
 * @returns {Promise<Response>}
 */
async function patchChanges(apiToken, zone, changes) {
  return fetchWithRetry(`${DOMAIN_API}/dns-zones/${zone}/records`, {
    method: 'PATCH',
    headers: jsonHeaders(apiToken),
    body: JSON.stringify({ changes }),
  });
}

// ============================================================================
// LOW-LEVEL API FUNCTIONS
// ============================================================================

/**
 * Get all DNS zones in the Scaleway account.
 *
 * Deliberately NOT filtered by `project_id`: the dedicated-Project doctrine
 * (see scaleway-guided-setup.js) governs where SERVERS land, but a zone parked
 * in a sibling Project is still perfectly usable for DNS, and hiding it would
 * strand an operator whose domain has been managed for years.
 *
 * @param {string} apiToken - Scaleway secret key
 * @returns {Promise<Array<{id: string, name: string}>>}
 */
export async function getZones(apiToken) {
  const zones = await walkPages(apiToken, '/dns-zones', 'dns_zones', 'Scaleway DNS API error');
  // The name IS the id on Scaleway — see the module header.
  return zones.map((z) => ({ id: zoneName(z), name: zoneName(z) }));
}

/**
 * Create or update a DNS record.
 *
 * Update-or-create, never blind-create: a second deploy into the same zone
 * must repoint the existing record rather than stack a second A record beside
 * it (two A records at the apex would round-robin traffic at a dead IP). The
 * update is a `set` keyed on the existing record's id; the create is an `add`.
 *
 * @param {string} apiToken - Scaleway secret key
 * @param {string} zoneId - Zone identity — the zone NAME on Scaleway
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
  const record = { name: relativeName, type, ttl, data: wireData(type, value) };

  const existing = await getRecords(apiToken, zoneId);
  const match = matching(existing, relativeName, String(name).replace(/\.$/, ''), type)[0];

  const response = await patchChanges(apiToken, zoneId, [
    match ? { set: { id: match.id, records: [record] } } : { add: { records: [record] } },
  ]);

  if (!response.ok) {
    throw await apiError(
      response,
      match ? 'Failed to update DNS record' : 'Failed to create DNS record',
    );
  }

  // The response carries records (which ones depends on `return_all_records`,
  // whose default we do not rely on), so pick ours out of whatever came back:
  // the record we set, by its id, else the one at our name and type. With none
  // in the body, a 2xx `set` is Scaleway's word that the record it addressed by
  // id holds what was sent; an `add` with none has no id to name, so the
  // failover flip, which needs one, fails rather than guess.
  const body = await response.json().catch(() => ({}));
  const returned = Array.isArray(body.records) ? body.records : [];
  const written =
    (match && returned.find((r) => r.id === match.id)) ||
    returned.find((r) => r.type === type && r.name === relativeName);
  return written ?? (match ? { ...record, id: match.id } : record);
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
 * Delete a DNS record, but only if its target IP belongs to this caller: one
 * PATCH with a `delete` change per record (header, point 2). A record is ours
 * iff its `data` is in `ownedIps`; others are kept and listed in
 * `skippedTargets`. An empty `ownedIps` refuses every delete, so a destroy
 * never zeroes a neighbour's record in a shared zone (2026-05-16). Reads the
 * whole zone or throws: a partial read would report a live record gone.
 *
 * @param {string} apiToken - Scaleway secret key
 * @param {string} zoneId - Zone identity: the zone NAME on Scaleway
 * @param {string} name - Record name (FQDN)
 * @param {string[]} ownedIps - IPs that belong to this caller's stack
 * @param {string} [type='A'] - Record type
 * @returns {Promise<{deleted: number, skipped: number, total: number, skippedTargets: string[], failed: DnsDeleteFailure[]}>}
 */
export async function deleteDNSRecord(apiToken, zoneId, name, ownedIps, type = 'A') {
  const all = await getRecords(apiToken, zoneId, { whole: true });
  const {
    fqdn,
    total,
    owned: doomed,
    skippedTargets,
  } = recordsOwnedAt(all, { relativeName: fqdnToRelative(name, zoneId), name, type, ownedIps });

  let deleted = 0;
  const failed = [];
  if (doomed.length > 0) {
    const response = await patchChanges(
      apiToken,
      zoneId,
      doomed.map((record) => ({ delete: { id: record.id } })),
    );
    // One PATCH, all-or-nothing: the zone update either applies or it doesn't.
    // A 404 is the zone, and so its records, already gone.
    if (response.ok) deleted = doomed.length;
    else if (response.status !== 404) {
      for (const record of doomed) {
        failed.push({ name: fqdn, target: record.data, reason: `HTTP ${response.status}` });
      }
    }
  }

  return { deleted, skipped: skippedTargets.length, total, skippedTargets, failed };
}

/**
 * Delete the apex + wildcard A-record pair for a domain, ownership-filtered
 * (same `ownedIps` contract as `deleteDNSRecord`). Mirrors
 * `upsertApexAndWildcard` on the create side: deploy always creates both
 * records, so every destroy path must delete both too — deleting only the
 * root orphans the wildcard at a released IP a stranger could later be
 * assigned (the M3 Task 9i class; see cloudflare.js for the full RCA).
 * Every DNS backend carries this helper so no destroy path can pick a
 * provider that lacks it.
 *
 * SEQUENTIAL, unlike the siblings' Promise.all: each PATCH bumps the zone's
 * SOA serial, and two in-flight updates of the same zone race on it.
 *
 * @param {string} apiToken - Scaleway secret key
 * @param {string} zoneId - Zone identity — the zone NAME on Scaleway
 * @param {string} domain - Apex domain (the wildcard record is `*.<domain>`)
 * @param {string[]} ownedIps - IPs that belong to this caller's stack
 * @returns {Promise<{deletedAny: boolean, preservedTargets: string[], failed: DnsDeleteFailure[]}>}
 */
export async function deleteApexAndWildcard(apiToken, zoneId, domain, ownedIps) {
  const root = await deleteDNSRecord(apiToken, zoneId, domain, ownedIps);
  const wildcard = await deleteDNSRecord(apiToken, zoneId, `*.${domain}`, ownedIps);
  return pairDeleteResult(root, wildcard);
}

// setupSimple, setupHA and upsertApexAndWildcard, from this backend's record
// writer (dnsBackend); deleteApexAndWildcard above is this backend's own. The
// writes go one after the other, as writeARecords always writes: two in-flight
// PATCHes race on the zone's serial. The PATCH answers with records (`id`,
// `data`), and createDNSRecord picks ours out: what the failover flip judges
// the records it wrote by. setupHA uses neither Scaleway's health checks nor
// its dynamic records: failover is by hand, as on every other backend.
export const { setupSimple, setupHA, upsertApexAndWildcard } = dnsBackend({
  label: 'Scaleway',
  records: (token, zoneId) => ({
    write: (config) => createDNSRecord(token, zoneId, config),
  }),
});

// ============================================================================
// EXTERNAL-DOMAIN ONBOARDING (no sibling backend has an equivalent)
// ============================================================================

/**
 * The registration state of a domain, from the Registrar API's own listing.
 *
 * `GET /domains` is the only read that answers "does this account manage the
 * domain, and if not yet, what token proves it" — the DNS-zones endpoints 403
 * for anything unknown, which reads as an auth failure rather than the
 * onboarding gap it actually is.
 *
 * @param {string} apiToken - Scaleway secret key
 * @param {string} domain - the registrable domain (e.g. "example.com")
 * @returns {Promise<{found: boolean, status: string|null, isExternal: boolean, validationToken: string|null, createdAt: string|null}>}
 */
export async function getExternalDomainRegistration(apiToken, domain) {
  const clean = String(domain).replace(/\.$/, '').toLowerCase();
  const domains = await walkPages(apiToken, '/domains', 'domains', 'Scaleway Domains API error');
  const row = domains.find((d) => String(d.domain).toLowerCase() === clean);

  if (!row) {
    return {
      found: false,
      status: null,
      isExternal: false,
      validationToken: null,
      createdAt: null,
    };
  }
  return {
    found: true,
    status: row.status ?? null,
    isExternal: Boolean(row.is_external),
    validationToken: row.external_domain_registration_status?.validation_token ?? null,
    // Carried so the 48h window can be shown as an ABSOLUTE moment. An
    // operator who comes back tomorrow cannot do anything with "48 hours".
    createdAt: row.created_at ?? null,
  };
}

/**
 * The absolute moment the ownership check expires: registration time + 48h.
 * Null when the API gave us no usable timestamp — a missing deadline must
 * read as unknown, never as "plenty of time".
 *
 * @param {string|null|undefined} createdAt - ISO timestamp from the API
 * @returns {Date|null}
 */
export function validationDeadline(createdAt) {
  if (!createdAt) return null;
  const started = new Date(createdAt);
  if (Number.isNaN(started.getTime())) return null;
  return new Date(started.getTime() + VALIDATION_WINDOW_HOURS * 3600_000);
}

/**
 * Poll until the domain's registration goes `active`, or the budget runs out.
 *
 * Deliberately SHORT-budgeted by default. Scaleway re-checks the TXT on its
 * own cadence — a live onboarding was still `checking` nine minutes in — so
 * blocking a deploy until it flips would usually just burn the operator's
 * time. The poll exists to catch the fast case; timing out is an ordinary
 * outcome the caller reports alongside the deadline, not a failure.
 *
 * @param {string} apiToken - Scaleway secret key
 * @param {string} domain - the registrable domain
 * @param {object} [options]
 * @param {number} [options.timeoutMs=90000] - total budget
 * @param {number} [options.intervalMs=10000] - gap between checks
 * @param {(elapsedMs: number, status: string|null) => void} [options.onTick]
 * @returns {Promise<{active: boolean, status: string|null}>}
 */
export async function waitForExternalDomainActive(apiToken, domain, options = {}) {
  const { timeoutMs = 90_000, intervalMs = 10_000, onTick } = options;
  const started = Date.now();
  const deadline = started + timeoutMs;
  let status = null;

  while (true) {
    try {
      const registration = await getExternalDomainRegistration(apiToken, domain);
      status = registration.status;
      if (status === 'active') return { active: true, status };
    } catch {
      // A blip mid-poll is not an answer — keep the previous status and retry
      // while budget remains.
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) return { active: false, status };

    onTick?.(Date.now() - started, status);
    // Global setTimeout, not node:timers/promises — same reason as
    // dns-propagation.js: vitest's fake timers only patch the global one.
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, remaining)));
  }
}

/**
 * Register a domain held at another registrar as an EXTERNAL domain, returning
 * the token that proves ownership of it.
 *
 * The domain is NOT usable when this resolves: Scaleway polls for a
 * `_scaleway-challenge` TXT record carrying `validationToken` in the domain's
 * CURRENT DNS zone (48h window), and only then creates the root DNS zone and
 * accepts the NS delegation to `NAMESERVERS` (14 days overall). Callers must
 * surface both steps, IN THAT ORDER, rather than treat this as provisioning —
 * see scaleway-guided-setup.js#onboardDomain.
 *
 * @param {string} apiToken - Scaleway secret key
 * @param {string} domain - the registrable domain (e.g. "example.com")
 * @param {string} projectId - Scaleway Project the domain is registered into
 * @returns {Promise<{domain: string, validationToken: string, projectId: string, createdAt: string|null}>}
 */
export async function registerExternalDomain(apiToken, domain, projectId) {
  if (!projectId) {
    throw new Error(
      'Registering an external domain needs a Scaleway Project ID. Set ' +
        "SCALEWAY_DEFAULT_PROJECT_ID in your shell or the project's .env.local " +
        '(vibecarbon configure → Providers → Scaleway collects it).',
    );
  }

  const response = await fetchWithRetry(`${DOMAIN_API}/external-domains`, {
    method: 'POST',
    headers: jsonHeaders(apiToken),
    body: JSON.stringify({ domain, project_id: projectId }),
  });

  if (!response.ok) throw await apiError(response, 'Failed to register external domain');

  const body = await response.json();
  return {
    domain: body.domain,
    validationToken: body.validation_token,
    projectId: body.project_id,
    createdAt: body.created_at ?? null,
  };
}
