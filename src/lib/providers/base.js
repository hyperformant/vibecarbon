/**
 * Base Provider Interface
 *
 * Abstract base class that defines the interface for cloud providers.
 * All cloud providers (Hetzner, DigitalOcean, Vultr, etc.) must implement
 * this interface to be used with Vibecarbon.
 *
 * To add a new provider, follow docs/adding-a-provider.md — the canonical
 * checklist (classes, registration, the censuses registration trips, e2e
 * wiring, CI secrets, real-infra proof). The short version: extend
 * BaseProvider, implement EVERY abstract member (the contract suite rejects
 * inherited throwing stubs), and register in index.js — the registry-driven
 * tests then walk you through the rest.
 */

import {
  catalogPrice,
  cheapestStandbyRegion,
  regionRoleDefaults,
  standbyStandIn,
} from '../sizing.js';

// The ports a firewall rule names, written once for every provider. They
// are strings, as four of the five APIs carry a rule's port; Scaleway's rules
// carry numbers, so scaleway.js builds its own sets from these with Number.

/** The SSH port. */
export const SSH_PORT = '22';

/**
 * The ports whose inbound rules applyOperatorCidrs rewrites to the
 * operator's addresses: SSH and the Kubernetes API. The database has no
 * public port: operators reach it through `vibecarbon shell` or SSH.
 * @type {Set<string>}
 */
export const OPERATOR_LOCKED_PORTS = new Set([SSH_PORT, '6443']);

/**
 * Inbound database ports a retired external pooler once opened to the
 * operator's addresses. Nothing listens on them any more; applyOperatorCidrs
 * deletes any such rule it finds, so an `access` change or a redeploy leaves
 * none behind.
 * @type {Set<string>}
 */
export const RETIRED_DB_PORTS = new Set(['5432', '6543']);

/**
 * The WireGuard replication port, which buildReplicationFirewallRules opens
 * to the peer and deploy/wireguard.js listens on. NOT 51820: in k3s that port
 * is flannel-wg's. Declared here and read by wireguard.js, never the other
 * way: the autoscaler image loads this module at start, and wireguard.js
 * needs a package (`which`, through command.js) that image does not install.
 * autoscaler/image-ref.test.ts refuses that import.
 */
export const WG_PORT = '51821';

/**
 * Whether a DELETE's HTTP status is the provider refusing it (4xx). A 5xx,
 * which fetchWithRetry has already retried, proves nothing either way: the
 * delete may or may not have happened.
 * @param {number} status
 * @returns {boolean}
 */
export function deleteRefused(status) {
  return status >= 400 && status < 500;
}

/**
 * The clause for a DELETE that did not succeed, worded by deleteRefused.
 * @param {string} providerName
 * @param {number} status
 * @returns {string}
 */
export function deleteFailure(providerName, status) {
  return deleteRefused(status)
    ? `${providerName} refused the delete (HTTP ${status})`
    : `${providerName} could not complete the delete (HTTP ${status})`;
}

/**
 * The rows of a listing read whole, for a delete or a read by name: a row
 * missing from part of the list is not proven gone, so a listing that
 * stopped early throws, and the caller reports that it could not confirm it
 * (deleteBackstopNetwork, backstopResourceListed).
 * @template T
 * @param {{items: T[], complete: boolean, status?: number}} listing
 * @param {string} what - the listing, as the error names it ('VPC')
 * @returns {T[]}
 * @throws when the listing is not complete
 */
export function listingWhole({ items, complete, status }, what) {
  if (complete) return items;
  throw new Error(
    `the ${what} listing could not be read whole (${status ? `HTTP ${status}` : 'it stopped early'})`,
  );
}

/**
 * Whether a listing read whole holds a row `matches` picks: the answer a
 * provider's backstopResourceListed gives. A listing that stopped early
 * throws (listingWhole), so `false` always means a whole listing without it.
 * @template T
 * @param {{items: T[], complete: boolean, status?: number}} listing
 * @param {string} what - the listing, as the error names it ('firewall')
 * @param {(row: T) => boolean} matches
 * @returns {boolean}
 * @throws when the listing is not complete
 */
export function listedInWhole(listing, what, matches) {
  return listingWhole(listing, what).some(matches);
}

/**
 * DELETE one listed object (a network, a firewall), bare. A 2xx or 404 is
 * gone (null). Any other answer is the provider refusing, most often because
 * a server is still attached: an ordering bug in the caller, never a
 * not-found, so it comes back as the error for the caller to report as
 * `apiError`.
 * @param {{bareRequest: (endpoint: string, init?: object) => Promise<Response>}} provider
 * @param {string} endpoint - the object's path under API_BASE
 * @returns {Promise<Error|null>}
 */
export async function deleteNetworkAt(provider, endpoint) {
  try {
    const res = await provider.bareRequest(endpoint, { method: 'DELETE' });
    if (res.ok || res.status === 404) return null;
    const body = await res.text().catch(() => '');
    return new Error(`DELETE ${endpoint} failed: HTTP ${res.status} ${body}`.trim());
  } catch (err) {
    return err;
  }
}

/**
 * The body of `deleteNetworkByName` on a provider whose VPCs each have a
 * `name` (listNetworksDetailed) and that deletes one at `DELETE /vpcs/{id}`
 * (DigitalOcean, Linode, Vultr). The VPC is the one whose name is exactly
 * `name`. A 2xx or 404 is deleted; any other answer is `apiError`
 * (deleteNetworkAt). A listing that cannot be read whole throws instead
 * (listingWhole).
 * @param {{listNetworksDetailed: () => Promise<{items: Array<{id: string|number, name: string}>, complete: boolean, status?: number}>, bareRequest: (endpoint: string, init?: object) => Promise<Response>}} provider
 * @param {string} name
 * @returns {Promise<{deleted: boolean, everExisted: boolean, apiError: (Error|null)}>}
 * @throws when the VPC listing cannot be read whole
 */
export async function deleteVpcByName(provider, name) {
  const vpcs = listingWhole(await provider.listNetworksDetailed(), 'VPC');
  const vpc = vpcs.find((v) => v.name === name);
  if (!vpc) return { deleted: false, everExisted: false, apiError: null };
  const apiError = await deleteNetworkAt(provider, `/vpcs/${vpc.id}`);
  return { deleted: apiError === null, everExisted: true, apiError };
}

/**
 * BaseProvider.k8sRegionProblem's refusal for `Provider`, or null.
 * @param {{ NAME: string, REGIONS: Record<string, string>, K8S_UNSUPPORTED_REGIONS: string[], K8S_UNSUPPORTED_REASON: string }} Provider
 * @param {string} region
 * @returns {string|null}
 */
function k8sRegionRefusal(Provider, region) {
  if (!Provider.K8S_UNSUPPORTED_REGIONS.includes(region)) return null;
  const city = Provider.REGIONS[region]?.split(',')[0] ?? region;
  return `Kubernetes on ${Provider.NAME} does not run in ${city} (${region}): ${Provider.K8S_UNSUPPORTED_REASON}`;
}

/**
 * The body of `deleteFirewallByName` on DigitalOcean, Linode, Vultr and
 * Scaleway. `find()` reads the firewall by its exact name (null: there is
 * none); `endpointOf(fw)` is where it is deleted. A 2xx or 404 is deleted;
 * any other answer is `apiError` (deleteNetworkAt). A lookup that throws is
 * `apiError` too, with `everExisted` false: nothing proved it there.
 * @template F
 * @param {{bareRequest: (endpoint: string, init?: object) => Promise<Response>}} provider
 * @param {() => Promise<F|null|undefined>} find
 * @param {(fw: F) => string} endpointOf
 * @returns {Promise<{deleted: boolean, everExisted: boolean, apiError: (Error|null)}>}
 */
export async function deleteFirewallFound(provider, find, endpointOf) {
  let fw;
  try {
    fw = await find();
  } catch (err) {
    return { deleted: false, everExisted: false, apiError: err };
  }
  if (!fw) return { deleted: false, everExisted: false, apiError: null };
  const apiError = await deleteNetworkAt(provider, endpointOf(fw));
  return { deleted: apiError === null, everExisted: true, apiError };
}

/**
 * What a provider's `deleteReservedIpByAddress` says about the address.
 * `released`: it is off the account. Otherwise `held` is true when it is
 * still on the account (still listed, or the delete refused) and null when
 * nothing proves it either way; `region` is where the provider lists it,
 * when it said; `reason` is a clause for the line that reports it.
 * @typedef {{released: true}
 *   | {released: false, held: true|null, region: string|null, reason: string}} ReservedIpRelease
 */

/**
 * What a provider's `deleteReservedIpsByLabels(labels, {except})` did: the
 * floating or reserved IPs carrying ALL of `labels` that it released, and the
 * ones it did not, each with `held` (still on the account: assigned to a
 * server, which it never takes an address off, or a refused delete) or null
 * (nothing proves it either way), and a `reason` clause. An address in
 * `except` is skipped (the caller handled it). The method throws when the
 * listing cannot be read whole (a partial one would read as "nothing left"),
 * and before any read when a label is missing (sweepLabels).
 * `serverTerminating` marks an address held by a server this process asked
 * to terminate that was still terminating (Scaleway), which the next destroy
 * releases.
 * @typedef {{deleted: string[], failed: Array<{address: string, held: true|null, reason: string, serverTerminating?: true}>}} TaggedReservedIpSweep
 */

/**
 * A billed resource a server delete left behind, shaped as a destroy ledger
 * line (leak-ledger.js): `deleteServer`'s `onLeftover` receives it.
 * @typedef {{resourceClass: string, resource: string, reason: string, hint: string}} ServerLeftover
 */

/**
 * The labels a `deleteReservedIpsByLabels` sweep is scoped by, refused unless
 * there is at least one and every one has a value. A sweep without its full
 * scope never runs: an undefined value would read as the literal tag
 * `environment:undefined` on one provider and as a bare key on another, and
 * no sweep may widen past this project's and this stack's labels. It throws
 * rather than answer "nothing found", which would read as a clean sweep.
 * @param {Object<string, string|undefined|null>|undefined|null} labels
 * @returns {Array<[string, string]>}
 */
export function sweepLabels(labels) {
  const entries = Object.entries(labels ?? {});
  const missing = entries.filter(([, v]) => typeof v !== 'string' || v.trim() === '');
  if (entries.length === 0 || missing.length > 0) {
    throw new Error(
      `refusing to sweep by labels without a value for each (${
        entries.length === 0
          ? 'no labels given'
          : `no value for ${missing.map(([k]) => k).join(', ')}`
      }), so nothing was listed or released`,
    );
  }
  return entries;
}

/**
 * The body of BaseProvider.getServerTypesForRegion, for a provider class
 * with no ARM line: the region's live types smallest first, else the whole
 * offline catalog, each marked x86.
 * @param {typeof BaseProvider} Provider - the calling subclass
 * @param {string} region
 * @returns {Array<{name: string, vcpu: number, ram: number, disk: number, architecture: string}>}
 */
function x86TypesForRegion(Provider, region) {
  const available = Provider._locationTypes?.[region];

  if (available) {
    return [...available]
      .filter((name) => name in Provider.SERVER_TYPES)
      .map((name) => ({
        name,
        ...Provider.SERVER_TYPES[name],
        architecture: 'x86',
      }))
      .sort((a, b) => a.vcpu - b.vcpu || a.ram - b.ram);
  }

  return Object.entries(Provider.FALLBACK_SERVER_TYPES).map(([name, info]) => ({
    name,
    ...info,
    architecture: 'x86',
  }));
}

/**
 * The body of BaseProvider.resolveServerTypeForRegion: `serverType` where
 * the live catalog stocks it in `targetRegion`, else the role's stand-in;
 * offline, `serverType` unchanged.
 * @param {typeof BaseProvider} Provider - the calling subclass
 * @param {string} serverType
 * @param {string} targetRegion
 * @param {string} [role]
 * @returns {string|null}
 */
function typeStockedIn(Provider, serverType, targetRegion, role) {
  // A live catalog that does not list the location stocks nothing there:
  // the stand-in below then answers null, as cheapestRoleSet does.
  const live = Provider._locationTypes;
  const available = live ? (live[targetRegion] ?? new Set()) : undefined;

  if (available) {
    if (available.has(serverType)) return serverType;
    return standbyStandIn(Provider, serverType, targetRegion, role);
  }

  // Offline fallback: no architecture split to reconcile.
  return serverType;
}

/**
 * The walk conventionalStandbyRegion takes: the provider's conventional pair
 * for `primaryRegion` if it names one, else the first other region on the
 * same continent, in REGION_CONTINENT order. undefined when there is
 * neither, for the provider's STANDBY_LAST_RESORT.
 * @param {Record<string, string>} regionContinent - the provider's REGION_CONTINENT
 * @param {string} primaryRegion
 * @param {Record<string, string>} [pairs] - conventional pairs, both directions
 * @returns {string|undefined}
 */
export function standbyPairOrNeighbour(regionContinent, primaryRegion, pairs = {}) {
  if (pairs[primaryRegion]) return pairs[primaryRegion];
  const continent = regionContinent[primaryRegion];
  return Object.keys(regionContinent).find(
    (r) => r !== primaryRegion && regionContinent[r] === continent,
  );
}

/**
 * The loop behind waitForServer on every provider: read the server every 5 s
 * until `isUp` says it is, for at most `timeout` ms. A read that throws (a
 * network error, a body without the server) is retried, and rethrown as
 * "Failed to check server status" only when it is the last chance before the
 * deadline. `failure`, asked after each read that is not up, ends the wait
 * at once with the Error it returns: a server that will not come up by
 * itself (Linode's failed boot).
 * @template T
 * @param {number} timeout - ms
 * @param {() => Promise<T>} read - one read of the server
 * @param {(server: T) => unknown} isUp - is it ready to use?
 * @param {(server: T) => Error|null} [failure]
 * @returns {Promise<T>} the server, as `read` last returned it
 */
export async function waitUntilServerUp(timeout, read, isUp, failure = () => null) {
  const startTime = Date.now();
  const pollInterval = 5000;

  while (Date.now() - startTime < timeout) {
    let failed = null;
    try {
      const server = await read();
      if (isUp(server)) {
        return server;
      }
      failed = failure(server);
    } catch (error) {
      // Network errors - continue retrying
      if (Date.now() - startTime >= timeout - pollInterval) {
        throw new Error(`Failed to check server status: ${error.message}`);
      }
    }
    if (failed) throw failed;

    await new Promise((r) => setTimeout(r, pollInterval));
  }

  throw new Error('Server creation timed out');
}

/**
 * Normalize an OpenSSH public key to `${type} ${base64Body}` for MATERIAL
 * comparison: the createSSHKey of DigitalOcean, Linode, Vultr and Scaleway
 * finds an existing key by it. DigitalOcean dedupes SSH keys by fingerprint
 * (the type+body bytes) account-wide, regardless of name or trailing comment
 * (see its createSSHKey). Collapses whitespace runs and drops the optional
 * trailing comment field, so two representations of the same key (different
 * comment, different spacing) normalize identically.
 * @param {string} [publicKey]
 * @returns {string}
 */
export function normalizePublicKey(publicKey) {
  const [type, body] = (publicKey || '').trim().split(/\s+/);
  return `${type || ''} ${body || ''}`.trim();
}

/**
 * How many of a server's recent actions the failure log records: a server
 * made minutes before (the case it exists for) has a handful (create, start,
 * a volume attach), so ten holds its whole life.
 */
export const SERVER_VIEW_EVENTS = 10;

/**
 * The hard abort on each read of a server's provider view: the one
 * getServerSummary's probe uses (_serverSummaryAt).
 */
const DIAGNOSIS_READ_TIMEOUT_MS = 5000;

/**
 * @typedef {object} ServerProviderEvent
 * @property {string} action - the provider's name for it (Hetzner `create_server`, DigitalOcean `create`, Linode `linode_boot`)
 * @property {string|null} status - in the provider's words (`success`, `completed`, `finished`, `failed`, ...)
 * @property {string|null} started
 * @property {string|null} finished
 * @property {string|null} error - what the provider said went wrong, when it did
 */

/**
 * What the provider itself says about one server (describeServerForDiagnosis).
 * @typedef {object} ServerProviderView
 * @property {string|number} id
 * @property {string|null} name
 * @property {string|null} status - the provider's own state word (Hetzner `running`, DigitalOcean `active`, Vultr `ok`, ...)
 * @property {string|null} [detail] - provider state worth reading beside it (Vultr's power and subscription, Scaleway's state_detail)
 * @property {string|null} created - when the provider says it was made
 * @property {string|null} location - datacenter, region or zone
 * @property {string|null} [plan] - the size the provider gave it, in its own
 *   words (Hetzner `server_type.name`, DigitalOcean `size_slug`, Linode
 *   `type`, Vultr `plan`, Scaleway `commercial_type`: the field each
 *   getServerSummary reads from the same response)
 * @property {string|null} publicIp - the public IPv4 the provider lists for
 *   it (the provider's getPublicIP), read from the same server read; null
 *   when it lists none
 * @property {string|null} privateIp - its address on the cluster's private
 *   network, as the provider lists it; null when it lists none or the read
 *   does not carry it
 * @property {string} [privateIpNote] - why `privateIp` is not known: a read
 *   that failed, or a server read that never carries it
 * @property {ServerProviderEvent[]} events - newest first, at most SERVER_VIEW_EVENTS
 * @property {string} [eventsError] - why the recent actions could not be read
 * @property {string} [eventsNote] - why this provider has none to read
 */

/**
 * What the provider itself says about one block volume
 * (describeVolumeForDiagnosis), named fields only.
 * @typedef {object} VolumeProviderView
 * @property {string} id
 * @property {string|null} label
 * @property {string|null} blockType - the provider's word for the kind of volume (Vultr `high_perf`, `storage_opt`)
 * @property {string|null} region
 * @property {number|null} sizeGb
 * @property {string|null} status
 * @property {string|null} attachedToInstance - the server it is attached to, null when none
 * @property {string|null} created
 */

/**
 * Events newest first by their start, at most SERVER_VIEW_EVENTS. A provider
 * whose listing order its API does not promise sorts here.
 * @param {ServerProviderEvent[]} events
 * @returns {ServerProviderEvent[]}
 */
function newestEventsFirst(events) {
  const at = (e) => Date.parse(e.started ?? '') || 0;
  return [...events].sort((a, b) => at(b) - at(a)).slice(0, SERVER_VIEW_EVENTS);
}

/**
 * Read a server's recent actions for its provider view, never failing the
 * view: a refused or failed read comes back as `eventsError`, beside the
 * status the server read already has.
 * @param {Promise<ServerProviderEvent[]>} read
 * @returns {Promise<{events: ServerProviderEvent[], eventsError?: string}>}
 */
export async function eventsOrWhyNot(read) {
  try {
    return { events: newestEventsFirst(await read) };
  } catch (err) {
    return { events: [], eventsError: String(err?.message ?? err).slice(0, 200) };
  }
}

/**
 * The k3s boot user-data for one node role of `Provider`: its K8S_BOOT script
 * loaded for the role, its comment-only and blank lines dropped
 * (stripShellComments: a node is sent no comments), the vars filled, and its
 * wire step applied. The one render behind getK8sMasterUserData,
 * getK8sWorkerUserData and getK8sDbUserData.
 *
 * The lines are dropped from the template, before any var is filled, so which
 * lines go depends on the repo's files alone, never on a deploy's values.
 *
 * The render helper is imported here, never at this file's top level, like
 * the IAC PROGRAM DISPATCH statics below: every command loads this file at
 * startup.
 * @param {typeof BaseProvider} Provider
 * @param {'master' | 'worker' | 'db'} role
 * @param {Record<string, unknown>} vars
 * @returns {Promise<string>}
 */
async function k8sUserData(Provider, role, vars) {
  const { loadCloudInit, masterAddedVars, renderScript, stripShellComments } = await import(
    '../iac/cloud-init.js'
  );
  const { id, master, worker } = Provider.K8S_BOOT;
  const [template, added] =
    role === 'master'
      ? [loadCloudInit(master), masterAddedVars(id)]
      : [loadCloudInit(worker, { role }), {}];
  return Provider.k8sUserDataForWire(
    renderScript(stripShellComments(template), { ...vars, ...added }),
  );
}

/**
 * Why a provider's API refused `response`: the reason its JSON error body
 * gives (the class's errorReason), or 'Unknown error' when the body is not
 * JSON or gives none. Reads the body.
 * @param {{ errorReason: (body: object) => string|undefined }} Provider
 * @param {Response} response
 * @returns {Promise<string>}
 */
export async function refusalReason(Provider, response) {
  const body = (await response.json().catch(() => null)) ?? {};
  return Provider.errorReason(body) || 'Unknown error';
}

/**
 * fetchServerTypes's body for a provider whose catalog is one paginated
 * listing (DigitalOcean, Linode, Vultr): `walk` lists it, the class's
 * parseCatalog turns it into the catalog statics, and they are set on the
 * class. Once loaded, later calls return true without asking again. Never
 * throws: false leaves SERVER_TYPES as the offline fallback.
 *
 * Three answers keep the fallback, because each would otherwise wipe
 * SERVER_TYPES and set the truthy `_locationTypes = {}` short-circuit,
 * trading the populated fallback for nothing for the process's life:
 *   - an incomplete walk: a truncated catalog must never pose as live truth
 *     (the truncated-listing failure class of 2026-07-30);
 *   - an empty one: a 200 whose body lacks the list's key walks "complete"
 *     with no items, and no provider's catalog is ever really empty;
 *   - a catalog parseCatalog filters to nothing (PR #214 re-review): the same
 *     hole one layer down.
 * @param {typeof BaseProvider & { parseCatalog: (items: object[]) => { SERVER_TYPES: object } }} Provider
 * @param {() => Promise<{items: object[], complete: boolean}>} walk
 * @returns {Promise<boolean>} true if live data was loaded
 */
export async function loadCatalog(Provider, walk) {
  if (Provider._locationTypes) return true; // already fetched
  try {
    const { items, complete } = await walk();
    if (!complete || items.length === 0) return false;
    const catalog = Provider.parseCatalog(items);
    if (Object.keys(catalog.SERVER_TYPES).length === 0) return false;
    Object.assign(Provider, catalog);
    return true;
  } catch {
    return false;
  }
}

/**
 * The server price records a live catalog read (`_prices`, fetchServerTypes)
 * states for the types this provider picks from (ROLE_CANDIDATES), in
 * `currency`: one per type and location, or one with location null where
 * the provider prices a type the same everywhere. Only the candidates: they
 * are the types the CLI prices, and every plan in every location would make
 * the per-user cache megabytes.
 *
 * @param {{API_BASE: string, _prices: object|null, ROLE_CANDIDATES: Record<string, string[]>}} Provider
 * @param {string} currency - ISO code
 * @param {string} catalogPath - the catalog endpoint under API_BASE the prices were read from
 * @param {string} checked - ISO date
 * @returns {object[]}
 */
export function serverPriceRecords(Provider, currency, catalogPath, checked) {
  const url = `${Provider.API_BASE}${catalogPath}`;
  const types = new Set(Object.values(Provider.ROLE_CANDIDATES ?? {}).flat());
  const records = [];
  const record = (type, amount, location) => {
    const price = catalogPrice(amount);
    if (price === null) return;
    records.push({
      item: `server:${type}`,
      amount: price,
      currency,
      unit: 'month',
      location,
      source: 'api',
      url,
      checked,
    });
  };
  for (const type of types) {
    const price = Provider._prices?.[type];
    if (price !== null && typeof price === 'object') {
      for (const [location, amount] of Object.entries(price)) record(type, amount, location);
    } else {
      record(type, price, null);
    }
  }
  return records;
}

/** Today as a price record's `checked` date (UTC). */
export function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

export class BaseProvider {
  /**
   * Provider display name (e.g., "Hetzner Cloud")
   * @type {string}
   */
  static NAME = 'Base Provider';

  /**
   * API base URL
   * @type {string}
   */
  static API_BASE = '';

  /**
   * Available regions
   * @type {Object<string, string>}
   */
  static REGIONS = {};

  /**
   * Available server types
   * @type {Object<string, {vcpu: number, ram: number, disk: number, price: string}>}
   */
  static SERVER_TYPES = {};

  /**
   * The offline catalog: the server types getServerTypesForRegion lists for
   * every region before a live fetchServerTypes has filled `_locationTypes`.
   * Specs only, no prices.
   * @type {Object<string, {vcpu: number, ram: number, disk: number}>}
   */
  static FALLBACK_SERVER_TYPES = {};

  /**
   * Default server type
   * @type {string}
   */
  static DEFAULT_TYPE = '';

  /**
   * Default region for HA deployments
   * @type {string[]}
   */
  static HA_REGIONS = [];

  /**
   * Each region's continent, in the provider's order of preference. A primary
   * and its standby stay on one continent, so replication never pays an
   * ocean crossing.
   * @type {Record<string, string>}
   */
  static REGION_CONTINENT = {};

  /**
   * The conventional standby pairs, in both directions where they apply:
   * what conventionalStandbyRegion answers before it looks for another
   * region on the primary's continent.
   * @type {Record<string, string>}
   */
  static STANDBY_PAIRS = {};

  /**
   * The standby for a primary with no pair and no other region on its
   * continent. It has a pair of its own in STANDBY_PAIRS, so it is never the
   * answer for itself (provider-contract.test.ts).
   * @type {string}
   */
  static STANDBY_LAST_RESORT = '';

  /**
   * Deploy tiers (see `src/lib/deploy/tier-registry.js` TIERS) this
   * provider supports. Enforced by `assertTierSupported()` (lib/providers/index.js)
   * at deploy-mode selection (prompts.js) and orchestrator entry — a
   * provider that doesn't list a tier here must never reach that tier's
   * deploy code.
   * @type {string[]}
   */
  static SUPPORTED_TIERS = [];

  // ── Engine-literal relocations, values verbatim (C7b) ───────────────
  // These were inline literals scattered across the compose-ha/compose/k3s
  // deploy code before C7b. Hoisting them onto the provider class does not
  // change behavior — every value below is relocated byte-for-byte from its
  // original call site (see each field's @type comment for its origin).

  /**
   * Default server type for a single-server compose deploy, and the
   * fallback compose-ha nodes use when the caller didn't specify one.
   * RCA (2026-07-22): compose-ha previously had its own
   * `DEFAULT_COMPOSE_HA_TYPE` static, but the orchestrator always resolved
   * `serverType` before the compose-ha effect ran, so that fallback was
   * dead code in every real deploy — deleted rather than left to drift
   * from the value actually observed (cx23, i.e. this static).
   * @type {string}
   */
  static DEFAULT_COMPOSE_TYPE = '';

  /**
   * Default node server type (master/database/worker) for a k3s deploy when
   * the caller didn't specify one.
   * @type {string}
   */
  static DEFAULT_K8S_NODE_TYPE = '';

  // ── Compose-tier replacement-server identity (scale/replacement path) ──
  // The scale/replacement path (scale.js's scaleServers) provisions a fresh
  // server directly via createServer(), bypassing this provider's Pulumi
  // program (getComposeProgram) entirely — these two statics let it
  // reconstruct the identical image + user-data that program would have
  // provisioned, instead of relying on an implicit provider-specific
  // default (RCA 2026-07-24: a DO compose scale sent NO `image` field at
  // all, because scale.js's createServer call omitted `image` counting on
  // HetznerProvider.createServer's own `image` fallback — a
  // fallback DigitalOceanProvider.createServer has no equivalent of, so DO
  // rejected the droplet create with "invalid image for Droplet creation").

  /**
   * The OS image every server of this provider boots, in its own spelling:
   * a compose server, each k8s node, a replacement server the scale path
   * creates by REST, and a worker carbon-autoscaler creates
   * (renderCarbonAutoscalerConfig, deploy/k8s/k3s.js). The Pulumi programs
   * read it, so this is the one place a release moves
   * (ubuntu-release-census.test.ts).
   * @type {string}
   */
  static OS_IMAGE = '';

  /**
   * Build this provider's compose-tier boot user-data (the cloud-init
   * payload a fresh compose VPS/droplet runs at boot). MUST return
   * byte-identical output to what `getComposeProgram` hands its server
   * resource's `userData`/`user_data` field — see each subclass override
   * for the single source of truth it delegates to.
   * @returns {Promise<string>}
   */
  static async getComposeUserData() {
    throw new Error('getComposeUserData() must be implemented by subclass');
  }

  /**
   * How long `setupServer` (lib/deploy/compose/index.js) waits on a freshly
   * provisioned server for cloud-init's `/var/lib/vibecarbon/ready` marker
   * before giving up. No provider's image ships Docker: every compose server
   * installs the latest docker-ce from Docker's apt repo inside cloud-init
   * (iac/docker-install.js), which takes 3 to 5 minutes, so the budget is
   * 600 s on all five. A provider overrides it only for a measured reason.
   * @type {number}
   */
  static CLOUD_INIT_READY_TIMEOUT_MS = 600_000;

  /**
   * waitForServer's create→ready budget. 300s is calibrated for providers
   * whose servers go active in seconds-to-a-minute (Hetzner, Linode,
   * Scaleway). A provider whose routine boot approaches this ceiling MUST
   * override it rather than let ordinary variance become a hard timeout —
   * Vultr did (OS readiness ~295s observed, run 31663154544) and
   * DigitalOcean did (droplet still not active at 300s during the d2
   * compose-ha scale, 2026-09-01; the droplet went active moments later and
   * had to be swept as an orphan). Same doctrine as
   * CLOUD_INIT_READY_TIMEOUT_MS above.
   * @type {number}
   */
  static WAIT_FOR_SERVER_TIMEOUT_MS = 300_000;

  /**
   * Kubernetes cluster-addon asset identity — pure string data (C7c). The
   * daemonset name, label selectors, and deployment name this provider's
   * CCM/CSI addons register under, plus the env var name its CCM expects
   * for network identity. No behavior of its own; consumers read these
   * strings to interrogate/wait-on the addon resources.
   *
   * Consumers (reality-driven — only fields an actual call site reads are
   * declared; see hetzner.js for the verbatim values each was hoisted
   * from):
   *   - scale.js's post-resize CSI-rollout wait (`csiNodeDaemonSet`)
   *   - diagnose.js's network-section CCM/CSI log selectors
   *     (`ccmSelector`, `csiControllerSelector`) and its CCM env-var probe
   *     (`ccmDeployment`)
   *   - shell.js's network env export + welcome banner (`networkEnvVar`)
   * @type {{
   *   csiNodeDaemonSet: string,
   *   csiControllerSelector: string,
   *   ccmDeployment: string,
   *   ccmSelector: string,
   *   networkEnvVar: string,
   * }}
   */
  static K8S_ASSETS = {
    csiNodeDaemonSet: '',
    csiControllerSelector: '',
    ccmDeployment: '',
    ccmSelector: '',
    networkEnvVar: '',
  };

  /**
   * The Kubernetes StorageClass name this provider's CSI driver creates by
   * default (e.g. Hetzner's `hcloud-volumes`, DigitalOcean's
   * `do-block-storage`). k8s manifests that provision a
   * PersistentVolumeClaim ship a `{{K8S_STORAGE_CLASS}}` placeholder — the
   * provider-specific literal must never reach a checked-in manifest.
   *
   * Resolution is PRE-APPLY, not a deploy-time kubectl PATCH: unlike a
   * Deployment's container image or a ConfigMap's data (mutable, patched
   * AFTER `kubectl apply` elsewhere in `applyK3sManifests`), a PVC's
   * `spec.storageClassName` is immutable once the object is created — the
   * API server rejects any later patch to it. So the placeholder must be
   * resolved BEFORE the manifest is ever applied.
   *
   * It is deliberately NOT resolved by `add.js` either (which copies these
   * manifests out of the packaged `services/` dir into the user's project
   * on `vibecarbon add observability`): `add` has no reliable
   * per-environment provider signal — provider is resolved and persisted
   * per-ENVIRONMENT at `deploy` time (`resolveProvider`,
   * deploy/prompts.js), and `add` can run before any environment has ever
   * deployed. The placeholder therefore survives `add` untouched and is
   * resolved by `applyK3sManifests` itself (M3 Task 4:
   * `renderK8sStorageClassPlaceholder`, deploy/k8s/k3s.js), which already
   * has the deploy's authoritative resolved `ProviderClass` in scope. It
   * renders a TEMP COPY of the manifest directory (never rewrites the
   * project's own checked-in files) and points the apply at that
   * copy — so the concrete literal exists before the object is ever
   * created, and no placeholder ever reaches a live cluster.
   * @type {string}
   */
  static K8S_STORAGE_CLASS = '';

  /**
   * The CSI driver this provider's k8s clusters provision volumes with, as
   * destroy reads the cluster's PersistentVolumes (csi-volumes.js):
   *   - `name`: the driver, as a PV's `spec.csi.driver` names it;
   *   - `regionKeys`: the PV nodeAffinity matchExpression keys the driver
   *     writes its topology segment under;
   *   - `volumeId(handle)`: the provider volume id `deleteVolume()` takes,
   *     read out of the PV's `volumeHandle`, or null for a handle it cannot
   *     read (deleting by an id we can't interpret deletes the wrong thing).
   * null: no driver whose volumes a destroy may delete.
   * @type {{ name: string, regionKeys: string[], volumeId: (handle: string) => string|null }|null}
   */
  static CSI_DRIVER = null;

  /**
   * The smallest volume, in GiB, this provider's CSI driver can create. Every
   * render that resolves `{{K8S_STORAGE_CLASS}}` raises a `storage: <n>Gi`
   * request below it in the same file to it (renderK8sStorageClassPlaceholder
   * and renderK8sBase, deploy/k8s/k3s.js), because a claim the provider's API
   * refuses stays Pending for good. 0: the driver takes any size, rounding a
   * small request up itself, as Hetzner's and Linode's do.
   * @type {number}
   */
  static K8S_MIN_VOLUME_GI = 0;

  /**
   * Whether a k8s destroy may delete a detached `pvc-*` CSI volume in one of
   * the cluster's regions when nothing proves whose it is: the identity
   * capture of the cluster's PersistentVolumes failed, and no server of
   * another owner runs in that region (the `pvc-in-cluster-region` match in
   * cleanupOrphanedVolumes, destroy.js). True keeps that backstop, which is
   * how a volume detached before a failed capture is still collected on
   * Hetzner, DigitalOcean and Linode. False makes such a match a reported
   * deferral (`no-owner-signal`) that fails the destroy: Vultr's and
   * Scaleway's CSI volumes carry no tags, so only a captured id proves one is
   * this environment's, and a region-wide guess there could delete another
   * cluster's disk.
   * @type {boolean}
   */
  static ORPHAN_VOLUME_REGION_GUESS = true;

  /**
   * Whether this provider's k8s program gives each cluster a floating (or
   * reserved) IP for its ingress, exported as the `floatingIp` output, which
   * deployK3s then requires. Hetzner, Linode and Scaleway do. DigitalOcean
   * and Vultr do not: their clusters' domains point at the master's own
   * address (clusterIngressIp, lib/deploy/k8s/ingress-ip.js). The program census
   * (tests/unit/iac/k8s-floating-ip-output-census.test.ts) holds every k8s
   * program's outputs to this flag.
   * @type {boolean}
   */
  static K8S_FLOATING_IP = true;

  /**
   * Whether this provider's programs, compose and k8s, leave the operator
   * rules (SSH on 22 and, on a cluster, the Kubernetes API on 6443, from the
   * operator CIDRs) to REST, so that each firewall rule has one writer. Then
   * a fresh firewall has neither after the infra up, and every deploy writes
   * them right after it, before its first ssh (writeOperatorRulesAfterUp,
   * lib/operator-ip.js), through applyOperatorCidrs with their `ports`.
   * Vultr opts in: its rules are separate resources with their own ids,
   * `vibecarbon access` rewrites the operator ones, and a rule both the
   * program and REST wrote was created again by the next up, which Vultr
   * refuses. Every other provider's program writes them itself and keeps
   * this false (tests/unit/deploy/k8s-operator-rules-after-up.test.ts, and
   * compose-operator-rules-after-up.test.ts beside it).
   * @type {boolean}
   */
  static OPERATOR_RULES_AFTER_UP = false;

  /**
   * Whether a refresh reads an inline k8s firewall's rules back in the shape
   * its program declares them. Then an up after a REST rule write (the
   * k8s-ha replication rule, an operator push) plans no firewall change, as
   * long as the program declares what REST wrote, and a planned change means
   * it did not. Scaleway's provider rebuilds a rule REST moved to another
   * index in its own shape, so the first up after such a write rewrites the
   * group, to the same rules (ScalewayProvider). The e2e scale check reads a
   * firewall change in the scale's output as a dropped rule only where this
   * holds (tests/e2e/checks/scale-ha.ts). Meaningless on a provider whose
   * program declares no rule REST writes (OPERATOR_RULES_AFTER_UP).
   * @type {boolean}
   */
  static K8S_FIREWALL_RULES_READ_BACK_IN_PLACE = true;

  /**
   * Whether this provider's compose program gives the server a floating (or
   * reserved) IP. Scaleway's does (a flexible IP); no other provider's does.
   * Compose destroy deletes the server by its API, which frees only an IP
   * still attached to it, so where this is true destroy also looks for one
   * by the environment's labels (deleteReservedIpsByLabels): a deploy killed
   * between creating the IP and the server leaves it attached to nothing.
   * The program census (tests/unit/iac/floating-ip-backstop-census.test.ts)
   * holds every program to it.
   * @type {boolean}
   */
  static COMPOSE_FLOATING_IP = false;

  /**
   * Whether this provider's createServer gives an autoscaled k8s worker a
   * floating (or reserved) IP of its own. Scaleway's does (a flexible IP,
   * tagged with the worker's labels: its cluster and environment, no
   * project); no other provider's does. deleteServer releases it with the
   * worker; where this is true, the k8s destroy backstop also looks for one
   * by the stack's cluster name and environment, which finds one a failed
   * release left (sweepK8sBackstopTargets).
   * @type {boolean}
   */
  static K8S_AUTOSCALED_WORKER_IPS = false;

  /**
   * What the provider calls a floating or reserved IP, in destroy's lines.
   * @type {string}
   */
  static RESERVED_IP_NAME = 'reserved IP';

  /**
   * The Secrets this provider's cloud controller and CSI driver read the
   * provider API token from, with their values: deployK3s hands them to the
   * cluster after boot, on every deploy (applyCloudSecrets,
   * deploy/k8s/k3s.js), so the token need not live in a node's user data.
   * Exactly the Secrets and keys the upstream manifests the master's boot
   * script installs read (their secretKeyRefs), no more: every key is
   * another copy of the token
   * (tests/unit/deploy/k8s-cloud-secrets.test.ts holds them to a record of
   * those manifests). None on a provider without a k8s tier. `stringData`
   * holds the plain values; the one renderer writes them base64 under
   * `data` (secretManifest, deploy/k8s/secret-apply.js).
   * @param {{token: string, region?: string}} _values - the operator's
   *   provider API token, and the cluster's region as `REGIONS` keys it (a
   *   zone on Scaleway, whose CSI controller reads it; the rest ignore it)
   * @returns {Array<{namespace: string, name: string, stringData: Record<string, string>}>}
   */
  static k8sCloudSecrets(_values) {
    return [];
  }

  /**
   * The operator variables the in-cluster provider reads besides its API
   * token, with their values: what the carbon-autoscaler pod needs in its env
   * for createServer to work. Each entry goes into the
   * kube-system/carbon-autoscaler-config Secret under its own name, which
   * deploy and scale's bounds re-patch both write (carbonAutoscalerSecretYaml),
   * and carbon/k8s/base/cluster-autoscaler/deployment.yaml maps it into the
   * carbon-autoscaler container as an optional secretKeyRef of the same name
   * (tests/unit/autoscaler/autoscaler-env-census.test.ts holds the two to
   * each other). Only what the autoscaler reaches: createServer,
   * deleteServer, listServers, listNetworks and findFirewallByName. None
   * here: every other provider's API takes the token alone. An override
   * throws, naming the variable, when one is unset: applyK3sManifests reads
   * it before anything is applied, so the deploy stops there.
   * @returns {Record<string, string>}
   */
  static k8sAutoscalerEnv() {
    return {};
  }

  /**
   * The CSI attach refusals this provider gives that never clear on the
   * server that got them: the wordings of a FailedAttachVolume event's
   * message that, once they have held two minutes, stop the db rollout wait
   * at once with VolumeAttachRefusedError (watchDbAttach,
   * persistentAttachRefusal in src/lib/deploy/replication.js) instead of
   * spending the rest of its budget. Only measured wordings: each entry
   * cites the runs it was read in, and
   * tests/unit/deploy/db-attach-watch.test.ts holds every pattern to a
   * measured message. None by default, so every other refusal keeps the
   * wait's own timeout.
   * @type {ReadonlyArray<RegExp>}
   */
  static ATTACH_REFUSALS_PERMANENT = Object.freeze([]);

  /**
   * The Pulumi type token of the server (VM) this provider's IaC programs
   * create, one of SERVER_RESOURCE_TYPES (lib/iac/create-timeout.js). Every
   * program of the provider builds its servers as this type and no other
   * (tests/unit/iac/server-create-timeouts-census.test.ts). The e2e deploy
   * budget reads it to pick the provider's server creates out of a deploy's
   * per-resource timings (lib/iac/resource-timing.js), because the time a
   * provider takes to create a server is its wait, not the deploy's.
   * @type {string}
   */
  static SERVER_RESOURCE_TYPE = '';

  /**
   * Whether an in-place resize of this provider's server needs the stall
   * watch (lib/iac/resize-stall.js), which stops the up, whatever command
   * started it, once a resizing server sits down on its old plan (powered
   * off, or powered on and not answering) for RESIZE_STALL_MINUTES. Every
   * provider decides
   * (tests/unit/iac/resize-stall-census.test.ts):
   *   - `{ planInput, publicIpOutput }`: watched. `planInput` is the server
   *     input a resize changes, `publicIpOutput` the output holding its
   *     public address, and the class implements readResizeState;
   *   - `{ notNeeded: '<one line>' }`: not watched, and why.
   * @type {Readonly<{ planInput: string, publicIpOutput?: string } | { notNeeded: string }>}
   */
  static RESIZE_STALL_WATCH = Object.freeze({ notNeeded: '' });

  /*
   * Quirks of this provider's bridged Pulumi provider that lib/iac/index.js
   * works around. Each is null where the provider has none, which costs
   * nothing: no state read, no API call.
   */

  /**
   * The resource types whose Read fails a refresh on a 404 instead of dropping
   * the resource, with how to ask the API whether one is gone
   * (lib/iac/gone-resources.js). pruneGoneResources takes those out of the
   * state before every refresh.
   * @type {Readonly<Record<string, import('../iac/gone-resources.js').GoneProbe>>|null}
   */
  static STATE_GONE_PROBES = null;

  /**
   * After a pre-up refresh, undo what the refresh wrote into the state that
   * the up would fail on (repairRefreshedState in lib/iac/index.js). Takes
   * exportStack's result and changes it in place; returns the log line for
   * what it changed, or null when it changed nothing.
   * @type {((state: object) => string|null)|null}
   */
  static repairRefreshedState = null;

  /**
   * Made once per `pulumi up` (runUp in lib/iac/index.js): `onEvent` sees each
   * engine event, and `explain` turns the up's failure into a plainer error,
   * or returns null to leave it as it is.
   * @type {(() => {onEvent: (event: object) => void, explain: (err: unknown) => Error|null})|null}
   */
  static upFailureExplainer = null;

  /**
   * The reason in an error body of this provider's API, or '' when it gives
   * none (refusalReason). Each provider words its errors in its own field.
   * @param {any} _body - the parsed JSON body; {} when it was not JSON
   * @returns {string|undefined}
   */
  static errorReason(_body) {
    return '';
  }

  /**
   * One read of a resizing server for the stall watch: whether it is powered
   * on (null when the provider's power state is missing or not one the class
   * knows), the plan the provider reports, and `detail`, the provider's own
   * status words for the log and the error. One bounded GET, never retried;
   * a failed read throws, and the watch treats it, like a null power state,
   * as no news. Only a provider whose RESIZE_STALL_WATCH names a planInput
   * implements it.
   *
   * `reachable`, for a server powered on: whether it answers on its SSH port
   * from this machine (lib/tcp-answers.js), null when the probe could not
   * run. A provider whose resizes can stall with the server still reported
   * running reads it (Vultr, run 46515843791); one that leaves it out is
   * read by its power alone.
   * @param {string} _serverId
   * @returns {Promise<{ poweredOn: boolean | null, plan: string | null, detail?: string, reachable?: boolean | null }>}
   */
  async readResizeState(_serverId) {
    throw new Error(`${this.constructor.NAME} does not watch resizes`);
  }

  // ── S3-egress VPC allowance (M3 Task 9c) ─────────────────────────────
  // On DigitalOcean, same-region Spaces endpoints resolve INSIDE pods to a
  // VPC-internal gateway address (e.g. nyc3.digitaloceanspaces.com ->
  // 10.10.15.254, top of the cluster VPC's 10.10.0.0/20) — the S3-purposed
  // egress rules in app-policy/registry-policy/db-s3-egress
  // (carbon/k8s/base/{app,registry}/*.yaml, carbon/k8s/base/
  // network-policies.yaml) allow 443 to 0.0.0.0/0 EXCEPT RFC1918, which cuts
  // that gateway address off. Hetzner is unaffected — its Object Storage
  // endpoints resolve to public IPs — so BOTH statics below default to
  // "no extra allowance" and only DigitalOceanProvider overrides them.

  /**
   * This provider's cluster VPC/private-network CIDR, used ONLY as
   * `deployK3s`'s (src/lib/deploy/k8s/k3s.js) resume-compat fallback when a
   * persisted `k3s-infra` step result predates the `vpcCidr` Pulumi output
   * field (mirrors the masterPrivateIp/dbPrivateIp fallback-default
   * pattern already established there). Empty on the base class — a
   * provider whose S3 endpoints never need the extra allowance (Hetzner)
   * has no reason to carry one.
   * @type {string}
   */
  static DEFAULT_VPC_CIDR = '';

  /**
   * Extra CIDR(s) this provider's S3-purposed NetworkPolicy egress rules
   * (app/registry/db-s3-egress) must ADDITIONALLY allow TCP 443
   * to, beyond the standard `0.0.0.0/0 except RFC1918` rule — see the
   * section doc above for the DO VPC-gateway RCA. Pure, provider-neutral
   * default: no extra CIDR needed. `applyK3sManifests` calls this (via
   * optional chaining, so a hand-rolled test double that predates this
   * method still behaves as "no extra CIDRs") to decide whether to render
   * and apply `carbon/k8s/base/s3-egress-vpc/s3-egress-vpc.yaml`.
   * @param {string} [_vpcCidr] - This deploy's cluster VPC CIDR (only
   *   meaningful to a provider that overrides this method).
   * @returns {string[]}
   */
  static getS3EgressExtraCidrs(_vpcCidr) {
    return [];
  }

  /**
   * The k3s boot scripts this provider's nodes run, by basename inside
   * carbon/cloud-init/k3s/, and the id its master's added vars are looked up
   * by (masterAddedVars in lib/iac/cloud-init.js). The database node has no
   * script of its own: it boots `worker` as the db role (AGENT_ROLES there).
   * Every subclass declares it (provider-contract.test.ts).
   * @type {{ id: string, master: string, worker: string }}
   */
  static K8S_BOOT = { id: '', master: '', worker: '' };

  /**
   * A rendered boot script as this provider's user-data path can carry it.
   * Unchanged here; a provider whose path cannot be trusted with some bytes
   * overrides it (DigitalOcean: ASCII only). Every k3s user-data static
   * below returns through it, so the nodes the Pulumi program creates and
   * the workers the autoscaler creates get the same treatment.
   * @param {string} userData
   * @returns {string}
   */
  static k8sUserDataForWire(userData) {
    return userData;
  }

  /**
   * Render this provider's k3s MASTER-node boot user-data: K8S_BOOT.master
   * with the caller's vars and the ones only the provider knows (the CSI
   * install's image rewrites and any embedded manifest, masterAddedVars).
   * The provider's k8s Pulumi program bakes it into the master server.
   *
   * The vars a caller passes are the provider's own (its program's master
   * call is the list): a caller must not assume one provider's set fits
   * another's script.
   * @param {Record<string, unknown>} vars - Template vars; provider-specific.
   * @returns {Promise<string>}
   */
  static async getK8sMasterUserData(vars) {
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic, the subclass's K8S_BOOT
    return k8sUserData(this, 'master', vars);
  }

  /**
   * Render this provider's k3s WORKER-node boot user-data (K8S_BOOT.worker).
   * The provider's Pulumi program boots its static workers from it, and
   * carbon-autoscaler's `nodeGroups['worker-pool'].cloudInit`
   * (renderCarbonAutoscalerConfig) is this same render, so every node the
   * autoscaler creates runs it too.
   * @param {Record<string, unknown>} vars - k3s_version, k3s_token and
   *   master_ip (the master's private address).
   * @returns {Promise<string>}
   */
  static async getK8sWorkerUserData(vars) {
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic, the subclass's K8S_BOOT
    return k8sUserData(this, 'worker', vars);
  }

  /**
   * Render this provider's k3s DATABASE-node boot user-data: the worker
   * script loaded as the db role, which adds the dedicated=db label and
   * taint at join time (AGENT_ROLES in lib/iac/cloud-init.js). The node is
   * Pulumi-static, never created by the autoscaler.
   * @param {Record<string, unknown>} vars - Same set as getK8sWorkerUserData.
   * @returns {Promise<string>}
   */
  static async getK8sDbUserData(vars) {
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic, the subclass's K8S_BOOT
    return k8sUserData(this, 'db', vars);
  }

  /**
   * Environment variable vibecarbon reads/writes for this provider's API
   * token.
   * @type {string}
   */
  static TOKEN_ENV = '';

  /**
   * Environment variable the provider's own CLI/IaC tooling expects (e.g.
   * what the Pulumi provider plugin reads).
   * @type {string}
   */
  static CLI_TOKEN_ENV = '';

  /**
   * Build the env-var map an IaC/provider-CLI subprocess needs to
   * authenticate as this provider — Pulumi's Automation-API child
   * (`buildEnv`, src/lib/iac/index.js), the `hcloud` invocation in
   * console.js, and the shell/diagnose kubectl+ssh env exports all merge
   * this map instead of hand-writing `env[Provider.CLI_TOKEN_ENV] = token`
   * (the build-iac-env-census test bans that construction outside this
   * file).
   *
   * The default covers every single-credential provider:
   * `{ [CLI_TOKEN_ENV]: token }`. A provider whose IaC tooling needs MORE
   * than one variable (Scaleway reads the operator's SCALEWAY_* triple and
   * EMITS the SCW_ACCESS_KEY / SCW_SECRET_KEY / SCW_DEFAULT_PROJECT_ID that
   * the Pulumi provider requires) overrides this to return the full bag —
   * and throws an actionable error naming any missing companion env var, so
   * a misconfigured deploy fails at deploy start instead of mid-Pulumi with
   * an opaque provider error.
   *
   * @param {string} token - The provider API token/secret (the value
   *   resolveProviderToken() returned for TOKEN_ENV).
   * @returns {Record<string, string>} Env-var name → value map; never empty.
   */
  static buildIacEnv(token) {
    // Deliberately polymorphic — MUST read the CALLING subclass's
    // CLI_TOKEN_ENV (same reasoning as assertAmd64ServerType above; biome's
    // autofix to `BaseProvider.CLI_TOKEN_ENV` would silently break every
    // provider whose CLI var differs from the base's empty string).
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic — see comment above
    return { [this.CLI_TOKEN_ENV]: token };
  }

  /**
   * Value for the `request_checksum_calculation` query parameter on this
   * provider's Pulumi S3 state-backend URL (`resolveBackendUrl`,
   * src/lib/iac/index.js). Empty string = leave Pulumi's own default alone.
   *
   * WHY THIS EXISTS — RCA, CI run 31663154544 (2026-08-13), `E2E (scaleway)`
   * dead ~90s in at the FIRST state write, `pulumi stack select`:
   *
   *   error: write ".pulumi/meta.yaml": operation error S3: PutObject,
   *   StatusCode: 400, InvalidRequest: Value for x-amz-checksum-sha256
   *   header is invalid.
   *
   * Two upstream changes compose into that. Pulumi 3.256.0's
   * `translateLegacyS3Params` (pkg/backend/diy/backend.go) injects
   * `request_checksum_calculation=when_required` into EVERY `s3://` backend
   * URL that sets a custom `endpoint` — which is all of ours — unless the URL
   * or AWS_REQUEST_CHECKSUM_CALCULATION already pins a value. And the
   * gocloud.dev it vendors (v0.46.1-0.20260629181806-a12ddce30739) implements
   * that mode in blob/s3blob/s3blob.go:765 by sending the LITERAL SENTINEL
   * `x-amz-checksum-sha256: UNSIGNED-PAYLOAD`. Real AWS S3 special-cases that
   * string; a store that instead base64-decodes it as a 32-byte digest
   * rejects the write. Scaleway is such a store.
   *
   * DELIBERATELY OPT-IN, NOT A GLOBAL FLIP. On that same run, on that same
   * Pulumi 3.256.0, Hetzner (2h29m), DigitalOcean (1h45m) and Vultr (47m) all
   * ran full green lifecycles — thousands of state writes — with the sentinel.
   * They tolerate it. The opposite mode is not free: `when_supported` restores
   * the v2 SDK's CRC32 aws-chunked streaming upload, which is exactly what
   * Pulumi's injection was ADDED to work around for other third-party stores
   * (pulumi/pulumi#23764, IBM COS). So flipping every provider would trade a
   * proven-broken provider for three proven-green ones. Each provider declares
   * what its own store accepts; silence means "Pulumi's default is fine here".
   *
   * @type {string} '' | 'when_supported' | 'when_required'
   */
  static STATE_BACKEND_CHECKSUM_CALCULATION = '';

  /**
   * Pulumi stack config for this provider's plugin, as plain `pkg:key` strings.
   * Only for settings the plugin has no environment variable for: credentials
   * go through buildIacEnv. Written on every stack open, because each open is a
   * fresh temporary workspace and a value set once would be gone on the next.
   * @type {Record<string, string>}
   */
  static IAC_STACK_CONFIG = {};

  /**
   * The `[accessKeyEnv, secretKeyEnv]` pair this provider's object-storage
   * credentials are read from — the env vars `promptObjectStorageCredentials`
   * (and the guided-setup `getS3Credentials` behind it) consult before falling
   * through to an interactive prompt.
   *
   * Declared as provider metadata rather than re-derived at each call site so
   * destroy can name the MISSING variable in its leak-risk warning without
   * hard-coding Hetzner's pair — the same defect class as the pre-M3-Task-9g
   * raw `process.env.HETZNER_ACCESS_KEY` read in destroy.js, which resolved
   * Hetzner's keys on every provider and 403'd against Spaces.
   * @type {[string, string]|[]}
   */
  static OBJECT_STORAGE_ENV = [];

  /**
   * What this provider calls its object storage, in prompts and menu hints
   * (`configure`'s provider menu, the guided key prompt).
   * @type {string}
   */
  static OBJECT_STORAGE_LABEL = 'Object Storage';

  /**
   * The env vars `promptApiToken` collects alongside TOKEN_ENV, setting them
   * on process.env, for a provider whose API credential is more than one
   * value. `configure` saves and summarizes them with the token, and offers
   * no separate object-storage step for keys among them.
   * @type {string[]}
   */
  static TOKEN_COMPANION_ENV = [];

  /**
   * The providerID scheme this provider's CCM stamps on nodes, e.g.
   * `'hcloud://'`. carbon-autoscaler's externalgrpc server uses this to
   * build/match `NodeSpec.providerID` and `ExternalGrpcNode.providerID`
   * (the join key across NodeGroupForNode/NodeGroupNodes — see
   * m2-dossier-externalgrpc.md §5) without hard-coding a provider name.
   * @type {string}
   */
  static PROVIDER_ID_PREFIX = '';

  /**
   * Link to the provider's live pricing page. Prices themselves are never
   * hard-coded here (they change) — point users at this instead.
   * @type {string}
   */
  static PRICING_URL = '';

  /**
   * Default region used when no region is specified.
   * @type {string}
   */
  static DEFAULT_REGION = '';

  /**
   * Create a new provider instance
   * @param {string} apiToken - API token for authentication
   */
  constructor(apiToken) {
    if (!apiToken) {
      throw new Error('API token is required');
    }
    this.apiToken = apiToken;
  }

  // ============================================================================
  // ABSTRACT METHODS - Must be implemented by subclasses
  // ============================================================================

  /**
   * Create a new server
   * @param {object} config - Server configuration
   * @param {string} config.name - Server name
   * @param {string} config.serverType - Server type/size
   * @param {string} config.region - Region/location
   * @param {(string|number)[]} [config.sshKeys] - SSH key ID(s), preferred —
   *   this is the shape scale.js's buildReplacementServerArgs actually sends
   * @param {string|number} [config.sshKeyId] - single SSH key ID, fallback
   * @param {string} config.environment - Environment name
   * @param {(string|number)[]} [config.networks] - Provider network id(s) to
   *   attach the server to at create time (e.g. carbon-autoscaler's worker
   *   creates, which must land on the cluster's private network to join
   *   k3s — see groups.js's `_lookupNetworkId`). Omitted/empty means no
   *   network attachment, the pre-M2 default for compose/scale creates.
   * @returns {Promise<{id: string|number, server?: object}>}
   */
  async createServer(_config) {
    throw new Error('createServer() must be implemented by subclass');
  }

  /**
   * Delete a server. Two modes, keyed on `options.waitUntilGone` (see
   * hetzner.js's `deleteServer` for the canonical merged implementation —
   * this doc mirrors its contract, not its wire-level implementation):
   *
   *   - `waitUntilGone` false/omitted (default — scale semantics): fire the
   *     delete and return once the provider accepts it, without confirming
   *     the resource is actually gone yet.
   *   - `waitUntilGone` true (destroy semantics): delete and then poll
   *     until the provider confirms the resource is gone, so a caller that
   *     immediately recreates a same-named resource doesn't race the
   *     provider's own asynchronous teardown (a recreate-before-drained
   *     race can otherwise collide on a "name already in use" error).
   *
   * `options.onLeftover`: a provider whose server delete can leave a billed
   * resource behind that nothing else finds (Scaleway's detached SBS
   * volumes) hands it to this, as a ledger line, instead of only warning.
   * Every destroy-side call passes it (tests/unit/destroy/entry-keep-class-table.test.ts).
   *
   * @param {string|number} serverId - Server ID
   * @param {{waitUntilGone?: boolean, onLeftover?: (line: ServerLeftover) => void}} [options]
   * @returns {Promise<void|boolean>} void in default mode; in
   *   waitUntilGone mode, true if the server was present at delete time
   *   (poll attempted), false if it was already gone.
   */
  async deleteServer(_serverId, _options) {
    throw new Error('deleteServer() must be implemented by subclass');
  }

  /**
   * Rename a server. Used by scale's final step: once the replacement
   * server has taken over the role, it's renamed from its temporary
   * `-new`-suffixed name to the permanent Pulumi-naming-convention name
   * (`${projectName}-${environment}[-${role}]`) so a later `destroy` or
   * `scale` invocation can find it by name again.
   * @param {string|number} serverId - Server ID
   * @param {string} name - New server name
   * @returns {Promise<void>}
   */
  async renameServer(_serverId, _name) {
    throw new Error('renameServer() must be implemented by subclass');
  }

  /**
   * Get server details
   * @param {string|number} serverId - Server ID
   * @returns {Promise<object>}
   */
  async getServer(_serverId) {
    throw new Error('getServer() must be implemented by subclass');
  }

  /**
   * Wait for a server to become ready/running
   * @param {string|number} serverId - Server ID
   * @param {number} [timeout] - Timeout in milliseconds; subclasses default it
   *   to `this.constructor.WAIT_FOR_SERVER_TIMEOUT_MS` so the budget is
   *   provider-owned.
   * @returns {Promise<object>} Server details when ready
   */
  async waitForServer(_serverId, _timeout = 300000) {
    throw new Error('waitForServer() must be implemented by subclass');
  }

  /**
   * Get a lightweight status summary for a server (status + type name),
   * suitable for a hot read-only probe (C8 — verbatim move of status.js's
   * original getServerInfo; see HetznerProvider.getServerSummary for the
   * canonical shape). MUST be a single raw fetch with a short hard timeout
   * and null-on-any-failure semantics — deliberately NOT routed through
   * this.apiRequest()/fetchWithRetry, since `status` runs this probe on
   * every invocation and a retry policy would multiply its worst-case
   * latency for no benefit.
   * @param {string|number} serverId - Server ID
   * @returns {Promise<{status: string, serverType: string|null}|null>}
   */
  async getServerSummary(_serverId) {
    throw new Error('getServerSummary() must be implemented by subclass');
  }

  /**
   * What the provider itself says about one server, for the failure log of a
   * command whose cluster node never joined or stopped answering
   * (describeServersForLog, src/lib/deploy/k8s/node-join.js): its status,
   * when and where it was made, and its recent actions. Twice a Hetzner
   * database node was lost with nothing recorded of the server's own state
   * (2026-11-06, 2026-11-27), and only the provider could have told a crash
   * from a server that never booted or lost its network.
   *
   * Read-only and cheap: GETs only, each one attempt under
   * DIAGNOSIS_READ_TIMEOUT_MS (_readForDiagnosis), never retried, since it
   * runs on a failure path that must not wait on the API it describes. A
   * failed read of the server throws; a failed read of its history is
   * `eventsError` beside the status that was read (eventsOrWhyNot).
   *
   * The view also carries the server's public and private addresses as the
   * provider lists them (`publicIp`, `privateIp`), from the server read it
   * already makes: the failure says when the public one is not the address
   * the command waited on, and the probe from the k3s server
   * (node-join-probe.js) pings the private one (Vultr run 45956890734).
   *
   * What each provider reads: Hetzner GET /servers/{id} and its
   * /servers/{id}/actions; DigitalOcean GET /droplets/{id} and its
   * /droplets/{id}/actions; Linode GET /linode/instances/{id}, its
   * /linode/instances/{id}/ips (the instance read carries no VPC address)
   * and the account's /account/events for it; Vultr GET /instances/{id}
   * only and Scaleway GET /instance/v1/zones/{zone}/servers/{id} only,
   * because neither API keeps a history per server (their `eventsNote` says
   * so).
   * tests/unit/deploy/node-join-census.test.ts holds every registered
   * provider to its own. A provider that cannot read a server's state at all
   * keeps this stub, which says so, and the failure is logged without it.
   *
   * @param {string|number} _serverId
   * @returns {Promise<ServerProviderView>}
   */
  async describeServerForDiagnosis(_serverId) {
    throw new Error(
      `${this.constructor.NAME || 'This provider'} has no read of a server's own status, ` +
        'so the failure log cannot record what the provider says about it',
    );
  }

  /**
   * What the provider itself says about one block volume, for the log of a db
   * wait the provider stopped by refusing to attach it
   * (VolumeAttachRefusedError, logAttachRefusalView in
   * src/lib/deploy/k8s/attach-refusal-view.js): its type, region, size,
   * status, what it is attached to and when it was made. Same contract as
   * describeServerForDiagnosis: GETs only, each one attempt under
   * DIAGNOSIS_READ_TIMEOUT_MS (_readForDiagnosis), never retried; a failed
   * read throws. Only a provider that declares a permanent refusal
   * (ATTACH_REFUSALS_PERMANENT) reaches it, so the others keep this stub:
   * null, meaning not read.
   * @param {string} _volumeId - the provider's volume id (the PV's CSI handle, as csi-volumes.js reads it)
   * @returns {Promise<VolumeProviderView|null>}
   */
  async describeVolumeForDiagnosis(_volumeId) {
    return null;
  }

  /**
   * Fetch a single server type's specs by exact name — the source of the
   * `specs` argument carbon-autoscaler's `buildTemplateNode`
   * (src/autoscaler/node-template.js) needs to synthesize a
   * NodeGroupTemplateNodeInfo response for a node group's `serverType`.
   * @param {string} _name - Exact server type name (e.g. "cx23")
   * @returns {Promise<{cores: number, memoryGb: number, architecture: string, disk: number}>}
   */
  async getServerType(_name) {
    throw new Error('getServerType() must be implemented by subclass');
  }

  /**
   * Create or get an SSH key
   * @param {string} name - SSH key name
   * @param {string} publicKey - Public key content
   * @returns {Promise<string|number>} SSH key ID
   */
  async createSSHKey(_name, _publicKey) {
    throw new Error('createSSHKey() must be implemented by subclass');
  }

  /**
   * List servers matching labels/tags, as the bare array: the `items` of
   * listServersDetailed, which each provider implements and which walks the
   * provider's pagination (B0-4), so ALL matching servers come back. It
   * soft-fails like listVolumes; LinodeProvider overrides it to reject an
   * unfiltered listing whose VPC membership could not be read.
   * @param {object} labels - Labels to filter by
   * @returns {Promise<object[]>}
   */
  async listServers(labels = {}) {
    return (await this.listServersDetailed(labels)).items;
  }

  /**
   * Find servers by exact name via the provider's server-side name filter
   * (B0-3). Soft-fail contract: resolves `[]` on a non-2xx response —
   * callers use this for best-effort discovery/recovery paths; only
   * network-level errors reject. Exact name match means at most one result
   * on providers with unique server names.
   *
   * `strict`: an answer the caller acts on as "no such server" (the seal
   * dropping an unfinished create from the state, lib/iac/state-pending.js).
   * It rejects instead (serverLookupError) whenever the provider didn't list
   * every page: a refused request, or a listing longer than the walk reads.
   * @param {string} name - Exact server name
   * @param {{ strict?: boolean }} [options]
   * @returns {Promise<object[]>}
   */
  async findServersByName(_name, _options = {}) {
    throw new Error('findServersByName() must be implemented by subclass');
  }

  /**
   * The server called `name` that a create may take as its own, or undefined
   * when no server has the name. Each createServer asks before it makes a
   * duplicate: DigitalOcean, Linode, Vultr and Scaleway before the POST,
   * Hetzner after its uniqueness_error. A server is reused only when it
   * carries every label the create sends. Names are `<project>-<env>...`, and
   * hyphens make two pairs one name (#651), so a server found by its name
   * alone can be another project's, another environment's, or one made by
   * hand; scale deletes the server its create returned when a later step
   * fails. The lookup is strict: a listing it could not read whole rejects.
   * @param {string} name
   * @param {Record<string, string>} [labels] - the labels the create sends
   * @returns {Promise<object|undefined>}
   * @throws when a server has the name but lacks one of `labels`
   */
  async findReusableServer(name, labels = {}) {
    const found = await this.findServersByName(name, { strict: true });
    const wanted = Object.entries(labels ?? {});
    const missing = (server) => {
      const have = this.serverLabels(server);
      return wanted.filter(([key, value]) => have[key] !== this.labelValue(key, value));
    };
    // An empty label set proves nothing, so it reuses nothing.
    const own = found.find((server) => wanted.length > 0 && missing(server).length === 0);
    if (own || found.length === 0) return own;
    const [other] = found;
    const lacks = missing(other).map(([key, value]) => `${key}=${value}`);
    throw new Error(
      `${this.constructor.NAME} already has a server named ${name} (id ${other.id}), and it is ` +
        `not this one's to reuse: it lacks the labels ${lacks.join(', ') || 'that prove whose it is'}. ` +
        "It may be another project's or environment's, or one made by hand, so vibecarbon " +
        'leaves it alone. If it is yours and unused, delete it in the console, then run the ' +
        'command again.',
    );
  }

  /**
   * What a strict findServersByName rejects with when it couldn't list every
   * server: an empty answer from it would read as "no such server".
   * @param {string} name - the server it looked for
   * @param {number} [status] - the HTTP status; absent when the listing ran
   *   past the pages the walk reads
   * @returns {Error}
   */
  serverLookupError(name, status) {
    const why =
      status === undefined
        ? 'the server list has more pages than vibecarbon reads'
        : `it answered HTTP ${status}`;
    return new Error(
      `${this.constructor.NAME} couldn't say whether the server ${name} exists: ${why}`,
    );
  }

  // ── Operator firewall access (C9) ────────────────────────────────────
  // The operator-CIDR allowlist refresh (src/lib/operator-ip.js) used to
  // hand-roll two raw Hetzner Cloud API calls plus a Hetzner-specific
  // rule-JSON encoding. Those moved onto the provider class here;
  // operator-ip.js keeps only the provider-neutral pieces (IP detection,
  // CIDR persistence/math, the empty-CIDR lockout refusal, and its own
  // `${projectName}-${env}-firewall` naming convention) and calls
  // applyOperatorCidrs() per environment.

  /**
   * Look up a firewall by its exact name.
   * @param {string} name - Firewall name
   * @returns {Promise<object|null>} The firewall, or null when no firewall
   *   has the name: callers use that as the "does this env's firewall exist
   *   yet?" check for a not-yet-deployed environment. A short rules listing
   *   must never read as the firewall's whole rule set, since
   *   applyOperatorCidrs and the replication write PUT back a list built
   *   from it: Scaleway throws on one, and Vultr marks it
   *   (`rulesComplete: false`) and its rule builders refuse it. A group
   *   listing that could not be read whole (an error status, a broken or
   *   guarded page walk) throws on every provider, so null always means a
   *   whole read found no such group. Every caller catches the throw
   *   (the autoscaler's _lookupFirewallId, both replication openers, and
   *   deleteFirewallByName, which reports it as its apiError) or passes it
   *   on (applyOperatorCidrs, to operator-ip.js).
   * @throws when the firewall listing could not be read whole
   */
  async findFirewallByName(_name) {
    throw new Error('findFirewallByName() must be implemented by subclass');
  }

  /**
   * Make a firewall's rule set the given one. Atomic where the provider has
   * a set-style write; Vultr, which has none, applies it as a create-first
   * minimal diff that keeps the rules it keeps, and deletes only rules
   * `basis` held, so a rule another writer made since the read stays.
   * @param {string|number} firewallId - Firewall ID
   * @param {object[]} rules - Full replacement rule list
   * @param {object} [basis] - the firewall as this provider's
   *   findFirewallByName read it, which `rules` was built from. Callers pass
   *   the object, never its rules, as for buildReplicationFirewallRules. Only
   *   Vultr reads it; the set-style writes replace the whole list.
   * @returns {Promise<void>}
   */
  async setFirewallRules(_firewallId, _rules, _basis) {
    throw new Error('setFirewallRules() must be implemented by subclass');
  }

  /**
   * Rewrite a named firewall's SSH/Kubernetes-API ingress rules to use the
   * given CIDR list as their `source_ips`, leaving every other rule
   * untouched. Composes findFirewallByName + the provider's own
   * `{direction, port, source_ips}` rule-JSON rewrite + setFirewallRules —
   * that rule-JSON schema is provider wire knowledge and must never leave
   * the class. The SSH/Kubernetes-API ports are the provider's own
   * constants; `ports` names those a firewall must carry even with no rule
   * on them yet, which only a provider with OPERATOR_RULES_AFTER_UP
   * reads (its programs write neither). Every other provider's program
   * writes its operator rules, and it ignores `ports`.
   * @param {{firewallName: string, cidrs: string[], ports?: string[]}} args
   * @returns {Promise<boolean>} true if a firewall by that name was found
   *   and updated; false if it doesn't exist yet — skipped silently, since
   *   that just means the environment hasn't been deployed.
   */
  async applyOperatorCidrs(_args) {
    throw new Error('applyOperatorCidrs() must be implemented by subclass');
  }

  /**
   * Compute the updated firewall rule set admitting a peer's replication
   * (WireGuard, udp/51821) endpoint, or null when no update is needed
   * (idempotent no-op: the current peer's rule is the only WireGuard rule).
   * Every implementation routes through replaceWireguardPeerRules (below), so
   * a rule naming an old peer is always dropped; the census
   * (wireguard-peer-rules-census.test.ts) walks the registry. Pure — no I/O,
   * no `this` reference; each provider encodes its own firewall-rule wire
   * shape (e.g. Hetzner's flat `{direction, protocol, port, source_ips}`
   * vs DigitalOcean's `{protocol, ports, sources:{addresses}}`), so this
   * moved onto the provider class rather than staying a free function in
   * deploy/replication.js — the compose-ha and k8s-ha WireGuard-port openers
   * call `provider.buildReplicationFirewallRules(...)` and never encode a
   * rule shape themselves.
   *
   * Takes the provider's own FIREWALL OBJECT (the same shape returned by
   * this provider's `findFirewallByName`), not a pre-extracted rules array —
   * openers must hold zero field knowledge about where a provider's inbound
   * rules live (Hetzner's flat `firewall.rules` vs DigitalOcean's
   * `firewall.inbound_rules`). Each implementation extracts its own rules
   * field as its first line. Returns the FULL replacement rules array in
   * that same provider-native shape, ready to hand to that provider's
   * `setFirewallRules`.
   * @param {object} firewall - The firewall object as returned by this
   *   provider's findFirewallByName.
   * @param {string} peerIp - The peer node's public IPv4.
   * @returns {object[]|null} Updated rules, or null if already correct.
   */
  buildReplicationFirewallRules(_firewall, _peerIp) {
    throw new Error('buildReplicationFirewallRules() must be implemented by subclass');
  }

  // ── Teardown primitives (C10a) ───────────────────────────────────────
  // The reads and deletes destroy's sweeps run. Every provider implements each
  // one (provider-contract.test.ts holds them to it), so the stubs below only
  // spell out the contract. The teardown semantics (delete-until-gone polling,
  // exact-name filters, null-vs-throw/false error shapes) are provider wire
  // knowledge and live in each provider, sharing a body where several match
  // (deleteVpcByName, deleteFirewallFound above). The policy stays in
  // destroy.js (cleanupLoadBalancers / cleanupAutoscalerWorkers /
  // cleanupOrphanedVolumes) and the compose-ha/k8s-ha teardown paths.

  /**
   * Delete a firewall by its exact name, detaching it from any attached
   * resources first if the provider requires that before deletion.
   * @param {string} name - Firewall name
   * @returns {Promise<{deleted: boolean, everExisted: boolean, apiError: (Error|null)}>}
   */
  async deleteFirewallByName(_name) {
    throw new Error('deleteFirewallByName() must be implemented by subclass');
  }

  /**
   * Delete an SSH key by its exact name.
   * @param {string} name - SSH key name
   * @returns {Promise<boolean>} true if a key was found and deleted (or
   *   was already gone); false if a whole listing holds no key by the name
   * @throws when the listing could not be read whole, or the provider
   *   refuses the delete (anything but a 2xx or a 404): neither reads as gone
   */
  async deleteSSHKeyByName(_name) {
    throw new Error('deleteSSHKeyByName() must be implemented by subclass');
  }

  /**
   * Whether a resource destroy's sweeps name is still on the account: the
   * read that may take back a line they recorded about it
   * (withdrawGoneSweepLines in src/destroy.js). A sweep's delete was refused
   * or failed, a later step of the same destroy (the stack's second `pulumi
   * destroy`) may have removed it since, and only this answer can say so.
   *
   * By the identity the sweep used: the backstop's firewall, SSH key or
   * network by its exact name (deleteFirewallByName, deleteSSHKeyByName,
   * deleteNetworkByName, `labels` being the stack's project and environment
   * for a provider that tags its networks), and a reserved or floating IP
   * by its address. Read only, never a delete.
   *
   * `false` only when the provider proves it is not there: a listing read
   * whole without it (listedInWhole), or a read by address that answers
   * not found. Anything else throws, so the line stays. Each provider
   * answers the kinds its sweeps record; this default answers none.
   * @param {'firewall'|'ssh-key'|'network'|'reserved-ip'} kind
   * @param {string} _name - the name, or the IP's address
   * @param {{project?: string, environment?: string}} [_labels]
   * @returns {Promise<boolean>} true while it is listed
   * @throws when it cannot be read whole, or this provider has no read for `kind`
   */
  async backstopResourceListed(kind, _name, _labels) {
    throw new Error(`there's no way to look up a ${kind} by name on ${this.constructor.NAME}`);
  }

  /**
   * List all private networks, as the bare array: the `items` of
   * listNetworksDetailed, which each provider implements. After a walk that
   * failed part way it answers the pages already read, like listVolumes.
   * Vultr and Scaleway override it, and listLoadBalancers, to answer [] once
   * any read came back with an HTTP error
   * (list-networks-load-balancers.test.ts records both).
   * @returns {Promise<object[]>}
   */
  async listNetworks() {
    return (await this.listNetworksDetailed()).items;
  }

  /**
   * listNetworks with the walk's completeness signal, for a caller that must
   * not read part of the list as the whole (deleteVpcByName, destroy's
   * autoscaler sweep).
   * @returns {Promise<{ items: object[], complete: boolean, status?: number }>}
   */
  async listNetworksDetailed() {
    throw new Error('listNetworksDetailed() must be implemented by subclass');
  }

  /**
   * List all volumes, as the bare array: the `items` of listVolumesDetailed,
   * which each provider implements. It soft-fails to `[]` (or the pages
   * already read) on a non-ok response, so a caller that turns an empty
   * listing into a verdict must use listVolumesDetailed instead.
   * @returns {Promise<object[]>}
   */
  async listVolumes() {
    return (await this.listVolumesDetailed()).items;
  }

  /**
   * List all servers WITH the pagination-honesty signal — same contract and
   * same reason as listVolumesDetailed. The destroy sweep's "is any foreign
   * server still running in this region?" gate cannot use `listServers()`: a
   * soft-failed `[]` there reads as "the project is quiet", which is precisely
   * the condition that unlocks deleting volumes on a name pattern.
   *
   * @param {object} [_labels]
   * @returns {Promise<{ items: object[], complete: boolean, status?: number }>}
   */
  async listServersDetailed(_labels = {}) {
    throw new Error('listServersDetailed() must be implemented by subclass');
  }

  /**
   * List all volumes WITH the pagination-honesty signal.
   *
   * `listVolumes()` soft-fails to `[]` on a non-ok response, which makes a
   * transient API failure indistinguishable from "this account holds no
   * volumes" — and the destroy sweep then prints `No orphaned volumes found`
   * over a real leak (2026-07-31: three `pvc-*` volumes survived a destroy
   * whose provider calls were 403ing). Callers that turn an empty listing into
   * a VERDICT must use this instead and treat `complete: false` as "no
   * information", never as "nothing there".
   *
   * @returns {Promise<{ items: object[], complete: boolean, status?: number }>}
   */
  async listVolumesDetailed() {
    throw new Error('listVolumesDetailed() must be implemented by subclass');
  }

  /**
   * Delete a volume by ID.
   * @param {number|string} volumeId - Volume ID
   * @returns {Promise<boolean>} true on success or if already gone
   */
  async deleteVolume(_volumeId) {
    throw new Error('deleteVolume() must be implemented by subclass');
  }

  /**
   * List all load balancers, as the bare array: the `items` of
   * listLoadBalancersDetailed (see listNetworks for what a failed read
   * leaves, and for the two providers that override it).
   * @returns {Promise<object[]>}
   */
  async listLoadBalancers() {
    return (await this.listLoadBalancersDetailed()).items;
  }

  /**
   * listLoadBalancers with the pagination-honesty signal: `complete: false`
   * is "no information", never "no load balancers" (listVolumesDetailed says
   * why). Implemented by every provider.
   * @returns {Promise<{ items: object[], complete: boolean, status?: number }>}
   */
  async listLoadBalancersDetailed() {
    throw new Error('listLoadBalancersDetailed() must be implemented by subclass');
  }

  /**
   * Delete a load balancer by ID.
   * @param {number|string} lbId - Load balancer ID
   * @returns {Promise<boolean>} true on success or if already gone
   */
  async deleteLoadBalancer(_lbId) {
    throw new Error('deleteLoadBalancer() must be implemented by subclass');
  }

  // ── Destroy-sweep field accessors (Task 7, +serverRegion Task 7 fix round 1) ──
  // destroy.js's three cleanup* policy functions (cleanupLoadBalancers /
  // cleanupAutoscalerWorkers / cleanupOrphanedVolumes) — plus destroyK8sTier's
  // own pre-Pulumi volume pre-scan and post-Pulumi orphaned-server sweep — need
  // to read "is this server in cluster network X", "what are this server's
  // labels", "what volumes/region does this server/volume reference" without
  // knowing whether the underlying list call returned Hetzner server/volume
  // objects or DigitalOcean droplet/volume objects. These eight accessors are
  // that seam: each subclass reads its own wire shape and returns a
  // provider-neutral value (an array of ids, a flat string-keyed label map, a
  // region string, or an ISO timestamp), so every policy function stays
  // byte-for-byte the same regardless of provider.

  /**
   * Network/VPC ids this server is attached to.
   * @param {object} _server - A server/droplet object as returned by listServers.
   * @returns {(string|number)[]}
   */
  serverNetworkIds(_server) {
    throw new Error('serverNetworkIds() must be implemented by subclass');
  }

  /**
   * This server's labels/tags, decoded to a flat string-keyed map — the
   * provider-neutral shape every destroy-sweep label predicate
   * (`labels['cluster-autoscaler/node']`, `labels.role`, `labels['managed-by']`,
   * ...) reads.
   * @param {object} _server - A server/droplet object as returned by listServers.
   * @returns {Object<string,string>}
   */
  serverLabels(_server) {
    throw new Error('serverLabels() must be implemented by subclass');
  }

  /**
   * Volume ids attached to this server.
   * @param {object} _server - A server/droplet object as returned by listServers.
   * @returns {(string|number)[]}
   */
  serverVolumeIds(_server) {
    throw new Error('serverVolumeIds() must be implemented by subclass');
  }

  /**
   * This server's region/location identifier (same slug/name convention as
   * volumeRegion), or null when the provider doesn't report one. Task 7 fix
   * round 1: without this, destroyK8sTier's pre-scan populated
   * `clusterLocations` from a Hetzner-only field read
   * (then `server.datacenter?.location?.name`), which is always absent on a DO
   * droplet — silently disabling cleanupOrphanedVolumes's
   * isPvcInClusterLocation fallback (the only thing that catches a CSI volume
   * DETACHED before destroy runs) for DO, leaking it.
   * @param {object} _server - A server/droplet object as returned by listServers.
   * @returns {string|null}
   */
  serverRegion(_server) {
    throw new Error('serverRegion() must be implemented by subclass');
  }

  /**
   * This server's name, as the sweeps print and report it, or null when it
   * has none. Most providers call it `name`; Vultr and Linode call it
   * `label` and override this. Read from `name` alone, a Vultr orphan sweep
   * printed "Deleting orphaned server: undefined" (e2e run 46477456182).
   * @param {object} server - A server/droplet object as returned by listServers.
   * @returns {string|null}
   */
  serverName(server) {
    return server?.name ?? null;
  }

  /**
   * Server ids this volume is currently attached to (empty when unattached).
   * @param {object} _volume - A volume object as returned by listVolumes.
   * @returns {(string|number)[]}
   */
  volumeAttachedServerIds(_volume) {
    throw new Error('volumeAttachedServerIds() must be implemented by subclass');
  }

  /**
   * This volume's region/location identifier (the same slug/name the
   * provider's own REGIONS map and server datacenter/location use), or null
   * when the provider doesn't report one for this volume.
   * @param {object} _volume - A volume object as returned by listVolumes.
   * @returns {string|null}
   */
  volumeRegion(_volume) {
    throw new Error('volumeRegion() must be implemented by subclass');
  }

  /**
   * This volume's labels/tags, decoded to a flat string-keyed map — same
   * contract as serverLabels.
   * @param {object} _volume - A volume object as returned by listVolumes.
   * @returns {Object<string,string>}
   */
  volumeLabels(_volume) {
    throw new Error('volumeLabels() must be implemented by subclass');
  }

  /**
   * When this volume was created, as an ISO-8601 string, or null when the
   * provider doesn't report it. Reporting-only: the destroy sweep prints it
   * alongside every volume it deletes or defers so an operator reading the
   * teardown report can judge whether a heuristic match is plausibly this
   * environment's. Deliberately NOT used as a delete predicate — the obvious
   * "only reap volumes newer than the environment" rule is wrong here, because
   * `envConfig.deployedAt` is the LAST deploy's timestamp and the volumes that
   * matter (the db's PVC) are created by the FIRST one.
   * @param {object} _volume - A volume object as returned by listVolumes.
   * @returns {string|null}
   */
  volumeCreatedAt(_volume) {
    throw new Error('volumeCreatedAt() must be implemented by subclass');
  }

  /**
   * A volume's display name. Most clouds call it `name`; Linode overrides
   * this because it calls it `label`.
   * @param {object} volume - A volume object as returned by listVolumes.
   * @returns {string|null}
   */
  volumeName(volume) {
    return volume.name ?? null;
  }

  /**
   * The decoded label value a raw `value` is stored as under `key`: what
   * serverLabels or volumeLabels returns for a resource labelled with it.
   * Identity on providers that store labels verbatim. Linode overrides this
   * because it squeezes a tag past 50 characters. Every ownership check that
   * compares a decoded label to a raw name compares it to this instead.
   * @param {string} _key
   * @param {string} value
   * @returns {string}
   */
  labelValue(_key, value) {
    return value;
  }

  // ============================================================================
  // ABSTRACT STATIC METHODS - CATALOG
  // Must be implemented by subclasses, except where a method below has a
  // base answer that reads the calling subclass's data. Polymorphic call
  // sites resolve these through the registered provider class (see
  // lib/providers/index.js), so a new provider only needs to override the
  // statics below — no call-site changes required.
  //
  // Cache convention: a provider that caches fetched catalog data (e.g.
  // per-region server-type availability) on a class field should name that
  // field `_locationTypes` (see HetznerProvider) so the convention stays
  // consistent across providers. There is no cross-provider cache-reset
  // hook yet — add one only when a concrete consumer needs it.
  // ============================================================================

  /**
   * Fetch server types (and any per-region availability) from the
   * provider's API, populating SERVER_TYPES with live data.
   * @param {string} apiToken - Provider API token
   * @returns {Promise<boolean>} true if live data was loaded, false on failure
   */
  static async fetchServerTypes(_apiToken) {
    throw new Error('fetchServerTypes() must be implemented by subclass');
  }

  /**
   * The x86 server types this provider uses per role, declared order = the
   * offline order (most reliably stocked first). Live, src/lib/sizing.js
   * picks the cheapest orderable one that meets the role's RAM floor. A
   * provider declares every role its SUPPORTED_TIERS place: `compose`, and
   * `master` / `db` / `worker` once it supports k8s.
   * @type {{compose?: string[], master?: string[], db?: string[], worker?: string[]}}
   */
  static ROLE_CANDIDATES = {};

  /**
   * The x86 CPU classes this provider sells (a line of servers on one kind of
   * hardware, such as DigitalOcean's regular, premium Intel and premium AMD
   * droplets), best first. An HA deploy places both sides on the best class
   * both locations sell (src/lib/sizing.js haRoleSets), because a standby on
   * a slower class than its primary was measured at about twice the install
   * time on the deploy's critical path (DigitalOcean k8s-ha, 2026-11). Empty
   * for a provider with one class: the rule then has nothing to choose.
   * Every ROLE_CANDIDATES entry must belong to one of them.
   * @type {string[]}
   */
  static CPU_CLASSES = [];

  /**
   * What ranks CPU_CLASSES: 'speed' when the order is a measured or decided
   * speed ranking (a standby on a lower class may run a failover slower, and
   * the CLI says so), 'price' when it is only the price order (the CLI then
   * says only that the classes differ).
   * @type {'speed'|'price'}
   */
  static CPU_CLASS_ORDER = 'price';

  /**
   * How the CLI names each class in its messages, by CPU_CLASSES id. A class
   * with no label prints as its id.
   * @type {Record<string, string>}
   */
  static CPU_CLASS_LABELS = {};

  /**
   * The CPU class of `type` (one of CPU_CLASSES), or null when it has none
   * the provider declares (an ARM type, or a provider with one class).
   * @param {string} _type
   * @returns {string|null}
   */
  static cpuClassOf(_type) {
    return null;
  }

  /**
   * The prices no API of this provider states, read from its docs: price
   * records (src/lib/sizing.js recordMonthly) with source `docs`, and the
   * billing facts with source `included` (amount 0: IPv4 the server price
   * includes). Every other price comes from fetchPrices. The last of the
   * three places src/lib/sizing.js priceOf looks.
   * @type {object[]}
   */
  static DOC_PRICES = [];

  /**
   * Every price this provider's APIs state, as price records
   * (src/lib/sizing.js recordMonthly): the catalog's server prices
   * (serverPriceRecords, over the ROLE_CANDIDATES types) and the extras its
   * APIs price (IPv4, volume, ingress IP, object storage). An item whose read
   * fails or answers no price has no record: never a fallback. Never
   * rejects. src/lib/price-cache.js loadPrices calls it, sets the result as
   * `_livePrices` and caches it per user.
   * @param {string} [_apiToken]
   * @returns {Promise<object[]>}
   */
  static async fetchPrices(_apiToken) {
    throw new Error('fetchPrices() must be implemented by subclass');
  }

  /**
   * This run's price records (fetchPrices), and the per-user cache of the
   * last live read with when it was read (src/lib/price-cache.js). null
   * until loaded.
   * @type {object[]|null}
   */
  static _livePrices = null;
  /** @type {object[]|null} */
  static _cachedPrices = null;
  /** @type {string|null} */
  static _cachedPricesAt = null;

  /**
   * The currency symbol this provider's prices (`priceFor`, price records)
   * are in, for the prices the CLI prints (src/lib/sizing.js formatMonthly).
   * Each provider states it; null here, so a provider that forgets fails the
   * provider contract instead of printing a wrong symbol. A provider whose
   * billing currency is per account reads it live into `_currency`, which
   * wins.
   * @type {string|null}
   */
  static CURRENCY = null;

  /**
   * The billing currency's symbol, where the provider's API states it per
   * account (Hetzner `/v1/pricing`). null before a live read, or when it
   * failed; `CURRENCY` stands then (src/lib/sizing.js formatMonthly,
   * accountCurrency).
   * @type {string|null}
   */
  static _currency = null;

  /**
   * Monthly server prices captured by fetchServerTypes from the payload it
   * already reads: `{ [type]: { [location]: number|null } }`, or
   * `{ [type]: number|null }` where the provider's prices are the same in
   * every location. null before a live fetch.
   * @type {Record<string, number|null|Record<string, number|null>>|null}
   */
  static _prices = null;

  /**
   * The live catalog's per-region availability, filled by fetchServerTypes:
   * `{ [region]: Set<type> }`. null before a live fetch, when the offline
   * catalog (FALLBACK_SERVER_TYPES) answers instead.
   * @type {Record<string, Set<string>>|null}
   */
  static _locationTypes = null;

  /**
   * Monthly price of `type` in `location` from the live capture (`_prices`),
   * through catalogPrice (src/lib/sizing.js): a captured 0 is no price, the
   * same backstop for every provider whatever its parse let through.
   * @param {string} type
   * @param {string} location
   * @returns {number|null} null before a live fetch, or for an unpriced type
   */
  static priceFor(type, location) {
    // Polymorphic on purpose: reads the CALLING subclass's `_prices` (see
    // assertAmd64ServerType below for why `this` must stay).
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic
    const price = this._prices?.[type];
    if (price !== null && typeof price === 'object') return catalogPrice(price[location]);
    return catalogPrice(price);
  }

  /**
   * Returns server types available in the given region.
   *
   * Each entry SHOULD carry an `architecture` field — 'x86' (or the equivalent
   * 'amd64') for everything vibecarbon supports. The shared prompt builders in
   * lib/server-types.js drop any entry whose architecture is neither, which is
   * how "the CLI never offers a non-amd64 server type" is enforced without
   * SKU-naming knowledge leaking out of the provider. An entry with no
   * `architecture` is treated as x86, so a provider whose catalog is all-x86
   * may omit it.
   *
   * The base answer suits a provider that sells no ARM (DigitalOcean, Linode,
   * Vultr, Scaleway): the region's types from the live catalog
   * (`_locationTypes`, `SERVER_TYPES`) smallest first, else the whole offline
   * catalog (FALLBACK_SERVER_TYPES), every entry `architecture: 'x86'`. A
   * provider with an ARM line or a per-region offline rule overrides it
   * (HetznerProvider).
   *
   * @param {string} region - Region ID
   * @returns {Array<{name: string, vcpu: number, ram: number, disk: number, architecture?: string}>}
   */
  static getServerTypesForRegion(region) {
    // Polymorphic on purpose: lists the CALLING subclass's catalog (see
    // assertAmd64ServerType below for why `this` must stay).
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic
    return x86TypesForRegion(this, region);
  }

  /**
   * Default server type per role in `region`: each the cheapest orderable
   * `ROLE_CANDIDATES` entry that meets the role's RAM floor
   * (src/lib/sizing.js regionRoleDefaults). A role with nothing orderable is
   * null. Compose-only providers return `composeType` for all four.
   *
   * The same for every provider: what differs is the data it reads
   * (`ROLE_CANDIDATES`, the catalog, prices), which each provider declares.
   * @param {string} region - Region ID
   * @param {Record<string, number>} [minRamGb] - a higher floor for some
   *   roles (src/lib/sizing.js composeFloor)
   * @returns {{composeType: string|null, masterType: string|null, dbType: string|null, workerType: string|null}}
   */
  static getRegionDefaults(region, minRamGb = {}) {
    // Polymorphic on purpose: picks from the CALLING subclass's candidates
    // and catalog (see assertAmd64ServerType below for why `this` must stay).
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic
    return regionRoleDefaults(this, region, minRamGb);
  }

  /**
   * Regions the k8s tiers refuse (k8sRegionProblem), and the region lists
   * omit; compose tiers use them freely.
   * @type {string[]}
   */
  static K8S_UNSUPPORTED_REGIONS = [];

  /**
   * The end of k8sRegionProblem's refusal: what the K8S_UNSUPPORTED_REGIONS
   * lack, and where to go instead.
   * @type {string}
   */
  static K8S_UNSUPPORTED_REASON = '';

  /**
   * Why `region` cannot host a Kubernetes tier (k8s, k8s-ha), or null when it
   * can. Compose tiers never ask. The one rule every deploy entry point reads
   * (providers/index.js assertRegionSupportedForTier, the region lists, the
   * standby default), so a provider with k8s-less regions declares them once,
   * in K8S_UNSUPPORTED_REGIONS and K8S_UNSUPPORTED_REASON.
   * @param {string} region - Region ID
   * @returns {string|null} The refusal message, or null
   */
  static k8sRegionProblem(region) {
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic, the subclass's regions
    return k8sRegionRefusal(this, region);
  }

  /**
   * Default HA standby region for a given primary region: the cheapest
   * same-continent partner where every role in `roles` is orderable (see
   * src/lib/sizing.js cheapestStandbyRegion), else the static pair. Ties and
   * offline keep conventionalStandbyRegion's pair, which each provider
   * declares. The pre-selected value in the interactive standby prompt and
   * the headless default.
   * @param {string} primaryRegion
   * @param {string[]} [roles] - ['compose'], or ['master', 'db', 'worker'] for k8s-ha
   *   (the worker weighed in the class match only, never placed or priced)
   * @param {Record<string, string|undefined>} [primaryTypes] - the primary's
   *   type by role, which the standby must fit without shrinking
   * @param {Record<string, number>} [minRamGb] - a higher floor for some
   *   roles (src/lib/sizing.js composeFloor)
   * @returns {string}
   */
  static getDefaultStandbyRegion(
    primaryRegion,
    roles = ['compose'],
    primaryTypes = {},
    minRamGb = {},
  ) {
    // Polymorphic on purpose: ranks the CALLING subclass's regions and falls
    // back to its own static pair (see assertAmd64ServerType below for why
    // `this` must stay).
    return cheapestStandbyRegion(
      // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic
      this,
      primaryRegion,
      roles,
      // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic
      this.conventionalStandbyRegion(primaryRegion),
      primaryTypes,
      minRamGb,
    );
  }

  /**
   * The provider's static HA standby pair for a primary region: a different
   * region on the same continent, chosen without prices. getDefaultStandbyRegion
   * keeps it offline, on a price tie, and when no partner can place the
   * standby. It is the provider's STANDBY_PAIRS entry, else the first other
   * region on the same continent in REGION_CONTINENT order, else its
   * STANDBY_LAST_RESORT.
   * @param {string} primaryRegion
   * @returns {string}
   */
  static conventionalStandbyRegion(primaryRegion) {
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic
    const { REGION_CONTINENT, STANDBY_PAIRS, STANDBY_LAST_RESORT } = this;
    return (
      standbyPairOrNeighbour(REGION_CONTINENT, primaryRegion, STANDBY_PAIRS) ?? STANDBY_LAST_RESORT
    );
  }

  /**
   * Returns the equivalent server type available in a target region: the
   * type itself when stocked there, else the role's cheapest orderable pick
   * of at least its RAM (src/lib/sizing.js standbyStandIn).
   *
   * Offline (no live catalog) the type is assumed stocked everywhere, which
   * suits a provider with one uniform line and no architecture split. A
   * provider that must first map ARM to amd64 overrides it (HetznerProvider).
   * @param {string} serverType - Original server type
   * @param {string} targetRegion - Region to resolve for
   * @param {string} [role] - compose, master, db or worker
   * @returns {string|null} null when nothing fits, for the caller to refuse
   */
  static resolveServerTypeForRegion(serverType, targetRegion, role) {
    // Polymorphic on purpose: reads the CALLING subclass's live catalog and
    // re-picks from its candidates (see assertAmd64ServerType below for why
    // `this` must stay).
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic
    return typeStockedIn(this, serverType, targetRegion, role);
  }

  /**
   * Is `serverType` a non-amd64 (ARM / aarch64) SKU for this provider?
   *
   * vibecarbon standardizes on x86-64 — see src/lib/deploy/platform.js for the
   * decision and the provider data behind it. The *knowledge of which SKUs are
   * ARM* is provider-specific (Hetzner's `cax*` line), so it lives here as an
   * overridable predicate rather than as a literal in shared code.
   *
   * Default `false`: a provider that sells no ARM at all inherits it unchanged.
   * DigitalOcean is exactly that case — zero ARM instance types across all 31
   * size slugs (families s/c/g/gd/m/gpu), so DigitalOceanProvider deliberately
   * does not override this.
   *
   * @param {string} _serverType - Provider server type / size slug
   * @returns {boolean}
   */
  static isArmServerType(_serverType) {
    return false;
  }

  /**
   * The amd64 SKU an operator should use in place of an ARM `serverType`.
   *
   * Quoted in `assertAmd64ServerType`'s rejection message and used by the
   * standby-region resolver's ARM→x86 rescue, so the suggestion an operator
   * reads and the substitution the resolver performs can never drift apart.
   *
   * Providers with an ARM line MUST override this with a **size-preserving**
   * map. A same-numeric-suffix guess is not good enough: Hetzner's `cax<N>`
   * carries roughly twice the RAM of `cpx<N>` (cax11 is 4 GB, cpx11 is 2 GB),
   * so the obvious mapping silently downsizes a
   * node, potentially below the supported minimum.
   *
   * Default returns `DEFAULT_TYPE`: a provider that sells no ARM at all never
   * reaches this, and a generic "use the default" beats guessing.
   *
   * @param {string} _serverType - An ARM SKU for this provider.
   * @returns {string} An amd64 SKU of at least equivalent size.
   */
  static armToAmd64Equivalent(_serverType) {
    // biome-ignore lint/complexity/noThisInStatic: polymorphic — see assertAmd64ServerType
    return this.DEFAULT_TYPE;
  }

  /**
   * Throw unless `serverType` is an amd64 SKU. The guard for every point where
   * a server type that did NOT come from a filtered option list enters the
   * system — `scale -type`, `failover -server-type`, the deploy prompt's
   * `.vibecarbon.json`-seeded types, and the pilot-light failover's persisted
   * `ha.standbyWorkerSpec.serverType` — so an ARM type fails loudly with a
   * reason instead of being taken verbatim and provisioning hardware the amd64
   * app image cannot run on.
   *
   * Throws rather than logging so it is callable from pure/library code; the
   * interactive commands catch it and render `err.message` through clack.
   *
   * This hard rejection is the rule, including on the DR path: a failover that
   * provisioned ARM workers would quiesce the primary and promote the standby
   * before discovering the app image cannot exec there — trading a recoverable
   * abort for an unrecoverable one. `HetznerProvider.resolveServerTypeForRegion`
   * still performs an ARM→x86 *rescue*, but only on the deploy-time standby
   * fan-out, whose inputs have already passed this guard in the deploy prompt;
   * it is a belt-and-braces substitution, not the way an ARM type is handled.
   *
   * @param {string|null|undefined} serverType - The type to validate. Falsy
   *   values pass (callers use `null` to mean "not specified").
   * @param {string} [source] - Where the value came from, quoted in the error
   *   (e.g. `-type`, `.vibecarbon.json masterServerType`).
   * @returns {string|null|undefined} `serverType`, unchanged, when valid.
   */
  static assertAmd64ServerType(serverType, source = 'server type') {
    // Deliberately polymorphic — MUST read the CALLING subclass's ARM
    // predicate, NAME and equivalence map, so
    // `HetznerProvider.assertAmd64ServerType('cax21')` rejects with Hetzner's
    // wording and Hetzner's suggested alternative, while a provider with no ARM
    // line inherits the base no-op. Rewriting `this` to `BaseProvider` (which
    // is what biome's noThisInStatic autofix does) silently turns this guard
    // into a permanent no-op — same pattern, same reason, as
    // s3-base.js's getEndpointForRegion().
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic — see comment above
    if (!serverType || !this.isArmServerType(serverType)) return serverType;
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic — see comment above
    const { NAME } = this;
    // biome-ignore lint/complexity/noThisInStatic: deliberately polymorphic — see comment above
    const suggestion = this.armToAmd64Equivalent(serverType);
    throw new Error(
      `${source}: '${serverType}' is an ARM (aarch64) ${NAME} server type. ` +
        `vibecarbon is x86-64 (amd64) only; the app image and every dependency ` +
        `it runs alongside (Postgres, Traefik, cert-manager, the ` +
        `cloud-controller/CSI drivers, cluster-autoscaler) are published for ` +
        `linux/amd64. Choose an x86 server type instead (e.g. ${suggestion}).`,
    );
  }

  /**
   * Get public IPv4 address of a server.
   * @param {object} server - Server object
   * @returns {string|null}
   */
  static getPublicIP(_server) {
    throw new Error('getPublicIP() must be implemented by subclass');
  }

  // ============================================================================
  // ABSTRACT STATIC METHODS - OBJECT STORAGE (S3-compatible)
  // A provider's S3-compatible client lives in its own module and must be
  // reached lazily via getObjectStorageProviderClass() (see
  // lib/providers/index.js getObjectStorageProvider()/resolveS3RegionFor())
  // so the S3 SDK stays out of the compute provider's module graph until
  // object storage is actually used. Region resolution stays on the S3
  // class itself (e.g. HetznerS3Provider.resolveS3Region) — there is
  // deliberately no region-map/S3_REGIONS data mirrored on the compute
  // provider class.
  // ============================================================================

  /**
   * Environment variable vibecarbon reads for an override of the
   * object-storage region (distinct from the compute provider's region).
   * @type {string}
   */
  static S3_REGION_ENV = '';

  /**
   * Lazily resolve this provider's S3-compatible object-storage client
   * class. Implementations MUST dynamic-import their storage module (never
   * a top-level import) so the S3 SDK isn't loaded until object storage is
   * actually needed.
   * @returns {Promise<Function>} constructor(accessKeyId, secretAccessKey, region)
   */
  static async getObjectStorageProviderClass() {
    throw new Error('getObjectStorageProviderClass() must be implemented by subclass');
  }

  // ============================================================================
  // ABSTRACT STATIC METHODS - IAC PROGRAM DISPATCH (CD2)
  // Pulumi Automation-API programs — the resource-declaring closures that
  // `upStack`/`getStackOutputs`/`destroyStack` (lib/iac/index.js) run — live
  // in provider-specific modules under lib/iac/programs/ (e.g.
  // hetzner-compose.js, hetzner-k8s.js for HetznerProvider). Those modules
  // import `@pulumi/*` packages at THEIR OWN top level, which is fine — they
  // only load when a statics below actually resolves them. Implementations
  // of the statics below MUST dynamic-import their program module INSIDE the
  // method body (never a top-level import in the provider class file) so
  // `@pulumi/*` never enters THIS class's static-load graph: status.js and
  // deploy.js import the provider class at CLI startup on every command, and
  // a top-level `@pulumi/*` import here would regress startup latency for
  // every command, not just deploy/scale.
  //
  // Frozen output contract (Pulumi stack outputs persisted by the
  // state-tracker; deploy/scale resume reads these keys back from disk, so
  // renaming/dropping one breaks resume for any in-flight deploy — see
  // HetznerProvider.getComposeProgram/getK8sProgram for the verified-against-
  // reality field list and the one documented default-on-absence case):
  //   compose: { serverIp, serverId, firewallId, sshKeyId }
  //   k8s:     { masterIp, masterPrivateIp, dbIp, dbPrivateIp,
  //              workerIps, floatingIp, networkId, sshKeyId, k3sToken,
  //              clusterName }
  //   k8s without a floating IP (K8S_FLOATING_IP false, DigitalOcean and Vultr):
  //     the same keys minus floatingIp; the domain points at masterIp.
  //   k8s (DO-only additive, M3 Task 9c): vpcCidr — the Vpc's actual
  //     ipRange, threaded to `applyK3sManifests` so DO deploys can extend
  //     the S3-purposed NetworkPolicy egress rules (see DEFAULT_VPC_CIDR /
  //     getS3EgressExtraCidrs above). Hetzner's program does not return
  //     this key at all — its S3 endpoints never need the allowance.
  // ============================================================================

  /**
   * Lazily build the Pulumi Automation-API program (a `() => Promise<outputs>`
   * closure, ready to hand to `upStack`/`getStackOutputs`) for a single
   * Docker-Compose VPS. MUST dynamic-import the provider's program module
   * inside the method body — see the IAC PROGRAM DISPATCH block above.
   * @param {object} config - Provider-specific compose stack config
   * @returns {Promise<() => Promise<{serverIp: string, serverId: string, firewallId: string, sshKeyId: string}>>}
   */
  static async getComposeProgram(_config) {
    throw new Error('getComposeProgram() must be implemented by subclass');
  }

  /**
   * Lazily build the Pulumi Automation-API program (a `() => Promise<outputs>`
   * closure, ready to hand to `upStack`/`getStackOutputs`) for a k3s cluster.
   * MUST dynamic-import the provider's program module inside the method
   * body — see the IAC PROGRAM DISPATCH block above.
   * @param {object} config - Provider-specific k8s stack config
   * @returns {Promise<() => Promise<{masterIp: string, masterPrivateIp: string, dbIp: string, dbPrivateIp: string, workerIps: string[], floatingIp?: string, networkId: string|number, sshKeyId: string, k3sToken: string, clusterName: string, vpcCidr?: string}>>}
   *   `floatingIp` exactly when K8S_FLOATING_IP is true.
   */
  static async getK8sProgram(_config) {
    throw new Error('getK8sProgram() must be implemented by subclass');
  }

  // ============================================================================
  // ABSTRACT STATIC METHODS - GUIDED SETUP DELEGATION (C7d)
  // Interactive first-run credential prompts (visual guide + validation +
  // "save keys?" flow) live in a provider-specific guided-setup module
  // (e.g. hetzner-guided-setup.js) that predates the provider-class seam.
  // These statics are thin delegations to that module — implementations
  // MUST dynamic-import it (never a top-level import) so its module-level
  // session state (each module's `saveIfWanted` answer) stays a single cached
  // instance shared by every call site that resolves through the static,
  // and forward args verbatim rather than re-declaring the module
  // function's own option defaults here. Consumers: src/lib/deploy/prompts.js,
  // src/scale.js, src/destroy.js, src/backup.js.
  // ============================================================================

  /**
   * Interactively resolve this provider's API token (env var → credentials
   * file → interactive prompt), offering to save it for future deploys.
   * @param {string} [projectName] - Project name for display in the setup guide
   * @param {{ save?: boolean }} [options]
   * @returns {Promise<string|null>}
   */
  static async promptApiToken(_projectName, _options) {
    throw new Error('promptApiToken() must be implemented by subclass');
  }

  /**
   * Interactively resolve this provider's object-storage (S3-compatible)
   * credentials (env vars → credentials file → interactive prompt).
   * @param {string} [projectName] - Project name for display in the setup guide
   * @param {{ save?: boolean, force?: boolean }} [options]
   * @returns {Promise<{accessKey: string, secretKey: string}|null>}
   */
  static async promptObjectStorageCredentials(_projectName, _options) {
    throw new Error('promptObjectStorageCredentials() must be implemented by subclass');
  }

  /**
   * Satisfy this cloud's "dedicated project" container for the deployed
   * resources, where the cloud models one that needs post-hoc assignment.
   *
   * Default: no-op returning null — the CORRECT implementation wherever the
   * project concept is already satisfied by the credential (Hetzner: API
   * tokens are project-scoped, the token IS the project selector) or by a
   * request parameter (Scaleway: SCALEWAY_DEFAULT_PROJECT_ID scopes every
   * call), and for clouds with no project concept at all (Linode, Vultr).
   *
   * DigitalOcean overrides this: its tokens are account-scoped and
   * API-created resources land in the account's DEFAULT project unless
   * explicitly assigned, so it find-or-creates a project named after the
   * vibecarbon project and files this environment's resources into it.
   *
   * Call sites (deploy orchestrator, scale) treat this as best-effort:
   * organizational filing must never fail a deploy that already succeeded,
   * so they wrap it in try/warn — implementations should throw loudly on
   * failure rather than soft-fail.
   * @param {object} _opts
   * @param {string} _opts.projectName - vibecarbon project name
   * @param {string} _opts.environment - environment seed (prod, staging, …)
   * @returns {Promise<{projectId: string, created: boolean, assigned: number}|null>}
   */
  async ensureProjectAssignment(_opts) {
    return null;
  }

  // ============================================================================
  // HELPER METHODS - Can be overridden if needed
  // ============================================================================

  /**
   * The headers that authenticate a request to this provider's API: a
   * bearer token on four providers; ScalewayProvider overrides it with its
   * X-Auth-Token.
   * @returns {Record<string, string>}
   */
  authHeaders() {
    return { Authorization: `Bearer ${this.apiToken}` };
  }

  /**
   * Make an authenticated API request, with a JSON Content-Type
   * @param {string} endpoint - API endpoint (relative to API_BASE)
   * @param {object} [options={}] - Fetch options
   * @returns {Promise<Response>}
   */
  async apiRequest(endpoint, options = {}) {
    const url = `${this.constructor.API_BASE}${endpoint}`;
    const headers = {
      ...this.authHeaders(),
      'Content-Type': 'application/json',
      ...options.headers,
    };

    // Delegate to the shared fetch-retry helper so "fetch failed" /
    // ECONNRESET / EAI_AGAIN from Hetzner gets 5 tries with exponential
    // backoff instead of the previous 3. Transient 5xx / 429 also retry.
    const { fetchWithRetry } = await import('../fetch-retry.js');
    return await fetchWithRetry(url, { ...options, headers });
  }

  /**
   * An authenticated request with no JSON Content-Type: what the providers
   * send for a body-less GET or DELETE outside apiRequest, which would add
   * one. The providers keep those bare on purpose (see the transport notes
   * in DigitalOceanProvider, LinodeProvider and VultrProvider); this spells
   * the URL and the auth once. Retries through fetchWithRetry, as apiRequest
   * does.
   * @param {string} endpoint - API endpoint (relative to API_BASE)
   * @param {object} [init={}] - Fetch options; its headers go after the auth
   * @returns {Promise<Response>}
   */
  async bareRequest(endpoint, init = {}) {
    const { fetchWithRetry } = await import('../fetch-retry.js');
    return await fetchWithRetry(`${this.constructor.API_BASE}${endpoint}`, {
      ...init,
      headers: { ...this.authHeaders(), ...init.headers },
    });
  }

  /**
   * DELETE a resource, bare; true when it is gone, deleted now or already
   * absent (404).
   * @param {string} endpoint - API endpoint (relative to API_BASE)
   * @returns {Promise<boolean>}
   */
  async deleteGone(endpoint) {
    const response = await this.bareRequest(endpoint, { method: 'DELETE' });
    return response.ok || response.status === 404;
  }

  /**
   * DELETE a resource, bare, where only a 2xx or a 404 means gone: any other
   * answer throws (deleteFailure), so a refusal never reads as "not found".
   * @param {string} endpoint - API endpoint (relative to API_BASE)
   * @param {string} what - what is deleted, as the error names it
   * @returns {Promise<true>}
   * @throws when the provider refuses the delete or could not complete it
   */
  async deleteGoneOrThrow(endpoint, what) {
    const response = await this.bareRequest(endpoint, { method: 'DELETE' });
    if (response.ok || response.status === 404) return true;
    throw new Error(`${what}: ${deleteFailure(this.constructor.NAME, response.status)}`);
  }

  /**
   * One read of a server's provider view (describeServerForDiagnosis): a
   * single raw GET under DIAGNOSIS_READ_TIMEOUT_MS, never retried, its JSON
   * body on a 2xx. Any other status throws with the status on it.
   * @param {string} endpoint - path under API_BASE
   * @param {{headers?: Record<string, string>}} [init]
   * @returns {Promise<any>}
   */
  async _readForDiagnosis(endpoint, { headers } = {}) {
    const response = await fetch(`${this.constructor.API_BASE}${endpoint}`, {
      headers: { ...this.authHeaders(), ...headers },
      signal: AbortSignal.timeout(DIAGNOSIS_READ_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw Object.assign(
        new Error(
          `${this.constructor.NAME} answered HTTP ${response.status} for ${endpoint.split('?')[0]}`,
        ),
        { status: response.status },
      );
    }
    return response.json();
  }

  /**
   * The body of getServerSummary on a provider with one server resource
   * (Hetzner, DigitalOcean, Linode, Vultr): a single raw fetch with a hard
   * 5 s abort, never retried (see getServerSummary), and null for any
   * failure, a refusal, a network error or a body without the server.
   * @param {string} endpoint - the server's path under API_BASE
   * @param {(body: any) => {status: string, serverType: string|null}} pick -
   *   the summary from the response body
   * @returns {Promise<{status: string, serverType: string|null}|null>}
   */
  async _serverSummaryAt(endpoint, pick) {
    try {
      const response = await fetch(`${this.constructor.API_BASE}${endpoint}`, {
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(5000),
      });

      if (!response.ok) return null;

      return pick(await response.json());
    } catch {
      return null;
    }
  }
}

/**
 * The one reconcile behind every provider's buildReplicationFirewallRules:
 * the WireGuard (udp/51821) rule follows the CURRENT HA peer. Every
 * WireGuard rule that is not exactly "admit the current peer" is dropped
 * (an old peer after a server replacement or role swap, a duplicate, a rule
 * naming several sources), one rule for the current peer is appended, and
 * every other rule is kept as read. Returns null when the rules already hold
 * exactly the current peer's rule and nothing to drop, so callers skip the
 * write.
 *
 * Each provider supplies only its rule shape, never the policy:
 * @param {object[]} rules - The provider-native inbound rules as read.
 * @param {string} peerIp - The current peer's public IPv4.
 * @param {{
 *   isWireguardRule: (rule: object) => boolean,
 *   admitsOnlyPeer: (rule: object, peerIp: string) => boolean,
 *   buildPeerRule: (peerIp: string) => object,
 *   isRetired?: (rule: object) => boolean,
 * }} shape - `isRetired` marks extra provider-specific rules to drop
 *   (Hetzner's stale TCP replication ports).
 * @returns {object[]|null} The full replacement rules, or null if already correct.
 */
export function replaceWireguardPeerRules(rules, peerIp, shape) {
  const { isWireguardRule, admitsOnlyPeer, buildPeerRule, isRetired = () => false } = shape;
  const wgRules = rules.filter(isWireguardRule);
  const alreadyCorrect =
    wgRules.length === 1 && admitsOnlyPeer(wgRules[0], peerIp) && !rules.some(isRetired);
  if (alreadyCorrect) return null;
  return [...rules.filter((r) => !isWireguardRule(r) && !isRetired(r)), buildPeerRule(peerIp)];
}
