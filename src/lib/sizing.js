/**
 * Default server sizes: for each role a deploy places, the cheapest server
 * that is orderable in the target location right now and fits the measured
 * load.
 *
 * Each provider declares the x86 types it will use per role
 * (`ROLE_CANDIDATES`, declared order = offline order, most reliably stocked
 * first) and caches live prices from the catalog fetch it already makes
 * (`priceFor(type, location)`, which ranks the candidates). What a set costs
 * is read through `priceOf`, the one price resolver (live, then the per-user
 * cache, then the provider's DOC_PRICES). This module is the one picker over
 * those: it never calls a provider API itself.
 *
 * A price is a positive, finite amount (`catalogPrice`). Every catalog parse
 * and `priceFor` reads its prices through it, so a provider whose API says a
 * server costs 0 has that server unpriced, never free: an unknown price sorts
 * after the known ones, and a catalog with none known picks in declared
 * order, as the offline catalog does.
 */

import {
  COMPOSE_MIN_RAM_GB,
  filterAmd64Types,
  OBSERVABILITY_COMPOSE_MIN_RAM_GB,
} from './server-types.js';

/**
 * `value` as a catalog price, or null when it is not one: missing, not a
 * finite number (or a numeric string, as Hetzner states its prices), zero or
 * negative. On 2026-12-01 Scaleway's Instance API answered 0 for every
 * server (its prices are deprecated there); read as a price, that ranked
 * every server as free and priced the README grid at the IPv4 alone.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
export function catalogPrice(value) {
  const amount = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof amount === 'number' && Number.isFinite(amount) && amount > 0 ? amount : null;
}

/** Hours in the month every hourly price is billed at (730, as the providers bill). */
export const HOURS_PER_MONTH = 730;

/** Currency symbols the CLI prints, by ISO code; any other code prints as itself and a space. */
const CURRENCY_SYMBOLS = { EUR: '€', USD: '$' };

/**
 * The symbol formatMonthly prints for an ISO currency `code`: `€`, `$`, or
 * the code and a space (`CHF 7.09`).
 * @param {string} code
 * @returns {string}
 */
export function currencySymbol(code) {
  return CURRENCY_SYMBOLS[code] ?? `${code} `;
}

/**
 * The ISO code of the currency `Provider` bills this account in: the live
 * `_currency` symbol where its API states it (Hetzner), else `CURRENCY`.
 * @param {object} Provider - a provider class
 * @returns {string|null}
 */
export function accountCurrency(Provider) {
  const symbol = Provider._currency ?? Provider.CURRENCY;
  if (typeof symbol !== 'string') return null;
  return (
    Object.keys(CURRENCY_SYMBOLS).find((code) => CURRENCY_SYMBOLS[code] === symbol) ?? symbol.trim()
  );
}

/** How many of each record unit make a month: hourly prices bill 730 hours. */
const UNIT_MONTHS = { month: 1, hour: HOURS_PER_MONTH, 'gb-month': 1, 'gb-hour': HOURS_PER_MONTH };

/**
 * A price record's monthly amount (per GB for the `gb-*` units), or null
 * when it is not a price: an unknown unit, or an amount catalogPrice
 * refuses. A record with source `included` (IPv4 the server price includes)
 * is 0, a billing fact.
 *
 * A price record, the one shape every provider's prices take (fetchPrices,
 * DOC_PRICES, the per-user cache in src/lib/price-cache.js):
 * `{item, amount, currency, unit, location, source, url, checked}`, where
 * item is `server:<type>`, `ipv4`, `volume`, `ingressIp` or `objectStorage`;
 * unit is `month`, `hour`, `gb-month` or `gb-hour`; location is the
 * provider's location id, or null when the price is the same everywhere;
 * source is `api`, `docs` or `included`; checked is an ISO date.
 *
 * @param {unknown} record
 * @returns {number|null}
 */
export function recordMonthly(record) {
  const r = /** @type {{unit?: string, amount?: unknown, source?: string}} */ (record ?? {});
  const factor = UNIT_MONTHS[/** @type {keyof typeof UNIT_MONTHS} */ (r.unit)];
  if (!factor) return null;
  if (r.source === 'included') return r.amount === 0 ? 0 : null;
  const amount = catalogPrice(r.amount);
  return amount === null ? null : amount * factor;
}

/**
 * The record for `item` in `location` among `records`, in `currency`: one
 * for that location, else one priced the same everywhere (location null).
 * A record in another currency is never used: a Hetzner account billed in
 * EUR must not show a USD price.
 */
function findRecord(records, item, location, currency) {
  let everywhere = null;
  for (const r of Array.isArray(records) ? records : []) {
    if (r?.item !== item || r.currency !== currency || recordMonthly(r) === null) continue;
    if (r.location === location) return r;
    if (r.location === null && !everywhere) everywhere = r;
  }
  return everywhere;
}

/**
 * The price of `item` in `location` for `Provider`, from the first of:
 *   1. this run's live read: the catalog's server price (`priceFor`), or a
 *      record of `Provider._livePrices` (fetchPrices);
 *   2. the per-user cache of the last live read (`Provider._cachedPrices`,
 *      src/lib/price-cache.js), live false;
 *   3. the provider's DOC_PRICES, the few prices no API states, live false.
 * null when none has it in the account's currency. `monthly` is per GB for
 * `volume`. `live: false` is an estimate, which the CLI prints as `est`; an
 * `included` record (IPv4 in the server price) is a billing fact, never one.
 *
 * @param {object} Provider - a provider class
 * @param {string} item - `server:<type>`, `ipv4`, `volume`, `ingressIp` or `objectStorage`
 * @param {string|null} [location]
 * @returns {{monthly: number, live: boolean, asOf: string|null, source: string}|null}
 */
export function priceOf(Provider, item, location = null) {
  if (item.startsWith('server:')) {
    const live = Provider.priceFor?.(item.slice('server:'.length), location) ?? null;
    if (live !== null) return { monthly: live, live: true, asOf: null, source: 'api' };
  }
  const currency = accountCurrency(Provider);
  for (const [records, live] of [
    [Provider._livePrices, true],
    [Provider._cachedPrices, false],
    [Provider.DOC_PRICES, false],
  ]) {
    const record = findRecord(records, item, location, currency);
    if (record) {
      return {
        monthly: /** @type {number} */ (recordMonthly(record)),
        live: live || record.source === 'included',
        asOf: record.checked ?? null,
        source: record.source,
      };
    }
  }
  return null;
}

/**
 * What servers of `types` cost a month in `location`: each type's price and
 * its billed IPv4 (priceOf). `monthly` is null when any price is unknown,
 * rounded to cents otherwise; `est` is true when any price is not from this
 * run's live read, and `cached` when any came from the per-user cache.
 *
 * @param {object} Provider - a provider class
 * @param {string} location
 * @param {string[]} types
 * @returns {{monthly: number|null, est: boolean, cached: boolean}}
 */
function serversMonthly(Provider, location, types) {
  let monthly = 0;
  let est = false;
  let cached = false;
  for (const type of types) {
    for (const price of [
      priceOf(Provider, `server:${type}`, location),
      priceOf(Provider, 'ipv4', location),
    ]) {
      if (price === null) return { monthly: null, est: false, cached: false };
      monthly += price.monthly;
      est ||= !price.live;
      // An estimate read from an API is the per-user cache's (priceOf).
      cached ||= !price.live && price.source === 'api';
    }
  }
  return { monthly: Math.round(monthly * 100) / 100, est, cached };
}

/**
 * Minimum RAM per role, in GB: measured peak x 2, rounded up to the next RAM
 * tier providers sell. Compose has two floors: COMPOSE_MIN_RAM_GB (2) for a
 * plain project, OBSERVABILITY_COMPOSE_MIN_RAM_GB (4) with the observability
 * add-on (composeFloor, which the deploy and scale pass as `minRamGb`).
 *
 * Measured peaks (tests/results/e2e.db, metric_type = 'resource',
 * memory_used_mb, lean stack):
 *   - compose, no add-ons (Hetzner, 2026-11-17): 782 MB  -> 2 x 0.78 = 1.56 -> 2
 *   - compose with observability (all providers, 2026-11-12/13): 1,223 MB;
 *     compose-ha with observability 1,303 MB per node   -> 2 x 1.30 = 2.61 -> 4
 *   - k8s master 1,488 MB; k8s-ha primary master 1,559 MB -> 2 x 1.56 = 3.12 -> 4
 *   - k8s db 636 MB; k8s-ha primary db 659 MB             -> 2 x 0.66 = 1.32 -> 2
 *   - k8s worker 1,050 MB                                 -> 2 x 1.05 = 2.10 -> 4
 * (k8s: Hetzner, observability on, recorded 2026-10-20, re-queried 2026-10-22.)
 * The app image is built on the operator's machine by default
 * (src/lib/deploy/compose/app-image.js), so a compose server needs no build
 * memory.
 *
 * The decision is in docs/decisions/2026-10-31-default-sizes-are-the-cheapest-in-stock-servers-that-fit.md; the
 * per-provider cost calculation is scripts/cost-grid.js. One table
 * for every provider, never hand-tuned per provider. A busier app outgrows
 * these; `vibecarbon scale -type` is the way up.
 */
export const ROLE_MIN_RAM_GB = Object.freeze({
  compose: COMPOSE_MIN_RAM_GB,
  master: 4,
  db: 2,
  worker: 4,
});

/**
 * The `minRamGb` override a project's add-ons put on the role floors: the
 * observability add-on raises compose to OBSERVABILITY_COMPOSE_MIN_RAM_GB.
 *
 * @param {{observability?: boolean}|undefined} services - project config `services`
 * @returns {Record<string, number>}
 */
export function composeFloor(services) {
  return services?.observability ? { compose: OBSERVABILITY_COMPOSE_MIN_RAM_GB } : {};
}

/**
 * Pick the cheapest candidate for one role in one location.
 *
 * Keeps the candidates that are orderable, have at least `minRamGb` of RAM in
 * `catalog`, and are amd64 (`filterAmd64Types` on the catalog entry, and not
 * `isArm`). Sorts the survivors by `priceFor(type, location)`, ascending;
 * equal prices keep declared order, and unknown prices go after known ones,
 * in declared order. Offline, the caller passes the offline catalog, an
 * offline orderable set and a `priceFor` that returns null, so declared order
 * decides.
 *
 * @param {object} args
 * @param {string[]} args.candidates - declared order
 * @param {Record<string, {ram: number, architecture?: string}>} args.catalog
 * @param {Set<string>} args.orderable - types orderable in `location` now
 * @param {string} args.location
 * @param {(type: string, location: string) => number|null} args.priceFor
 * @param {(type: string) => boolean} args.isArm
 * @param {number} args.minRamGb
 * @returns {string|null} null when nothing survives
 */
export function pickRoleType({
  candidates,
  catalog,
  orderable,
  location,
  priceFor,
  isArm,
  minRamGb,
}) {
  const fitting = candidates
    .filter((t) => orderable.has(t) && catalog[t] && catalog[t].ram >= minRamGb && !isArm(t))
    .map((t) => ({ name: t, architecture: catalog[t].architecture }));
  const ranked = filterAmd64Types(fitting).map(({ name }, order) => ({
    name,
    order,
    price: priceFor(name, location) ?? null,
  }));
  ranked.sort((a, b) => {
    if (a.price !== null && b.price !== null && a.price !== b.price) return a.price - b.price;
    if ((a.price === null) !== (b.price === null)) return a.price === null ? 1 : -1;
    return a.order - b.order;
  });
  return ranked[0]?.name ?? null;
}

/**
 * The catalog and orderable set the picker reads for one location: the live
 * catalog when `fetchServerTypes` has loaded one, else the provider's offline
 * offer for that region (`getServerTypesForRegion`, which applies the
 * provider's offline region rule).
 */
function catalogFor(Provider, location) {
  if (Provider._locationTypes) {
    return {
      catalog: Provider.SERVER_TYPES,
      orderable: Provider._locationTypes[location] ?? new Set(),
      priceFor: (type, loc) => Provider.priceFor?.(type, loc) ?? null,
    };
  }
  const offered = Provider.getServerTypesForRegion(location);
  return {
    catalog: Object.fromEntries(offered.map((t) => [t.name, t])),
    orderable: new Set(offered.map((t) => t.name)),
    priceFor: () => null,
  };
}

/**
 * The cheapest type for each role in `location`, and what the set costs per
 * month (serversMonthly: each pick's price plus the billed IPv4 per server,
 * one server per role). `monthly` is null when any price, or the IPv4 price,
 * is unknown; `est` is true when any is an estimate. Offline the picks keep
 * declared order (priceFor ranks live prices only), and the cached or
 * documented prices only label the result.
 *
 * @param {object} Provider - a provider class
 * @param {string} location
 * @param {string[]} roles - e.g. ['compose'] or ['master', 'db', 'worker']
 * @param {Record<string, number>} [minRamGb] - a higher floor for some roles
 *   (a standby never smaller than its primary); ROLE_MIN_RAM_GB otherwise
 * @returns {{types: Record<string, string>, monthly: number|null, est: boolean, cached: boolean}|null}
 *   null when any role has no orderable candidate
 */
export function cheapestRoleSet(Provider, location, roles, minRamGb = {}) {
  const { catalog, orderable, priceFor } = catalogFor(Provider, location);
  const isArm = (type) => Provider.isArmServerType(type);
  const types = {};
  for (const role of roles) {
    const type = pickRoleType({
      candidates: Provider.ROLE_CANDIDATES?.[role] ?? [],
      catalog,
      orderable,
      location,
      priceFor,
      isArm,
      minRamGb: minRamGb[role] ?? ROLE_MIN_RAM_GB[role],
    });
    if (!type) return null;
    types[role] = type;
  }
  return { types, ...serversMonthly(Provider, location, Object.values(types)) };
}

/**
 * A provider's `getRegionDefaults(region)`: the cheapest fitting type per
 * role, each picked on its own (`cheapestRoleSet` with one role). A role
 * with nothing orderable is null; the caller refuses by name. A provider
 * without k8s candidates (compose-only) answers `composeType` for all four,
 * for interface parity.
 *
 * @param {object} Provider - a provider class
 * @param {string} region
 * @param {Record<string, number>} [minRamGb] - a higher floor for some roles (composeFloor)
 * @returns {{composeType: string|null, masterType: string|null, dbType: string|null, workerType: string|null}}
 */
export function regionRoleDefaults(Provider, region, minRamGb = {}) {
  const pick = (role) => cheapestRoleSet(Provider, region, [role], minRamGb)?.types[role] ?? null;
  const composeType = pick('compose');
  if (!Provider.ROLE_CANDIDATES?.master) {
    return { composeType, masterType: composeType, dbType: composeType, workerType: composeType };
  }
  return {
    composeType,
    masterType: pick('master'),
    dbType: pick('db'),
    workerType: pick('worker'),
  };
}

/**
 * What a standby places in `region` for `role` when `region` does not sell
 * `type`, the primary's type: the role's cheapest orderable candidate there
 * with at least the RAM of `type` (and never under the role's floor), so a
 * standby is never smaller than the node it stands in for. With no `role`,
 * the RAM tier names it: the db role for a type at or under the db floor,
 * else compose. A provider without candidates for the role (compose-only)
 * picks from its compose candidates.
 *
 * Null when nothing fits: the caller refuses by name (the deploy wizard,
 * ruling B6), never an unstocked type the create would fail on.
 *
 * @param {object} Provider - a provider class
 * @param {string} type
 * @param {string} region
 * @param {string} [role] - compose, master, db or worker
 * @returns {string|null}
 */
export function standbyStandIn(Provider, type, region, role) {
  const ram = Provider.SERVER_TYPES[type]?.ram;
  let pickRole = role ?? (typeof ram === 'number' && ram <= ROLE_MIN_RAM_GB.db ? 'db' : 'compose');
  if (!Provider.ROLE_CANDIDATES?.[pickRole]) pickRole = 'compose';
  const minRam = Math.max(ROLE_MIN_RAM_GB[pickRole], typeof ram === 'number' ? ram : 0);
  return (
    cheapestRoleSet(Provider, region, [pickRole], { [pickRole]: minRam })?.types[pickRole] ?? null
  );
}

/**
 * Does the HA common-class rule apply? Only for a provider that declares
 * more than one CPU class, and only over a live catalog: offline there is no
 * per-location stock to intersect, so the single-region picks stand.
 */
function classRuleApplies(Provider) {
  return (Provider.CPU_CLASSES?.length ?? 0) > 1 && Boolean(Provider._locationTypes);
}

/**
 * Is `type` missing from the live catalog (a typo, or a type the provider
 * stopped selling or its parse leaves out, such as ARM or GPU)? Always false
 * offline: with no catalog loaded there is nothing to check against.
 */
export function notInCatalog(Provider, type) {
  return Boolean(Provider._locationTypes) && !Provider.SERVER_TYPES?.[type];
}

/**
 * The size floor a pick must meet for `role`: at least the vCPUs and RAM of
 * `type` (when known), and never under the role's RAM floor.
 *
 * @returns {{vcpu: number, ram: number}}
 */
function tierOf(Provider, type, role) {
  const spec = type ? Provider.SERVER_TYPES?.[type] : undefined;
  return {
    vcpu: typeof spec?.vcpu === 'number' ? spec.vcpu : 0,
    ram: Math.max(ROLE_MIN_RAM_GB[role] ?? 0, typeof spec?.ram === 'number' ? spec.ram : 0),
  };
}

/** Does `type` meet `floor`? */
function meetsTier(Provider, type, floor) {
  const spec = Provider.SERVER_TYPES?.[type];
  return (spec?.vcpu ?? 0) >= floor.vcpu && (spec?.ram ?? 0) >= floor.ram;
}

/**
 * The cheapest of `candidates` of CPU class `cpuClass` in `location` that
 * meets `floor` (pickRoleType over the candidates of that class), limited to
 * `onlyIn` when given (types orderable in the other location too).
 */
function pickInClass(Provider, location, candidates, cpuClass, floor, onlyIn) {
  const { catalog, orderable, priceFor } = catalogFor(Provider, location);
  return pickRoleType({
    candidates: candidates.filter(
      (t) =>
        Provider.cpuClassOf(t) === cpuClass &&
        (!onlyIn || onlyIn.has(t)) &&
        (catalog[t]?.vcpu ?? 0) >= floor.vcpu,
    ),
    catalog,
    orderable,
    location,
    priceFor,
    isArm: (type) => Provider.isArmServerType(type),
    minRamGb: floor.ram,
  });
}

/**
 * The best-ranked class (CPU_CLASSES order, `first` ahead of the rest) that
 * has one of `candidates` in `location` meeting `floor`, and that candidate.
 */
function bestClassPick(Provider, location, candidates, floor, first) {
  const order = Provider.CPU_CLASSES.includes(first)
    ? [first, ...Provider.CPU_CLASSES.filter((c) => c !== first)]
    : Provider.CPU_CLASSES;
  for (const cpuClass of order) {
    const type = pickInClass(Provider, location, candidates, cpuClass, floor);
    if (type) return type;
  }
  return null;
}

/**
 * Do the two sides match for every role? A role matches when both sides run
 * the same type, or two types of the same declared CPU class. A type with no
 * class matches only itself.
 *
 * @param {object} Provider - a provider class
 * @param {Record<string, string|null|undefined>} primary - types by role
 * @param {Record<string, string|null|undefined>} standby - types by role
 * @returns {boolean}
 */
export function haSidesMatch(Provider, primary, standby) {
  return Object.keys(standby).every((role) => {
    const p = primary[role];
    const s = standby[role];
    if (!p || !s || p === s) return true;
    const pc = Provider.cpuClassOf(p);
    return pc !== null && pc === Provider.cpuClassOf(s);
  });
}

/**
 * The default types for both sides of an HA deploy: one CPU class for both,
 * the best one (`Provider.CPU_CLASSES` order) in which every role has a type
 * in both locations at least as big (vCPUs and RAM) as the primary
 * location's single-region default for it, so the rule never moves a deploy
 * below the size it would otherwise get. Within that class each role takes
 * the cheapest such type sold in both locations; when none is, the primary
 * takes its location's and the standby `haStandbyType` of it, which the
 * deploy resolves the same way, so the wizard and the deploy agree.
 *
 * When no class offers that in both locations, each side falls back on its
 * own: the primary keeps its single-region default, the standby takes
 * `haStandbyType` of it (the primary's class where sold, else the closest
 * class it sells). `shared` is false then, and the deploy warns.
 *
 * A provider with one class, or no live catalog, keeps today's picks: the
 * primary's single-region default per role and its standby resolution
 * (`shared` true, `cpuClass` null).
 *
 * Example (2026-10-22 stock): sfo3 sells -amd and -intel, tor1 -intel and
 * regular, so an sfo3 + tor1 pair runs -intel on both sides.
 *
 * @param {object} Provider - a provider class
 * @param {string} primaryRegion
 * @param {string} standbyRegion
 * @param {string[]} roles - e.g. ['compose'] or ['master', 'db', 'worker']
 * @param {Record<string, number>} [minRamGb] - a higher floor for some roles (composeFloor)
 * @returns {{primary: Record<string, string|null>, standby: Record<string, string|null>,
 *   cpuClass: string|null, shared: boolean}} a null type means nothing fits
 *   that role there (the caller refuses by name, as for the single-region picks)
 */
export function haRoleSets(Provider, primaryRegion, standbyRegion, roles, minRamGb = {}) {
  const defaults = Object.fromEntries(
    roles.map((role) => [
      role,
      cheapestRoleSet(Provider, primaryRegion, [role], minRamGb)?.types[role] ?? null,
    ]),
  );
  const perSide = (pick) => {
    const primary = {};
    const standby = {};
    for (const role of roles) {
      primary[role] = pick(role);
      standby[role] = primary[role]
        ? haStandbyType(Provider, primary[role], standbyRegion, role)
        : null;
    }
    return { primary, standby };
  };
  if (!classRuleApplies(Provider)) {
    return { ...perSide((role) => defaults[role]), cpuClass: null, shared: true };
  }

  const standbyOrderable = Provider._locationTypes[standbyRegion] ?? new Set();
  for (const cpuClass of Provider.CPU_CLASSES) {
    const primary = {};
    const standby = {};
    let placed = true;
    for (const role of roles) {
      const floor = tierOf(Provider, defaults[role], role);
      const candidates = Provider.ROLE_CANDIDATES?.[role] ?? [];
      // The same type on both sides when one is sold in both locations.
      const type =
        pickInClass(Provider, primaryRegion, candidates, cpuClass, floor, standbyOrderable) ??
        pickInClass(Provider, primaryRegion, candidates, cpuClass, floor);
      const stand = type ? haStandbyType(Provider, type, standbyRegion, role) : null;
      if (
        !stand ||
        Provider.cpuClassOf(stand) !== cpuClass ||
        !meetsTier(Provider, stand, tierOf(Provider, type, role))
      ) {
        placed = false;
        break;
      }
      primary[role] = type;
      standby[role] = stand;
    }
    if (placed) return { primary, standby, cpuClass, shared: true };
  }
  return { ...perSide((role) => defaults[role]), cpuClass: null, shared: false };
}

/**
 * The standby's type for `role` in `standbyRegion` when the primary's type is
 * already fixed (on record, given with `-server-type`, or picked by
 * `haRoleSets`): the primary's type where the standby location sells it,
 * else the role's cheapest candidate there with at least its vCPUs and RAM,
 * in the primary's CPU class when one is sold, else in the best class that
 * is. So a premium primary is never paired with a slower class while a
 * premium one is orderable (an sfo3 -amd primary's tor1 standby is -intel,
 * not regular). When no candidate has the vCPUs, the RAM alone decides, as
 * the price-only stand-in always has, so a standby is placed wherever it was
 * placed before.
 *
 * A type bigger than every candidate (a scale up), with nothing there that
 * has its RAM, takes the cheapest type of the whole catalog there with at
 * least its vCPUs and RAM, by the same class order (smallest first where
 * prices are unknown): an sfo3 s-4vcpu-8gb-amd primary's tor1 standby is
 * s-4vcpu-8gb-intel. Only the declared classes count, so never an ARM, GPU
 * or other classless type. A type the candidates cover still resolves from
 * them alone, so a stock-out of every candidate refuses as before.
 *
 * A type the live catalog does not list at all (notInCatalog: a typo, a
 * dropped type, ARM or GPU) is null, for the caller to refuse: no stand-in
 * has its size to match, so one would quietly be a role default.
 *
 * A provider with one class, no live catalog, or an ARM type keeps
 * `Provider.resolveServerTypeForRegion` (its price-only stand-in, and the
 * ARM->x86 rescue, which only offline reaches: a live catalog lists no ARM).
 * Linode, the one-class provider, needs no larger-type fallback: its catalog
 * is global (parseCatalog lists every type in every region), so a type it
 * lists resolves to itself everywhere. Its parsed catalog carries no class
 * either, so one could not be kept.
 *
 * @param {object} Provider - a provider class
 * @param {string} primaryType
 * @param {string} standbyRegion
 * @param {string} [role] - compose, master, db or worker
 * @returns {string|null} null when nothing fits, for the caller to refuse
 */
export function haStandbyType(Provider, primaryType, standbyRegion, role) {
  if (notInCatalog(Provider, primaryType)) return null;
  if (!classRuleApplies(Provider) || Provider.isArmServerType(primaryType)) {
    return Provider.resolveServerTypeForRegion(primaryType, standbyRegion, role);
  }
  if (Provider._locationTypes[standbyRegion]?.has(primaryType)) return primaryType;
  const ram = Provider.SERVER_TYPES[primaryType]?.ram;
  let pickRole = role ?? (typeof ram === 'number' && ram <= ROLE_MIN_RAM_GB.db ? 'db' : 'compose');
  if (!Provider.ROLE_CANDIDATES?.[pickRole]) pickRole = 'compose';
  const candidates = Provider.ROLE_CANDIDATES?.[pickRole] ?? [];
  const floor = tierOf(Provider, primaryType, pickRole);
  const own = Provider.cpuClassOf(primaryType);
  return (
    bestClassPick(Provider, standbyRegion, candidates, floor, own) ??
    bestClassPick(Provider, standbyRegion, candidates, { vcpu: 0, ram: floor.ram }, own) ??
    (candidates.some((t) => meetsTier(Provider, t, floor))
      ? null
      : bestClassPick(Provider, standbyRegion, catalogBySize(Provider), floor, own))
  );
}

/**
 * Every type in the catalog, smallest first (vCPUs, then RAM; a stable sort,
 * so the catalog's order breaks ties): equal or unknown prices then pick the
 * smallest.
 */
function catalogBySize(Provider) {
  return Object.entries(Provider.SERVER_TYPES)
    .sort(([, a], [, b]) => a.vcpu - b.vcpu || a.ram - b.ram)
    .map(([type]) => type);
}

/**
 * A CPU class as the CLI names it (`Provider.CPU_CLASS_LABELS`, else its id).
 * @param {object} Provider - a provider class
 * @param {string} cpuClass
 * @returns {string}
 */
function haClassLabel(Provider, cpuClass) {
  return Provider.CPU_CLASS_LABELS?.[cpuClass] ?? cpuClass;
}

/**
 * The best class (CPU_CLASSES order) in which both locations sell, for every
 * role, a type at least as big as that role's `floors` type, searched over
 * the whole catalog (not only the role candidates), or null. What a scale to
 * one class could reach.
 */
function commonClassAt(Provider, regionA, regionB, floors) {
  const soldA = Provider._locationTypes[regionA] ?? new Set();
  const soldB = Provider._locationTypes[regionB] ?? new Set();
  const types = Object.keys(Provider.SERVER_TYPES ?? {}).filter(
    (t) => soldA.has(t) && soldB.has(t) && !Provider.isArmServerType(t),
  );
  return (
    Provider.CPU_CLASSES.find((cpuClass) =>
      Object.entries(floors).every(([role, type]) => {
        const floor = tierOf(Provider, type, role);
        return types.some(
          (t) => Provider.cpuClassOf(t) === cpuClass && meetsTier(Provider, t, floor),
        );
      }),
    ) ?? null
  );
}

/**
 * The line an HA deploy prints about its sides' CPU classes, in the second
 * person. When every role matches (`haSidesMatch`) on one declared class:
 * which class both run and why. When some role differs: a warning naming,
 * per role, the class (or type) on each side; for a provider whose classes
 * are ranked by speed (`CPU_CLASS_ORDER`), that a failover may run slower
 * when the standby's class ranks below the primary's; and what can put both
 * sides on one class (`vibecarbon scale <environment>`, once the deploy is
 * done), or that no class is sold in both locations at these sizes. null for
 * a provider with one class, with no live catalog, or for sides that match
 * on more than one class or on types with no class. The line starts in lower
 * case, to follow a `Standby server types adjusted ...; ` lead-in;
 * `haClassMessage` composes the two.
 *
 * @param {object} Provider - a provider class
 * @param {object} args
 * @param {string} args.primaryRegion
 * @param {string} args.standbyRegion
 * @param {Record<string, string|null|undefined>} args.primary - types by role
 * @param {Record<string, string|null|undefined>} args.standby - types by role
 * @param {string} args.environment - for the command in the hint
 * @returns {{level: 'info'|'warn', line: string}|null}
 */
export function haClassNote(
  Provider,
  { primaryRegion, standbyRegion, primary, standby, environment },
) {
  if (!classRuleApplies(Provider)) return null;
  const roles = Object.keys(standby).filter((r) => standby[r] && primary[r]);
  const floors = Object.fromEntries(roles.map((r) => [r, primary[r]]));
  const common = commonClassAt(Provider, primaryRegion, standbyRegion, floors);
  const bySpeed = Provider.CPU_CLASS_ORDER === 'speed';

  if (haSidesMatch(Provider, primary, standby)) {
    const classes = new Set(roles.map((r) => Provider.cpuClassOf(primary[r])));
    const [only] = classes;
    if (classes.size !== 1 || !only) return null;
    const best = bySpeed ? 'the best' : 'the lowest-priced';
    const why =
      common === only
        ? `${best} CPU class ${primaryRegion} and ${standbyRegion} both sell`
        : 'one CPU class on both sides';
    return {
      level: 'info',
      line:
        `your primary (${primaryRegion}) and standby (${standbyRegion}) both run ` +
        `${haClassLabel(Provider, only)} servers, ${why}, so a failover lands on servers as ` +
        "fast as your primary's",
    };
  }

  const rank = (t) => {
    const i = Provider.CPU_CLASSES.indexOf(Provider.cpuClassOf(t));
    return i === -1 ? Number.POSITIVE_INFINITY : i;
  };
  const name = (t) => {
    const cls = Provider.cpuClassOf(t);
    return cls ? haClassLabel(Provider, cls) : t;
  };
  const differing = roles.filter(
    (r) => !haSidesMatch(Provider, { [r]: primary[r] }, { [r]: standby[r] }),
  );
  const detail = differing
    .map((r) => {
      const fewer =
        (Provider.SERVER_TYPES?.[standby[r]]?.vcpu ?? 0) <
        (Provider.SERVER_TYPES?.[primary[r]]?.vcpu ?? 0)
          ? `, ${standby[r]} with ${Provider.SERVER_TYPES[standby[r]].vcpu} vCPU to your primary's ${Provider.SERVER_TYPES[primary[r]].vcpu}`
          : '';
      return `${r}: ${name(standby[r])} in ${standbyRegion}, ${name(primary[r])} in ${primaryRegion}${fewer}`;
    })
    .join('; ');
  const slower =
    bySpeed && differing.some((r) => rank(standby[r]) > rank(primary[r]))
      ? ', so a failover may run slower than your primary'
      : '';
  const remedy = common
    ? `Both locations sell ${haClassLabel(Provider, common)} servers this size or larger: once this ` +
      `deploy finishes, run vibecarbon scale ${environment} and pick ` +
      (roles.length > 1
        ? `${haClassLabel(Provider, common)} sizes for each role`
        : `a ${haClassLabel(Provider, common)} size`) +
      ' to put both sides on one class'
    : `No CPU class is sold in both ${primaryRegion} and ${standbyRegion} at these sizes, ` +
      `so your standby stays on a different class from your primary's`;
  return {
    level: 'warn',
    line: `your standby runs a different CPU class from your primary (${detail})${slower}. ${remedy}`,
  };
}

/**
 * The one message an HA effect prints about a standby it is sizing (not one
 * whose types are on record): when the standby's types differ from the
 * primary's, `Standby server types adjusted for <region>: <role>=<type>, ...`
 * followed by the class note (which class both sides share and why, or a
 * warning that they differ); otherwise the class note alone. null when there
 * is nothing to say.
 *
 * @param {object} Provider - a provider class
 * @param {Parameters<typeof haClassNote>[1]} sides
 * @returns {{level: 'info'|'warn', line: string}|null}
 */
export function haClassMessage(Provider, sides) {
  const note = haClassNote(Provider, sides);
  const adjusted = Object.keys(sides.standby).some(
    (role) => sides.standby[role] && sides.standby[role] !== sides.primary[role],
  );
  if (adjusted) {
    const types = Object.entries(sides.standby)
      .filter(([, t]) => t)
      .map(([role, t]) => `${role}=${t}`)
      .join(', ');
    const lead = `Standby server types adjusted for ${sides.standbyRegion}: ${types}`;
    return note
      ? { level: note.level, line: `${lead}; ${note.line}` }
      : { level: 'info', line: lead };
  }
  if (!note) return null;
  return { level: note.level, line: `${note.line[0].toUpperCase()}${note.line.slice(1)}` };
}

/**
 * A provider's `getDefaultStandbyRegion(primaryRegion, roles, primaryTypes)`:
 * the cheapest same-continent partner of `primaryRegion` (never the primary
 * itself) where every role in `roles` can be placed, priced as
 * `rankStandbyLocations` does. With the primary's types, a partner must fit
 * them without shrinking (a cpx32 primary pairs where cpx32 is stocked).
 * Ties keep `conventional` (the provider's static pair) first, then
 * `REGION_CONTINENT` order. When no catalog is loaded, or no partner
 * qualifies, the fallback stands: `conventional` where the roles can run,
 * else the first same-continent partner that can (a k8s-less region, as
 * `regionFits` says, gives way even offline: Vultr pairs lax with sjc,
 * where its k8s tiers do not run). The deploy wizard then refuses at type
 * resolution when the fallback cannot place the roles.
 *
 * @param {object} Provider - a provider class
 * @param {string} primaryRegion
 * @param {string[]} roles - ['compose'], or ['master', 'db', 'worker'] for
 *   k8s-ha: the pilot-light standby places a master and a db, and the worker
 *   is weighed in the class match only (rankStandbyLocations)
 * @param {string} conventional - the static pair for `primaryRegion`
 * @param {Record<string, string|undefined>} [primaryTypes] - by role
 * @param {Record<string, number>} [minRamGb] - a higher floor for some roles (composeFloor)
 * @returns {string}
 */
export function cheapestStandbyRegion(
  Provider,
  primaryRegion,
  roles,
  conventional,
  primaryTypes = {},
  minRamGb = {},
) {
  const continentOf = Provider.REGION_CONTINENT ?? {};
  const continent = continentOf[primaryRegion];
  const partners = [...new Set([conventional, ...Object.keys(continentOf)])].filter(
    (r) =>
      r !== primaryRegion &&
      continent &&
      continentOf[r] === continent &&
      regionFits(Provider, r, roles),
  );
  // A conventional pair the tier cannot use (a k8s-less region) gives way to
  // the first partner that can, with or without a catalog.
  const fallback = regionFits(Provider, conventional, roles)
    ? conventional
    : (partners[0] ?? conventional);
  if (!Provider._locationTypes) return fallback;
  return (
    rankStandbyLocations(Provider, partners, roles, primaryTypes, primaryRegion, minRamGb)[0]
      ?.location ?? fallback
  );
}

/**
 * Whether `region` can host a deploy placing `roles`: a k8s deploy (roles
 * other than `compose`) needs a region the provider runs Kubernetes in
 * (`Provider.k8sRegionProblem`); compose placements fit anywhere. The e2e
 * region resolver (tests/e2e/utils/region-resolver.ts) skips a primary
 * region by the same rule.
 *
 * @param {object} Provider - a provider class
 * @param {string} region
 * @param {string[]} roles - ['compose'], or k8s roles such as ['master', 'db', 'worker']
 * @returns {boolean}
 */
export function regionFits(Provider, region, roles) {
  return roles.includes('compose') || !Provider.k8sRegionProblem?.(region);
}

/**
 * `cheapestRoleSet` for each location, cheapest first. Ties, and locations
 * with an unknown monthly (which go last), keep the order of `locations`.
 * Locations where any role is unorderable are left out.
 *
 * @param {object} Provider - a provider class
 * @param {string[]} locations
 * @param {string[]} roles
 * @param {Record<string, number>} [minRamGb] - a higher floor for some roles (composeFloor)
 * @returns {Array<{location: string, monthly: number|null, est: boolean, types: Record<string, string>}>}
 */
export function rankLocationsByPrice(Provider, locations, roles, minRamGb = {}) {
  return rankSets(locations, (location) => cheapestRoleSet(Provider, location, roles, minRamGb));
}

/**
 * `rankLocationsByPrice` for a standby: each role is what the standby would
 * place at the location, `haStandbyType(Provider, primaryType, location,
 * role)` (the primary's type where stocked, else the role's pick of at least
 * its size, in the primary's CPU class where sold). A role with no primary
 * type given is one the deploy wizard re-picks for the pair: with
 * `primaryRegion`, the standby side of `haRoleSets(Provider, primaryRegion,
 * location, roles)`; without, the role's plain pick at the location.
 * Locations where any role the standby places resolves to nothing are left
 * out, so a primary bigger than every candidate only ranks locations that
 * stock its type or, on a provider with CPU classes, one of at least its size.
 *
 * Locations where both sides would match (`haSidesMatch`: one CPU class per
 * role) rank first, then by the standby's monthly price, so a default
 * standby never takes a mixed pair while a matching one is orderable.
 *
 * A k8s-ha set (`roles` with a worker) also weighs the worker: the
 * pilot-light standby does not run one (`haStandbyRoles`), so it is neither
 * priced nor required, but failover brings it up from the record, so a
 * location where it would differ in class from the primary's, or has none,
 * does not count as matching.
 *
 * @param {object} Provider - a provider class
 * @param {string[]} locations
 * @param {string[]} roles - ['compose'], or ['master', 'db', 'worker'] for
 *   k8s-ha (['master', 'db'] ranks without the worker)
 * @param {Record<string, string|undefined>} [primaryTypes] - by role
 * @param {string} [primaryRegion] - for the roles with no primary type
 * @param {Record<string, number>} [minRamGb] - a higher floor for the open roles (composeFloor)
 * @returns {Array<{location: string, monthly: number|null, est: boolean,
 *   types: Record<string, string>, shared: boolean}>}
 */
export function rankStandbyLocations(
  Provider,
  locations,
  roles,
  primaryTypes = {},
  primaryRegion,
  minRamGb = {},
) {
  return rankSets(locations, (location) => {
    const open = roles.filter((role) => !primaryTypes[role]);
    const pair =
      open.length > 0 && primaryRegion
        ? haRoleSets(Provider, primaryRegion, location, open, minRamGb)
        : null;
    const placed = haStandbyRoles(roles);
    const types = {};
    const recorded = {};
    const primaries = {};
    let unplaced = false;
    for (const role of roles) {
      let type;
      if (primaryTypes[role]) {
        primaries[role] = primaryTypes[role];
        type = haStandbyType(Provider, primaryTypes[role], location, role);
      } else if (pair) {
        primaries[role] = pair.primary[role];
        type = pair.standby[role];
      } else {
        type = cheapestRoleSet(Provider, location, [role], minRamGb)?.types[role] ?? null;
      }
      if (!placed.includes(role)) {
        // Recorded for failover only: weighed in the match, never priced.
        if (type) recorded[role] = type;
        else unplaced = true;
        continue;
      }
      if (!type) return null;
      types[role] = type;
    }
    return {
      types,
      ...serversMonthly(Provider, location, Object.values(types)),
      shared: !unplaced && haSidesMatch(Provider, primaries, { ...types, ...recorded }),
    };
  });
}

/**
 * The roles an HA standby places for a deploy of `roles`: the k8s-ha
 * pilot-light standby has a master and a db, no worker.
 *
 * @param {string[]} roles
 * @returns {string[]}
 */
function haStandbyRoles(roles) {
  return roles.includes('worker') ? roles.filter((r) => r !== 'worker') : roles;
}

/**
 * What a new HA deploy with its primary in `primaryRegion` creates by
 * default: the standby location the wizard pre-selects
 * (`Provider.getDefaultStandbyRegion`, with every role open to the class
 * rule), both sides' types (`haRoleSets`) and what the servers cost per month
 * (each primary role and each standby role, plus billed IPv4 per server).
 * null when either side has a role with nothing orderable.
 *
 * @param {object} Provider - a provider class
 * @param {string} primaryRegion
 * @param {string[]} roles - ['compose'] or ['master', 'db', 'worker']
 * @param {Record<string, number>} [minRamGb] - a higher floor for some roles (composeFloor)
 * @returns {{standbyRegion: string, primary: Record<string, string>,
 *   standby: Record<string, string>, monthly: number|null, est: boolean, cached: boolean}|null}
 */
export function haDefaultPair(Provider, primaryRegion, roles, minRamGb = {}) {
  const standbyRoles = haStandbyRoles(roles);
  // Ranked with every role (the k8s-ha worker included, for the match).
  const standbyRegion = Provider.getDefaultStandbyRegion(primaryRegion, roles, {}, minRamGb);
  if (!standbyRegion || standbyRegion === primaryRegion) return null;
  const sets = haRoleSets(Provider, primaryRegion, standbyRegion, roles, minRamGb);
  const standby = Object.fromEntries(standbyRoles.map((r) => [r, sets.standby[r]]));
  if (roles.some((r) => !sets.primary[r]) || standbyRoles.some((r) => !standby[r])) return null;
  const sides = [
    serversMonthly(Provider, primaryRegion, Object.values(sets.primary)),
    serversMonthly(Provider, standbyRegion, Object.values(standby)),
  ];
  const known = sides.every((side) => side.monthly !== null);
  return {
    standbyRegion,
    primary: sets.primary,
    standby,
    monthly: known ? Math.round((sides[0].monthly + sides[1].monthly) * 100) / 100 : null,
    est: known && sides.some((side) => side.est),
    cached: known && sides.some((side) => side.cached),
  };
}

/**
 * A monthly price as the CLI prints it: the provider's currency symbol (the
 * live `Provider._currency`, else `Provider.CURRENCY`) and the amount to the cent, e.g. `$7.09` or
 * `€18.39`.
 *
 * @param {object} Provider - a provider class
 * @param {number} monthly
 * @returns {string}
 */
export function formatMonthly(Provider, monthly) {
  return `${Provider._currency ?? Provider.CURRENCY}${monthly.toFixed(2)}`;
}

/**
 * A priced set's label as the wizard prints it: `$17.00/mo`, and `$17.00/mo
 * est` when any of its prices is an estimate (priceOf).
 *
 * @param {object} Provider - a provider class
 * @param {{monthly: number, est?: boolean}} set
 * @returns {string}
 */
export function formatMonthlyLabel(Provider, { monthly, est }) {
  return `${formatMonthly(Provider, monthly)}/mo${est ? ' est' : ''}`;
}

/**
 * The region a new project pre-selects: the cheapest location for `roles` on
 * the continent of `Provider.DEFAULT_REGION`, ranked by `rankLocationsByPrice`
 * (so it always agrees with the prices the region prompt shows), or for an
 * HA deploy (`options.ha`) by what its default pair costs (`haDefaultPair`).
 * Ties keep the default region; another continent is never picked. The
 * default region stands when no live catalog is loaded or nothing on its
 * continent can place every role (the deploy then refuses at type
 * resolution, naming why).
 *
 * @param {object} Provider - a provider class
 * @param {string[]} roles - e.g. ['compose'] or ['master', 'db', 'worker']
 * @param {{ha?: boolean, minRamGb?: Record<string, number>}} [options] - minRamGb:
 *   a higher floor for some roles (composeFloor)
 * @returns {string}
 */
export function cheapestDefaultRegion(Provider, roles, { ha = false, minRamGb = {} } = {}) {
  const fallback = Provider.DEFAULT_REGION;
  if (!Provider._locationTypes) return fallback;
  const continentOf = Provider.REGION_CONTINENT ?? {};
  const continent = continentOf[fallback];
  if (!continent) return fallback;
  const sameContinent = [
    fallback,
    ...Object.keys(Provider.REGIONS).filter((r) => r !== fallback && continentOf[r] === continent),
  ].filter((r) => regionFits(Provider, r, roles));
  const ranked = ha
    ? rankSets(sameContinent, (location) => {
        const pair = haDefaultPair(Provider, location, roles, minRamGb);
        return pair && { monthly: pair.monthly, types: pair.primary };
      })
    : rankLocationsByPrice(Provider, sameContinent, roles, minRamGb);
  return ranked[0]?.location ?? fallback;
}

/**
 * Rank `setAt(location)` results cheapest first; see rankLocationsByPrice.
 * A set that carries `shared` (rankStandbyLocations) ranks matching pairs
 * ahead of mixed ones before price.
 */
function rankSets(locations, setAt) {
  const ranked = [];
  for (const location of locations) {
    const set = setAt(location);
    if (set) {
      ranked.push({
        location,
        monthly: set.monthly,
        est: Boolean(set.est),
        types: set.types,
        ...(set.shared === undefined ? {} : { shared: set.shared }),
      });
    }
  }
  // Array.prototype.sort is stable, so equal keys keep the given order.
  return ranked.sort((a, b) => {
    if (a.shared !== undefined && a.shared !== b.shared) return a.shared ? -1 : 1;
    if (a.monthly === null || b.monthly === null) {
      return (a.monthly === null) - (b.monthly === null);
    }
    return a.monthly - b.monthly;
  });
}
