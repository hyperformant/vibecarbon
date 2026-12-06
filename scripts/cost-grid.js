#!/usr/bin/env node
/**
 * The README's "What it costs to run" grid: one environment's monthly bill
 * per provider and mode, at a new project's default sizes and locations.
 *
 *   node scripts/cost-grid.js            print the section's markdown
 *   node scripts/cost-grid.js --write    replace README.md's cost-grid section
 *   node scripts/cost-grid.js --pricing  replace PRICING_DOC's pricing section, every mode itemized
 *   node scripts/cost-grid.js --help     print the usage
 *
 * Live read-only prices (fetchPrices) priced through src/lib/sizing.js
 * priceOf; a price no API states comes from DOC_PRICES, marked `est`. The
 * per-user cache is never read. Hetzner, DigitalOcean and Vultr need
 * HETZNER_API_TOKEN, DIGITALOCEAN_API_TOKEN, VULTR_API_TOKEN (skipped with a
 * note without); Linode and Scaleway are public. Locations and HA sizes come
 * from the wizard's own pickers (cheapestDefaultRegion,
 * getDefaultStandbyRegion, haDefaultPair over haRoleSets), over every type a
 * provider offers, in stock today or not (onOfferedTypes). Run --write
 * before a release that changes default sizes.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isHATier, isK8sTier, OFFERED_TIERS, TIERS } from '../src/lib/deploy/tier-registry.js';
import { PROVIDERS } from '../src/lib/providers/index.js';
import { OBSERVABILITY_COMPOSE_MIN_RAM_GB } from '../src/lib/server-types.js';
import {
  accountCurrency,
  cheapestDefaultRegion,
  cheapestRoleSet,
  formatMonthly,
  haDefaultPair,
  priceOf,
  ROLE_MIN_RAM_GB,
} from '../src/lib/sizing.js';

/** Deploy modes, in grid column order: the offered ones (compose-ha still prices, see computeEnvMonthly). */
export const MODES = OFFERED_TIERS;

/** Providers, in grid row order. */
export const PROVIDER_ORDER = ['hetzner', 'digitalocean', 'vultr', 'linode', 'scaleway'];

/**
 * What each environment bills beyond its servers and their IPv4, by
 * provider: sizes and which lines exist, never a price (priceOf prices
 * them). What each environment bills: the README's "What it costs to run"
 * section, which this script writes.
 *
 * - `dbVolumeGb`: the k8s db PVC (10Gi), one per cluster, as the provider
 *   bills it: Hetzner (hcloud-volumes) bills 11 GB; DigitalOcean, Vultr
 *   (NVMe block storage, sold from 10 GB) and Linode bill 10 GB; Scaleway's
 *   10Gi is 10.74 GB, billed as 11 if its API rounds up to whole GB.
 * - `rootVolumeGb`: the root volume each server boots from, where the server
 *   price leaves it out: Scaleway's 40 GB SBS root (COMPOSE_ROOT_VOLUME_GB).
 * - `ingressIp`: a k8s cluster bills a separate ingress address: Hetzner's
 *   floating IP, Linode's reserved IP. DigitalOcean and Vultr point the
 *   domain at the master (K8S_FLOATING_IP false), and Scaleway's ingress is
 *   the master's own flexible IP, which its IPv4 line already counts.
 * - `storageText`: object storage billed with no base price.
 */
export const BILLED_LINES = {
  hetzner: { dbVolumeGb: 11, rootVolumeGb: 0, ingressIp: true },
  digitalocean: { dbVolumeGb: 10, rootVolumeGb: 0, ingressIp: false },
  vultr: { dbVolumeGb: 10, rootVolumeGb: 0, ingressIp: false },
  linode: { dbVolumeGb: 10, rootVolumeGb: 0, ingressIp: true },
  scaleway: {
    dbVolumeGb: 11,
    rootVolumeGb: PROVIDERS.scaleway.COMPOSE_ROOT_VOLUME_GB,
    ingressIp: false,
    storageText: 'usage-based (cents at this size)',
  },
};

const PROVIDER_ID = new Map(Object.entries(PROVIDERS).map(([id, P]) => [P, id]));

function providerId(Provider) {
  const id = PROVIDER_ID.get(Provider);
  if (!id) throw new Error(`cost-grid: ${Provider.NAME} is not a registered provider`);
  return id;
}

/** The currency symbol the CLI prints for `Provider` (formatMonthly's, without the amount). */
function currencySymbol(Provider) {
  return formatMonthly(Provider, 0).slice(0, -'0.00'.length);
}

/**
 * `item`'s price in `location` (priceOf) times `scale`, or a refusal naming
 * what has none: a grid with an unknown line would understate the bill.
 *
 * @returns {{monthly: number, live: boolean}}
 */
function linePrice(Provider, item, location, scale = 1) {
  const price = priceOf(Provider, item, location);
  if (price === null) {
    throw new Error(`cost-grid: ${Provider.NAME} has no ${item} price in ${location}`);
  }
  return { monthly: price.monthly * scale, live: price.live };
}

/**
 * Run `pick` with `Provider`'s catalog widened to every type it offers, in
 * stock today or not (`_offeredTypes`), so a price here does not move with a
 * day's stock: Hetzner's cx23 left and re-entered stock twice within an hour
 * on 2026-12-05, moving k8s-ha between $44 and $101. A provider whose API
 * does not tell the two apart is priced on what it lists.
 */
function onOfferedTypes(Provider, pick) {
  if (!Provider._offeredTypes) return pick();
  const inStock = Provider._locationTypes;
  Provider._locationTypes = Provider._offeredTypes;
  try {
    return pick();
  } finally {
    Provider._locationTypes = inStock;
  }
}

/**
 * The line items of one environment of `mode` on `Provider`: each server
 * with its billed IPv4 and root volume, and per k8s cluster the ingress IP
 * and db volume (BILLED_LINES), at the location a new project pre-selects
 * and, for HA, its default standby partner, with each set's types as the
 * wizard resolves them, each priced by priceOf. Needs a loaded catalog
 * (fetchServerTypes, or seedCatalog in tests). `monthly` sums the unrounded
 * items and rounds to cents once, at the end; `est` is true when any item is
 * not a live price (`live` false: from the provider's docs).
 *
 * @param {object} Provider - a provider class
 * @param {string} mode - compose, compose-ha, k8s or k8s-ha
 * @returns {{monthly: number, est: boolean, locations: string[], items: Array<{site: string, location: string, item: string, monthly: number, live: boolean}>}}
 */
export function computeEnvBreakdown(Provider, mode) {
  if (!Provider.SUPPORTED_TIERS.includes(mode)) {
    throw new Error(`cost-grid: ${Provider.NAME} does not support ${mode}`);
  }
  const lines = BILLED_LINES[providerId(Provider)];
  const k8s = isK8sTier(mode);
  const ha = isHATier(mode);
  const roles = k8s ? ['master', 'db', 'worker'] : ['compose'];
  // The location the wizard pre-selects for this mode: for HA, ranked by
  // the pair it creates (cheapestDefaultRegion with `ha`).
  // HA: the pair the wizard creates by default (haDefaultPair): its standby
  // location, and both sides on one CPU class, the best both locations sell
  // (haRoleSets). The k8s-ha pilot-light standby places a master and a db.
  const { primary, pair, set } = onOfferedTypes(Provider, () => {
    const primary = cheapestDefaultRegion(Provider, roles, { ha });
    return {
      primary,
      pair: ha ? haDefaultPair(Provider, primary, roles) : null,
      set: ha ? null : cheapestRoleSet(Provider, primary, roles),
    };
  });
  if (!(ha ? pair : set)) {
    throw new Error(`cost-grid: ${Provider.NAME} ${mode} is not orderable in ${primary}`);
  }
  const sites = ha
    ? [
        ['primary', primary, pair.primary],
        ['standby', pair.standbyRegion, pair.standby],
      ]
    : [['primary', primary, set.types]];

  const items = [];
  const add = (site, location, item, price) => items.push({ site, location, item, ...price });
  for (const [site, location, types] of sites) {
    for (const [role, type] of Object.entries(types)) {
      add(
        site,
        location,
        `${role} server (${type})`,
        linePrice(Provider, `server:${type}`, location),
      );
      // A zero-priced IPv4 stays as a row: the doc prints it as included.
      add(site, location, `${role} public IPv4`, linePrice(Provider, 'ipv4', location));
      if (lines.rootVolumeGb > 0) {
        add(
          site,
          location,
          `${role} root volume`,
          linePrice(Provider, 'volume', location, lines.rootVolumeGb),
        );
      }
    }
    if (k8s) {
      if (lines.ingressIp)
        add(site, location, 'k8s ingress IP', linePrice(Provider, 'ingressIp', location));
      add(
        site,
        location,
        'database volume',
        linePrice(Provider, 'volume', location, lines.dbVolumeGb),
      );
    }
  }
  const total = items.reduce((sum, i) => sum + i.monthly, 0);
  return {
    monthly: Math.round(total * 100) / 100,
    est: items.some((i) => !i.live),
    locations: sites.map(([, location]) => location),
    items,
  };
}

/**
 * The monthly bill for one environment of `mode` on `Provider`
 * (computeEnvBreakdown without its items).
 *
 * @param {object} Provider - a provider class
 * @param {string} mode - compose, compose-ha, k8s or k8s-ha
 * @returns {{monthly: number, est: boolean, locations: string[]}}
 */
export function computeEnvMonthly(Provider, mode) {
  const { monthly, est, locations } = computeEnvBreakdown(Provider, mode);
  return { monthly, est, locations };
}

/**
 * One provider's grid row: its label, currency and every mode, unsupported
 * modes as 'unsupported'. Hetzner's label names the account's billing
 * currency, read with the catalog.
 *
 * @param {object} Provider
 */
export function providerEntry(Provider) {
  const id = providerId(Provider);
  const currency = currencySymbol(Provider);
  const code = accountCurrency(Provider);
  const label = id === 'hetzner' ? `Hetzner (${code} account)` : Provider.NAME;
  const rows = Object.fromEntries(
    MODES.map((mode) => [
      mode,
      Provider.SUPPORTED_TIERS.includes(mode) ? computeEnvMonthly(Provider, mode) : 'unsupported',
    ]),
  );
  return { id, label, currency, code, rows };
}

/**
 * The object storage base price per month for `Provider`'s account, at the
 * location a new compose project pre-selects (Vultr prices it by region):
 * `{monthly, est, text}`, where `text` is the price as the grid prints it.
 * A provider that bills it by use alone (BILLED_LINES `storageText`) is 0.
 */
export function storageFor(Provider) {
  const { storageText } = BILLED_LINES[providerId(Provider)];
  if (storageText) return { monthly: 0, est: false, text: storageText };
  const location = onOfferedTypes(Provider, () => cheapestDefaultRegion(Provider, ['compose']));
  const { monthly, live } = linePrice(Provider, 'objectStorage', location);
  return { monthly, est: !live, text: priced(currencySymbol(Provider), monthly, !live) };
}

function money(currency, monthly) {
  return Number.isInteger(monthly) ? `${currency}${monthly}` : `${currency}${monthly.toFixed(2)}`;
}

/** `money`, with ` est` after an estimate: a price no API states. */
function priced(currency, monthly, est) {
  return `${money(currency, monthly)}${est ? ' est' : ''}`;
}

const NAMES = {
  hetzner: 'Hetzner',
  digitalocean: 'DigitalOcean',
  vultr: 'Vultr',
  linode: 'Linode',
  scaleway: 'Scaleway',
};

/**
 * The section's markdown: the intro, what each mode runs, the grid, the
 * object storage line and the footnote. Pure.
 *
 * @param {{providers: Array<{id: string, label: string, currency: string, code: string, rows: Record<string, {monthly: number, est?: boolean, locations: string[]}|'unsupported'>}>, date: string, storage: Record<string, string>}} grid
 * @returns {string}
 */
export function renderCostGrid({ providers, date, storage }) {
  const cell = (provider, mode) => {
    const row = provider.rows[mode];
    if (!row || row === 'unsupported') return 'not yet';
    return `${priced(provider.currency, row.monthly, row.est)} (${row.locations.join(' + ')})`;
  };
  const gridRows = providers.map(
    (p) => `| ${p.label} | ${MODES.map((mode) => cell(p, mode)).join(' | ')} |`,
  );
  const storageParts = providers
    .filter((p) => storage[p.id])
    .map((p) => `${NAMES[p.id] ?? p.label} ${storage[p.id]}`);
  const hetzner = providers.find((p) => p.id === 'hetzner');

  const footnote = [
    `Prices and availability from each provider's API on ${date}, excluding VAT; a price marked est is from the provider's docs, because no API of theirs states it.`,
    `Each server has at least twice its measured peak RAM: compose servers start at ${ROLE_MIN_RAM_GB.compose} GB, or ${OBSERVABILITY_COMPOSE_MIN_RAM_GB} GB with the observability add-on, which these prices leave out.`,
    "Totals include billed public IPv4 (Hetzner, Scaleway), the k8s ingress IP and database volume, and Scaleway's 40 GB root volume.",
    "The region in a cell is where a new project deploys by default, the cheapest location on the provider's home continent; HA standbys sit in a second location on the same continent, and both sides of an HA pair run the same class of server whenever both locations sell one.",
    'Peak RAM was measured on Hetzner: compose without add-ons on 17 November 2026, k8s on 20 October 2026 with the observability add-on running, so a default k8s install uses less.',
  ];
  if (hetzner) {
    const { code } = hetzner;
    const other = code === 'EUR' ? 'USD' : 'EUR';
    footnote.push(
      `Hetzner bills this account in ${code}; ${other} accounts are billed in ${other}.`,
      "Hetzner's row is priced on cx23, its cheapest server that fits, whether or not it is in stock on the day: it comes and goes from stock in the EU. A new deploy picks it wherever it is in stock and the next type up where it is not, each side of an HA pair on its own, and the deploy wizard shows that price before anything is ordered.",
    );
  }

  return [
    'You pay your cloud provider directly, and vibecarbon starts every new project on the cheapest servers you can order today that fit the measured load. This is the monthly bill for one environment at those default sizes.',
    '',
    '**What each mode runs**',
    '',
    '| Mode | Servers | Peak RAM used per server |',
    '|---|---|---|',
    '| compose | 1 | 0.78 GB |',
    '| k8s | 3 (master, database, worker) | 1.49 GB master, 0.64 GB database, 1.05 GB worker |',
    '| k8s-ha | 5 (3 primary + 2 standby in a second location) | 1.56 GB master, 0.66 GB database |',
    '',
    '**Monthly cost per environment**',
    '',
    `| Provider | ${MODES.join(' | ')} |`,
    `|---|${MODES.map(() => '---').join('|')}|`,
    ...gridRows,
    '',
    `Plus object storage for backups and uploads, billed once per provider account and shared by every project on it: ${storageParts.join(', ')}.`,
    '',
    `<sub>${footnote.join(' ')}</sub>`,
  ].join('\n');
}

/** How the est bullet names each documented item. */
const DOC_ITEM_NAMES = {
  ipv4: 'public IPv4',
  volume: 'block volume',
  objectStorage: 'object storage',
  ingressIp: 'ingress IP',
};

const DNS_NAMES = {
  hetzner: 'Hetzner DNS',
  digitalocean: 'DigitalOcean DNS',
  vultr: 'Vultr DNS',
  linode: 'Linode DNS',
  scaleway: 'Scaleway Domains and DNS',
};

const MODE_SUMMARY = {
  compose: '1 server running every service with Docker Compose.',
  'compose-ha':
    '2 compose servers: a primary and a standby in a second location. Not offered in the deploy wizard today.',
  k8s: '3 servers (master, database, worker) running k3s, with a database volume.',
  'k8s-ha':
    '5 servers: the 3 of k8s plus a pilot-light standby (master and database) in a second location, each cluster with its own database volume.',
};

/**
 * One provider and mode's itemized table for the pricing section: every line
 * computeEnvBreakdown priced, then load balancer, DNS and object storage, and
 * the minimum the mode costs.
 */
function pricingTable(entry, mode) {
  const { currency } = entry;
  const row = entry.breakdown[mode];
  const amount = (n, est = false) => `${currency}${n.toFixed(2)}${est ? ' est' : ''}`;
  const lines = row.items.map(
    (i) =>
      `| ${i.site} | ${i.location} | ${i.item} | ${i.monthly === 0 ? 'included in the server' : amount(i.monthly, !i.live)} |`,
  );
  const storage = entry.storage;
  const minimum = amount(row.monthly + storage.monthly, row.est || storage.est);
  const failover = isHATier(mode) ? 'none; failover moves DNS to the standby' : 'none';
  lines.push(
    `| all | | Load balancer | ${amount(0)} (${failover}) |`,
    `| all | | DNS zone and records (${DNS_NAMES[entry.id]}) | ${amount(0)} |`,
    `| account | | Object storage (backups, uploads) | ${storage.text} |`,
  );
  return [
    `**${mode}**: ${minimum} a month (${row.locations.join(' + ')})`,
    '',
    '| Site | Location | Item | Monthly |',
    '|---|---|---|---|',
    ...lines,
    `| | | **Environment subtotal** | **${amount(row.monthly, row.est)}** |`,
    `| | | **Minimum with object storage** | **${minimum}** |`,
  ].join('\n');
}

/**
 * The pricing section (PRICING_DOC): a grid of the minimum monthly cost per provider and mode
 * (one environment plus the account's object storage), then each provider's
 * itemized tables. Pure.
 *
 * @param {{providers: Array<{id: string, label: string, currency: string, code: string, storage: ReturnType<typeof storageFor>, docPrices: Array<{item: string, url: string, checked: string, note?: string}>, breakdown: Record<string, ReturnType<typeof computeEnvBreakdown>|'unsupported'>}>, date: string}} doc
 * @returns {string}
 */
export function renderPricingDoc({ providers, date }) {
  const cell = (p, mode) => {
    const row = p.breakdown[mode];
    if (!row || row === 'unsupported') return 'not yet';
    const total = Math.round((row.monthly + p.storage.monthly) * 100) / 100;
    return priced(p.currency, total, row.est || p.storage.est);
  };
  const docSources = providers.flatMap((p) =>
    p.docPrices.map(
      (d) =>
        `${NAMES[p.id] ?? p.label} ${DOC_ITEM_NAMES[d.item] ?? d.item} ([docs](${d.url}), checked ${d.checked}${d.note ? `; ${d.note}` : ''})`,
    ),
  );
  const sections = providers.flatMap((p) => [
    `### ${NAMES[p.id] ?? p.label}`,
    '',
    `Billed in ${p.code}. Object storage: ${p.storage.text}, billed once per account and shared by every project on it.`,
    '',
    ...TIERS.filter((mode) => p.breakdown[mode] && p.breakdown[mode] !== 'unsupported').flatMap(
      (mode) => [pricingTable(p, mode), ''],
    ),
  ]);
  return [
    '<!-- Generated by `node scripts/cost-grid.js --pricing`; edit the script, not this section. -->',
    '',
    '## Itemized costs per provider',
    '',
    `You pay your cloud provider directly. This is the smallest monthly bill for one environment of each deploy mode, at the servers and locations a new project gets by default, priced from each provider's API on ${date}, excluding VAT.`,
    '',
    '### Deploy modes',
    '',
    '| Mode | What it runs |',
    '|---|---|',
    ...TIERS.map((mode) => `| ${mode} | ${MODE_SUMMARY[mode]} |`),
    '',
    '### Minimum monthly cost',
    '',
    'One environment plus the object storage account it backs up to.',
    '',
    `| Provider | ${TIERS.join(' | ')} |`,
    `|---|${TIERS.map(() => '---').join('|')}|`,
    ...providers.map((p) => `| ${p.label} | ${TIERS.map((mode) => cell(p, mode)).join(' | ')} |`),
    '',
    '**How the numbers are built**',
    '',
    `- **Servers:** the cheapest type that gives each server at least twice its measured peak RAM (compose at least ${ROLE_MIN_RAM_GB.compose} GB, ${OBSERVABILITY_COMPOSE_MIN_RAM_GB} GB with the observability add-on), in the cheapest location on the provider's home continent. HA pairs run the same CPU class on both sides when both locations sell one.`,
    '- **IPs:** one public IPv4 per server, billed separately on Hetzner and Scaleway and included in the server price elsewhere. k8s adds an ingress IP on Hetzner (floating IP) and Linode (reserved IP); DigitalOcean and Vultr point the domain at the master.',
    "- **Storage:** k8s keeps the database on a 10 GiB block volume per cluster. Scaleway bills each server's 40 GB root volume separately; the other providers include the disk in the server price. Object storage holds backups and uploads.",
    '- **Load balancers:** none. vibecarbon routes traffic with Traefik on the servers, and HA failover moves DNS records to the standby.',
    "- **DNS:** the provider's own DNS, at no charge. Cloudflare DNS is an option on its own free plan; its health checks need a paid Cloudflare plan, and deploys skip them without one.",
    "- **Not included:** traffic beyond each plan's included transfer, snapshots, a domain registration, and the tax your account pays.",
    `- **est:** a price no API of the provider states, read from its docs, and every total that includes one: ${docSources.join('; ')}.`,
    '',
    ...sections,
  ]
    .join('\n')
    .replace(/\n+$/, '\n');
}

/**
 * Where --pricing writes: the working analysis, which is not committed
 * (docs/research/ is gitignored), between `<!-- BEGIN:pricing -->` markers.
 */
export const PRICING_DOC = 'docs/research/2026-12-competitive-analysis.md';

/**
 * `readme` with the text between the `<!-- BEGIN:<name> -->` and
 * `<!-- END:<name> -->` markers replaced by `section`. Throws when the
 * markers are missing or out of order.
 */
export function replaceSection(readme, section, name = 'cost-grid') {
  const BEGIN = `<!-- BEGIN:${name} -->`;
  const END = `<!-- END:${name} -->`;
  const start = readme.indexOf(BEGIN);
  const end = readme.indexOf(END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`cost-grid: the file has no ${BEGIN} ... ${END} section`);
  }
  return `${readme.slice(0, start + BEGIN.length)}\n${section}\n${readme.slice(end)}`;
}

/** Today as the footnote writes it, e.g. `22 October 2026` (UTC). */
function today() {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date());
}

/**
 * Load every provider's live prices (fetchPrices) into `_livePrices`; the
 * per-user cache is never read. Writes notes (skipped providers) to `log`.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {(line: string) => void} log
 * @returns {Promise<object[]>} the loaded provider classes
 */
async function loadProviders(env, log) {
  const loaded = [];
  for (const id of PROVIDER_ORDER) {
    const Provider = PROVIDERS[id];
    const token = env[Provider.TOKEN_ENV];
    if (TOKEN_NEEDED.has(id) && !token) {
      log(`skipped ${id}: ${Provider.TOKEN_ENV} is not set`);
      continue;
    }
    Provider._livePrices = await Provider.fetchPrices(token);
    Provider._cachedPrices = null;
    if (!Provider._locationTypes) {
      throw new Error(`cost-grid: ${Provider.NAME}'s live catalog could not be read`);
    }
    loaded.push(Provider);
  }
  if (loaded.length === 0) throw new Error('cost-grid: no provider could be priced');
  return loaded;
}

/** Providers whose prices need a token: Vultr's for its object storage tiers. */
const TOKEN_NEEDED = new Set(['hetzner', 'digitalocean', 'vultr']);

/** The README section, from every provider's live catalog. */
export async function buildGrid(env, log) {
  const loaded = await loadProviders(env, log);
  const providers = loaded.map((Provider) => providerEntry(Provider));
  const storage = Object.fromEntries(
    loaded.map((Provider) => [providerId(Provider), storageFor(Provider).text]),
  );
  return renderCostGrid({ providers, date: today(), storage });
}

/**
 * One provider's pricing-section entry: providerEntry's label and currency,
 * every mode itemized (computeEnvBreakdown), its object storage, and the
 * documented prices (DOC_PRICES with source `docs`, in the account's
 * currency) the est bullet links.
 */
export function pricingEntry(Provider) {
  const { id, label, currency, code } = providerEntry(Provider);
  const breakdown = Object.fromEntries(
    TIERS.map((mode) => [
      mode,
      Provider.SUPPORTED_TIERS.includes(mode) ? computeEnvBreakdown(Provider, mode) : 'unsupported',
    ]),
  );
  const docPrices = Provider.DOC_PRICES.filter(
    (r) => r.source === 'docs' && r.currency === code,
  ).map(({ item, url, checked, note }) => ({ item, url, checked, ...(note ? { note } : {}) }));
  return { id, label, currency, code, breakdown, storage: storageFor(Provider), docPrices };
}

/** The pricing section, from every provider's live catalog. */
export async function buildPricing(env, log) {
  const loaded = await loadProviders(env, log);
  const providers = loaded.map((Provider) => pricingEntry(Provider));
  return renderPricingDoc({ providers, date: today() });
}

const USAGE = `Usage: node scripts/cost-grid.js [--write | --pricing]

Prints the README's cost-grid section, priced from each provider's live catalog.

  --write     replace the section in README.md
  --pricing   replace the pricing section in ${PRICING_DOC}, every mode itemized
  -h, --help  print this usage

Hetzner, DigitalOcean and Vultr need HETZNER_API_TOKEN, DIGITALOCEAN_API_TOKEN
and VULTR_API_TOKEN; without one, that provider is skipped with a note.`;

const KNOWN_ARGS = new Set(['--write', '--pricing', '--help', '-h']);

/** The CLI: print the section, or with --write replace it in README.md. */
export async function main(argv = process.argv.slice(2), env = process.env) {
  // Arguments first: a typo must not cost a catalog fetch, and --help reads
  // no token.
  const unknown = argv.find((arg) => !KNOWN_ARGS.has(arg));
  if (unknown) throw new Error(`cost-grid: unknown argument ${unknown}; run with --help`);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  if (argv.includes('--pricing')) {
    const doc = await buildPricing(env, (line) => console.error(line));
    const path = join(root, PRICING_DOC);
    writeFileSync(path, replaceSection(readFileSync(path, 'utf8'), doc, 'pricing'));
    console.error(`updated ${PRICING_DOC}`);
    return;
  }
  const section = await buildGrid(env, (line) => console.error(line));
  if (!argv.includes('--write')) {
    console.log(section);
    return;
  }
  const readmePath = join(root, 'README.md');
  writeFileSync(readmePath, replaceSection(readFileSync(readmePath, 'utf8'), section));
  console.error('updated README.md');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
