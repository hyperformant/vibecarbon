/**
 * DNS-provider registry and dispatch, the DNS twin of providers/index.js
 * PROVIDERS. Each `DNS_PROVIDERS` row maps an id to its backend module (one
 * contract-tested surface), its credential env var, and the compute provider
 * whose token it shares. Dispatch throws on 'manual' and unknown ids; callers
 * gate on `hasAutomatedDns(id)`, with no silent fallback backend.
 * Same-token rule: a compute-backed DNS provider uses its compute sibling's
 * token (`resolveDnsToken` aliases it when the clouds match, else reads the
 * row's tokenEnv). Cloudflare always reads its own env.
 */

import { readOperatorVar } from './operator-env.js';

/**
 * @typedef {object} DnsProviderRow
 * @property {string} name - Human-readable label for menus and messages.
 * @property {string} modulePath - Backend module specifier relative to this
 *   file; every row follows `./<id>-dns.js` (the registration census and
 *   the contract test walk this).
 * @property {string} tokenEnv - Operator credential env var. For
 *   compute-backed rows this is byte-identical to PROVIDERS[id].TOKEN_ENV —
 *   lockstep-pinned in tests/unit/lib/dns-provider.test.ts.
 * @property {string|null} computeProviderId - Compute provider whose token
 *   this backend aliases (the same-token rule), or null (cloudflare).
 * @property {'zone-id'|'domain-name'|'numeric-id'} zoneIdKind - What the
 *   opaque zoneId string means on this provider's wire (informational:
 *   callers must treat zoneId as opaque either way).
 * @property {boolean} [healthChecks]
 * @property {string} [guidedSetupModulePath]
 */

/** @type {Record<string, DnsProviderRow>} */
export const DNS_PROVIDERS = {
  hetzner: {
    name: 'Hetzner DNS',
    modulePath: './hetzner-dns.js',
    tokenEnv: 'HETZNER_API_TOKEN',
    computeProviderId: 'hetzner',
    zoneIdKind: 'zone-id',
  },
  cloudflare: {
    name: 'Cloudflare',
    modulePath: './cloudflare-dns.js',
    tokenEnv: 'CLOUDFLARE_API_TOKEN',
    computeProviderId: null,
    zoneIdKind: 'zone-id',
    // The only backend with deploy-created health checks (setupSimple /
    // setupHA create them; destroy's preview + cleanup key off this flag —
    // the module capability is the paired deleteHealthCheck export).
    healthChecks: true,
    // Interactive token-onboarding module (guide + verify + save offer).
    // Most native rows have none: they alias the compute token, so there is
    // nothing to onboard. Scaleway is the exception — see its row.
    guidedSetupModulePath: './cloudflare-guided-setup.js',
  },
  digitalocean: {
    name: 'DigitalOcean DNS',
    modulePath: './digitalocean-dns.js',
    tokenEnv: 'DIGITALOCEAN_API_TOKEN',
    computeProviderId: 'digitalocean',
    zoneIdKind: 'domain-name',
  },
  linode: {
    name: 'Linode DNS',
    modulePath: './linode-dns.js',
    tokenEnv: 'LINODE_API_TOKEN',
    computeProviderId: 'linode',
    zoneIdKind: 'numeric-id',
  },
  vultr: {
    name: 'Vultr DNS',
    modulePath: './vultr-dns.js',
    tokenEnv: 'VULTR_API_TOKEN',
    computeProviderId: 'vultr',
    zoneIdKind: 'domain-name',
  },
  scaleway: {
    name: 'Scaleway DNS',
    modulePath: './scaleway-dns.js',
    tokenEnv: 'SCALEWAY_SECRET_KEY',
    computeProviderId: 'scaleway',
    // The zoneId carries the DNS ZONE NAME ("example.com", or "s1.example.com"
    // for a sub-zone) — Scaleway addresses records at
    // /dns-zones/{dns_zone}/records and has no zone UUID.
    zoneIdKind: 'domain-name',
    // The ONE native row with a guided setup, and the reason is structural
    // rather than cosmetic: Scaleway's credential is a TRIPLE (secret key +
    // access key + Project ID), so the same-token rule only ever hands over
    // one third of it. A cross-cloud pick (say Hetzner compute, Scaleway DNS)
    // has none of it in hand, and external-domain onboarding needs the
    // Project ID that the plain password prompt would never collect. The
    // module is the same one the Providers menu drives.
    guidedSetupModulePath: './scaleway-guided-setup.js',
  },
};

/**
 * Every module a row names, behind a literal `import()`. The rows keep their
 * paths (the registration census and the contract tests walk them), and
 * dispatch loads through this table, so the code says which modules the
 * registry can load: a reader sees them, and so does `pnpm unused` (knip
 * cannot follow `import(row.modulePath)`, and once reported two backends as
 * unused files). tests/unit/lib/dns-registration-census.test.ts holds every
 * row path to an entry here that loads that same module.
 * @type {Record<string, () => Promise<object>>}
 */
const ROW_MODULES = {
  './hetzner-dns.js': () => import('./hetzner-dns.js'),
  './cloudflare-dns.js': () => import('./cloudflare-dns.js'),
  './cloudflare-guided-setup.js': () => import('./cloudflare-guided-setup.js'),
  './digitalocean-dns.js': () => import('./digitalocean-dns.js'),
  './linode-dns.js': () => import('./linode-dns.js'),
  './vultr-dns.js': () => import('./vultr-dns.js'),
  './scaleway-dns.js': () => import('./scaleway-dns.js'),
  './scaleway-guided-setup.js': () => import('./scaleway-guided-setup.js'),
};

/**
 * @param {string} dnsProvider
 * @returns {DnsProviderRow}
 * @throws {Error} on manual/unknown/absent ids — callers gate automated
 *   flows behind `hasAutomatedDns` first; reaching here with 'manual' is a
 *   caller bug, not a user error.
 */
function dnsRowOrThrow(dnsProvider) {
  const row = DNS_PROVIDERS[dnsProvider];
  if (!row) {
    throw new Error(
      `Unknown DNS provider '${dnsProvider}'. Automated DNS providers: ` +
        `${Object.keys(DNS_PROVIDERS).sort().join(', ')}. ` +
        `Use 'manual' (and manage records yourself) if your DNS host is not listed.`,
    );
  }
  return row;
}

/**
 * True iff the id names a registered automated-DNS backend. 'manual' and
 * unknown ids are false — the one sanctioned way to branch on "is DNS
 * automated here" (a src-wide census bans literal `dnsProvider === '...'`
 * comparisons outside this file).
 *
 * @param {string|null|undefined} dnsProvider
 * @returns {boolean}
 */
export function hasAutomatedDns(dnsProvider) {
  return Boolean(dnsProvider) && Object.hasOwn(DNS_PROVIDERS, dnsProvider);
}

/**
 * The name of the health check an HA deploy's setupHA creates for one node, on
 * a backend that has them: the project and the node's Pulumi stack
 * (`<environment>-primary` or `<environment>-standby`, pulumiStackEnvs). The
 * stack is the node's birth identity, so a failover that swaps the roles keeps
 * every name, and two environments in the same regions never share one. The
 * HA deploy writer (writeHaRecords, deploy/dns-result.js) names its checks with
 * this; destroy deletes the same name for each of the environment's stacks
 * (planDestroyTargets).
 * @param {string} projectName
 * @param {string} stack - the node's Pulumi stack
 * @returns {string}
 */
export function haHealthCheckName(projectName, stack) {
  return `${projectName}-${stack}-health`;
}

/**
 * The hint on a DNS record whose delete the API refused (destroy's
 * cleanupDnsRecords and compose-ha's teardown). The by-hand delete is the step
 * that works: a re-run would bring the token that was just refused, and a DNS
 * line never keeps the environment's entry (ENTRY_KEEP_BY_CLASS in
 * src/destroy.js), so the hint never offers one. "No longer uses", not
 * "released": the record's address may be a reserved IP this destroy could
 * not release, or never recorded.
 * @param {string} name - the record's fully qualified name
 * @param {string} dnsProviderName - DNS_PROVIDERS[id].name
 * @returns {string}
 */
export function dnsRefusedHint(name, dnsProviderName) {
  return (
    `Delete ${name} in your ${dnsProviderName} DNS settings. It points at an address this ` +
    'environment no longer uses, and a stale record shadows the next deploy.'
  );
}

/**
 * The hint when destroy could not delete an environment's DNS records at
 * all (no token, or the delete threw): the by-hand delete of both records
 * the deploy made, for the same reasons as dnsRefusedHint.
 * @param {string} domain - the environment's domain (the apex record)
 * @param {string} dnsProviderName - DNS_PROVIDERS[id].name
 * @returns {string}
 */
export function dnsRecordsByHandHint(domain, dnsProviderName) {
  return (
    `Delete the A records for ${domain} and *.${domain} in your ${dnsProviderName} DNS ` +
    'settings. They point at an address this environment no longer uses, and a stale ' +
    'record shadows the next deploy.'
  );
}

/**
 * Resolve a DNS provider id to its backend module.
 *
 * @param {string} dnsProvider - A DNS_PROVIDERS key
 * @returns {Promise<object>} the backend module (uniform contract surface)
 * @throws {Error} on manual/unknown ids (synchronously — before the import)
 */
export function getDnsProvider(dnsProvider) {
  const row = dnsRowOrThrow(dnsProvider);
  return ROW_MODULES[row.modulePath]();
}

/**
 * Resolve the API token for a DNS provider under the same-token rule:
 * when the DNS backend and the deploy's compute provider are the same
 * cloud, the in-hand compute token IS the DNS token (native DNS needs zero
 * extra credentials); otherwise the token comes from the row's env var.
 * Returns null when unavailable — callers fail loudly with setup guidance
 * or degrade to manual DNS, never silently borrow another cloud's token.
 *
 * @param {string} dnsProvider - A DNS_PROVIDERS key
 * @param {object} [ctx]
 * @param {string} [ctx.computeProviderId]
 * @param {string} [ctx.computeToken]
 * @returns {string|null}
 */
export function resolveDnsToken(dnsProvider, { computeProviderId, computeToken } = {}) {
  const row = dnsRowOrThrow(dnsProvider);
  if (row.computeProviderId && row.computeProviderId === computeProviderId && computeToken) {
    return computeToken;
  }
  return readOperatorVar(row.tokenEnv).value;
}

/**
 * The `operator-env.js` scopes/keys a deploy must validate for a DNS selection
 * before any DNS credential is read, matching `resolveDnsToken` exactly:
 *   - not automated: nothing.
 *   - same cloud as compute: the `provider:<id>` scope already covers it.
 *   - no compute sibling (Cloudflare): its own `dns:<dnsProvider>` scope.
 *   - another cloud's native DNS: only that row's `tokenEnv` key, never the
 *     whole provider scope, which would also demand its unused S3 keys.
 *
 * @param {string|null|undefined} dnsProvider
 * @param {string|null|undefined} computeProviderId - providerIdFor(...) of
 *   THIS deploy's resolved compute provider.
 * @returns {{ scopes: string[], keys: string[] }}
 */
export function operatorConfigForDns(dnsProvider, computeProviderId) {
  if (!hasAutomatedDns(dnsProvider)) return { scopes: [], keys: [] };
  const row = DNS_PROVIDERS[dnsProvider];
  if (!row.computeProviderId) {
    return { scopes: [`dns:${dnsProvider}`], keys: [] };
  }
  if (row.computeProviderId !== computeProviderId) {
    return { scopes: [], keys: [row.tokenEnv] };
  }
  return { scopes: [], keys: [] };
}

/**
 * The provider/DNS half of every operator-config gate that has resolved a
 * pair: `provider:<providerId>` (when known) plus `operatorConfigForDns`'s
 * scopes/keys (only with both ids). Shared by Gate 1 (`src/deploy.js`) and
 * `status`'s Configuration line (`src/status.js`) so they cannot drift;
 * callers add their own scopes and `presence`.
 *
 * @param {string|null|undefined} providerId
 * @param {string|null|undefined} dnsProvider
 * @returns {{ scopes: string[], keys: string[] }}
 */
export function operatorScopesForProviderAndDns(providerId, dnsProvider) {
  const scopes = [];
  const keys = [];
  if (providerId) scopes.push(`provider:${providerId}`);
  if (dnsProvider && providerId) {
    const dns = operatorConfigForDns(dnsProvider, providerId);
    scopes.push(...dns.scopes);
    keys.push(...dns.keys);
  }
  return { scopes, keys };
}

/**
 * Optional interactive guided-setup module for a DNS provider's token
 * (onboarding guide + live verification + save-to-.env.local offer).
 * Returns null when the row has none — callers fall back to a plain
 * password prompt.
 *
 * @param {string} dnsProvider - A DNS_PROVIDERS key
 * @returns {Promise<object>|null}
 */
export function getDnsGuidedSetup(dnsProvider) {
  const row = dnsRowOrThrow(dnsProvider);
  return row.guidedSetupModulePath ? ROW_MODULES[row.guidedSetupModulePath]() : null;
}

/**
 * Find which registered backend already serves `domain`: ask every one whose
 * credential is in hand and keep the most specific zone. Used by Scaleway's
 * external-domain onboarding, whose ownership TXT must go to the domain's
 * current DNS host; if we drive that host, the CLI writes it itself. Failures
 * are per backend and silent ("not this one"); null means "we don't manage
 * this domain's DNS" and the caller prints manual instructions.
 *
 * @param {string} domain - FQDN to locate (trailing dot tolerated)
 * @param {object} [options]
 * @param {string[]} [options.exclude] - backend ids to skip (e.g. the backend
 *   the domain is being MOVED to, which by definition does not serve it yet)
 * @param {string} [options.computeProviderId] - same-token-rule context
 * @param {string} [options.computeToken] - same-token-rule context
 * @returns {Promise<{providerId: string, token: string, zone: {id: string|number, name: string}}|null>}
 */
export async function locateDomainBackend(domain, options = {}) {
  const { exclude = [], computeProviderId, computeToken } = options;
  let best = null;

  for (const id of Object.keys(DNS_PROVIDERS)) {
    if (exclude.includes(id)) continue;
    const token = resolveDnsToken(id, { computeProviderId, computeToken });
    if (!token) continue;

    let zone = null;
    try {
      const { getZones } = await getDnsProvider(id);
      zone = findZoneForDomain(await getZones(token), domain);
    } catch {
      continue;
    }
    if (!zone) continue;

    // Most-specific wins ACROSS backends too, for the same reason it does
    // within one: a delegated child zone is the only place a record for that
    // subtree is actually served from.
    if (!best || String(zone.name).length > String(best.zone.name).length) {
      best = { providerId: id, token, zone };
    }
  }

  return best;
}

/**
 * Pick the zone that serves `domain` from a backend's getZones() result —
 * the ONE zone-matching rule for every consumer (deploy prompts'
 * auto-discovery, destroy's pre-persist fallback).
 *
 * Two properties, both load-bearing:
 *  - Label boundary, never bare endsWith: `d1.evilappcarbon.dev` must NOT
 *    match zone `appcarbon.dev` (bare endsWith reaches into a stranger's
 *    zone; the e2e preflight's zoneCovers pins the same rule test-side).
 *  - MOST-SPECIFIC wins, not first-found: an account holding both
 *    `appcarbon.dev` and `do.appcarbon.dev` must resolve
 *    `d1.do.appcarbon.dev` to the child zone regardless of listing order
 *    (find(endsWith) was order-dependent — records written into the parent
 *    zone are invisible to the delegated child's nameservers).
 *
 * @param {Array<{id: string|number, name: string}>} zones
 * @param {string} domain - FQDN (trailing dot tolerated)
 * @returns {{id: string|number, name: string}|null}
 */
export function findZoneForDomain(zones, domain) {
  const clean = String(domain).replace(/\.$/, '');
  let best = null;
  let bestLength = -1;
  for (const zone of zones || []) {
    const zoneName = String(zone.name).replace(/\.$/, '');
    if (clean !== zoneName && !clean.endsWith(`.${zoneName}`)) continue;
    if (zoneName.length > bestLength) {
      best = zone;
      bestLength = zoneName.length;
    }
  }
  return best;
}
