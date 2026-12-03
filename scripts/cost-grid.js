#!/usr/bin/env node
/**
 * The README's "What it costs to run" grid: the monthly bill for one
 * environment, per provider and deploy mode, at the sizes and locations a new
 * project gets by default.
 *
 * Usage:
 *   node scripts/cost-grid.js          print the section's markdown
 *   node scripts/cost-grid.js --write  replace README.md's cost-grid section
 *   node scripts/cost-grid.js --pricing  replace PRICING_DOC's pricing section, every mode itemized
 *   node scripts/cost-grid.js --help   print the usage
 *
 * Reads each provider's live catalog with read-only GETs (fetchServerTypes,
 * plus Hetzner's /v1/pricing for the floating IP and volume prices). Hetzner
 * and DigitalOcean need their token in the environment (HETZNER_API_TOKEN,
 * DIGITALOCEAN_API_TOKEN) and are skipped with a one-line note without it;
 * the Vultr, Linode and Scaleway catalogs are public.
 *
 * Every location comes from the functions the deploy wizard uses
 * (cheapestDefaultRegion for the primary, getDefaultStandbyRegion for an HA
 * standby), and an HA pair's sizes from its common-class picker
 * (haDefaultPair over haRoleSets), so the grid always shows what a new
 * customer is offered.
 * Refresh it with --write before a release that changes default sizes.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isHATier, isK8sTier, OFFERED_TIERS, TIERS } from '../src/lib/deploy/tier-registry.js';
import { PROVIDERS } from '../src/lib/providers/index.js';
import {
  catalogPrice,
  cheapestDefaultRegion,
  cheapestRoleSet,
  formatMonthly,
  haDefaultPair,
  ipv4MonthlyAt,
} from '../src/lib/sizing.js';

/** Deploy modes, in grid column order: the offered ones (compose-ha still prices, see computeEnvMonthly). */
export const MODES = OFFERED_TIERS;

/** Providers, in grid row order. */
export const PROVIDER_ORDER = ['hetzner', 'digitalocean', 'vultr', 'linode', 'scaleway'];

/**
 * Billing extras beyond servers and their billed IPv4 (which the providers
 * state, ipv4MonthlyAt), declared once here with where each price was read.
 * Hetzner's floating IP and volume prices are read live from /v1/pricing when
 * the token is present (parseHetznerExtras); these values are the fallback.
 * What each environment bills: the README's "What it costs to run" section,
 * which this script writes.
 */
export const BILLING_EXTRAS = {
  hetzner: {
    // The k8s ingress floating IPv4, one per cluster.
    floatingIp: {
      monthly: 3.5,
      source: 'https://api.hetzner.cloud/v1/pricing',
      checked: '2026-10-22',
    },
    // The db PVC (10Gi on hcloud-volumes) bills as an 11 GB volume, one per cluster.
    volume: {
      perGbMonthly: 0.0767,
      gb: 11,
      source: 'https://api.hetzner.cloud/v1/pricing',
      checked: '2026-10-22',
    },
    // Base price, by the account's billing currency.
    objectStorage: {
      byCurrency: { USD: 7.99, EUR: 6.49 },
      source: 'https://www.hetzner.com/storage/object-storage',
      checked: '2026-10-22',
    },
  },
  digitalocean: {
    // The db PVC, 10 GiB on do-block-storage, one per cluster. No ingress
    // IP: a DigitalOcean cluster's domain points at its master's own address
    // (its billed IPv4 is the server's, which computeEnvBreakdown already counts).
    volume: {
      perGbMonthly: 0.1,
      gb: 10,
      source: 'https://docs.digitalocean.com/products/volumes/details/pricing/',
      checked: '2026-10-22',
    },
    objectStorage: {
      text: '$5',
      monthly: 5,
      source: 'https://docs.digitalocean.com/products/spaces/details/pricing/',
      checked: '2026-10-22',
    },
  },
  vultr: {
    // No ingress IP, as on DigitalOcean: a Vultr cluster's domain points at
    // its master's own address (its billed IPv4 is the server's, which
    // computeEnvBreakdown already counts).
    // The db PVC, 10Gi on NVMe block storage (vultr-block-storage-vibecarbon,
    // which Vultr sells from 10 GB), one per cluster. $1 per 10 GB a month is
    // the price the plan states, not yet read from this page: it refused
    // every automated read (HTTP 403) on 2026-11-25 and 2026-11-26.
    volume: {
      perGbMonthly: 0.1,
      gb: 10,
      source: 'https://www.vultr.com/products/block-storage/',
      checked: '2026-11-26',
      verified: false,
      note: 'www.vultr.com refused automated reads (403) on 2026-11-25 and 2026-11-26; $1 per 10 GB not yet read from this page',
    },
    objectStorage: {
      text: '$18',
      monthly: 18,
      source: 'https://api.vultr.com/v2/object-storage/tiers',
      checked: '2026-10-22',
    },
  },
  linode: {
    // The db PVC, 10Gi on Linode Block Storage, which bills it as 10 GB; one per cluster.
    volume: {
      perGbMonthly: 0.1,
      gb: 10,
      source: 'https://www.akamai.com/cloud/pricing/block-storage',
      checked: '2026-11-07',
    },
    // The ingress reserved IP, one per cluster. It bills by the hour with no
    // monthly cap, assigned or not (changelog of 1 July 2026). The rate is
    // the documented response of GET /networking/reserved/ips/types; the
    // pricing pages do not list it.
    reservedIp: {
      perHour: 0.0068,
      hoursPerMonth: 730,
      source: 'https://techdocs.akamai.com/linode-api/reference/get-reserved-ip-types',
      checked: '2026-11-07',
    },
    objectStorage: {
      text: '$5',
      monthly: 5,
      source: 'https://api.linode.com/v4/object-storage/types',
      checked: '2026-10-22',
    },
  },
  scaleway: {
    // Both volumes are Block Storage (SBS) at 5,000 IOPS, so both bill as
    // the product catalog's "Volume Low Latency 5K"
    // (/storage/block/volume-low-latency-5k/<zone>): €0.000129999 per GB,
    // billed by the hour, the same in all four zones on 2026-12-01. Neither
    // asks for an IOPS class. The root volume is an `sbs_volume` with no
    // IOPS (the compose and k8s programs, createServer), which Scaleway
    // creates at 5,000 IOPS; the db PVC is on scaleway-block-vibecarbon,
    // a StorageClass with no parameters, which the CSI driver (v0.3.6)
    // leaves to the Block API's default, 5,000 IOPS. The catalog's other
    // 5K entry, "Volume SSD" (volume-bssd), is the Instance API's legacy
    // b_ssd type, which vibecarbon never creates.
    //
    // The 40 GB root volume every server boots from.
    rootVolume: {
      perGbHour: 0.000129999,
      gb: 40,
      hoursPerMonth: 730,
      source:
        'https://api.scaleway.com/product-catalog/v2alpha1/public-catalog/products?product_types=block_storage&zone=fr-par-1',
      checked: '2026-12-01',
      // The SKU follows from the volume's type and IOPS; no invoice shows it yet.
      verified: false,
      note: 'Volume Low Latency 5K, the SKU of an SBS volume at the default 5,000 IOPS; not yet confirmed on an invoice',
    },
    // The db PVC, 10Gi, one per cluster. 10Gi is 10.74 GB.
    volume: {
      perGbHour: 0.000129999,
      gb: 11,
      hoursPerMonth: 730,
      source:
        'https://api.scaleway.com/product-catalog/v2alpha1/public-catalog/products?product_types=block_storage&zone=fr-par-1',
      checked: '2026-12-01',
      verified: false,
      note: 'the 10Gi db volume is 10.74 GB, billed as 11 if the API rounds up to whole GB; Volume Low Latency 5K, as the root volume, not yet confirmed on an invoice',
    },
    objectStorage: {
      text: 'usage-based (cents at this size)',
      // Billed per GB stored; a new project's backups and uploads come to cents.
      monthly: 0,
      source: 'https://www.scaleway.com/en/pricing/storage/',
      checked: '2026-10-20',
    },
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

/** `$` as USD, `€` as EUR, any other symbol as the code it carries. */
function currencyCode(symbol) {
  return { $: 'USD', '€': 'EUR' }[symbol] ?? symbol.trim();
}

/**
 * The Hetzner floating IP and volume prices from a `/v1/pricing` body. Either
 * is null when the body does not state it, and the declared table stands. A
 * price that is not one (catalogPrice: zero or negative too) counts as not
 * stated, so a broken answer never prices the extra at nothing.
 *
 * @param {unknown} payload
 * @returns {{floatingIpMonthly: Record<string, number>|null, volumePerGbMonthly: number|null}}
 */
export function parseHetznerExtras(payload) {
  const pricing = payload && typeof payload === 'object' ? payload.pricing : null;
  const ipv4 = Array.isArray(pricing?.floating_ips)
    ? pricing.floating_ips.find((ip) => ip?.type === 'ipv4')
    : null;
  let floatingIpMonthly = null;
  for (const entry of ipv4?.prices ?? []) {
    const monthly = catalogPrice(entry?.price_monthly?.net);
    if (!entry?.location || monthly === null) continue;
    floatingIpMonthly = { ...floatingIpMonthly, [entry.location]: monthly };
  }
  return {
    floatingIpMonthly,
    volumePerGbMonthly: catalogPrice(pricing?.volume?.price_per_gb_month?.net),
  };
}

/**
 * The extras `computeEnvBreakdown` adds for `Provider`, one price each: per
 * k8s cluster an ingress IP (where the provider gives one; 0 where the domain
 * points at the master) and the db volume, and per server a root volume (0
 * where the server price includes its disk). `live` is what
 * parseHetznerExtras read, where it read anything.
 *
 * @param {object} Provider
 * @param {{floatingIpMonthly?: Record<string, number>|null, volumePerGbMonthly?: number|null}} [live]
 * @returns {{ingressIp: (location: string) => number, dbVolume: number, rootVolume: number}}
 */
export function extrasFor(Provider, live = {}) {
  const id = providerId(Provider);
  const table = BILLING_EXTRAS[id] ?? {};
  const none = { ingressIp: () => 0, dbVolume: 0, rootVolume: 0 };
  if (id === 'hetzner') {
    const perGb = live.volumePerGbMonthly ?? table.volume.perGbMonthly;
    return {
      ...none,
      ingressIp: (location) => live.floatingIpMonthly?.[location] ?? table.floatingIp.monthly,
      dbVolume: perGb * table.volume.gb,
    };
  }
  // No ingress IP (K8S_FLOATING_IP false), only the db volume: DigitalOcean and Vultr.
  if (id === 'digitalocean' || id === 'vultr') {
    return { ...none, dbVolume: table.volume.perGbMonthly * table.volume.gb };
  }
  // A reserved ingress IP billed by the hour, and the db volume: Linode.
  if (table.reservedIp && table.volume) {
    const ip = table.reservedIp;
    return {
      ...none,
      ingressIp: () => ip.perHour * ip.hoursPerMonth,
      dbVolume: table.volume.perGbMonthly * table.volume.gb,
    };
  }
  if (id === 'scaleway') {
    const { rootVolume: root, volume } = table;
    return {
      ...none,
      dbVolume: volume.perGbHour * volume.gb * volume.hoursPerMonth,
      rootVolume: root.perGbHour * root.gb * root.hoursPerMonth,
    };
  }
  return none;
}

/**
 * The line items of one environment of `mode` on `Provider`: each server
 * with its billed IPv4 and root volume, and per k8s cluster the ingress IP
 * and db volume, at the location a new project pre-selects and, for HA, its
 * default standby partner, with each set's types as the wizard resolves
 * them. Needs a loaded catalog (fetchServerTypes, or seedCatalog in tests).
 * `monthly` sums the unrounded items and rounds to cents once, at the end.
 *
 * @param {object} Provider - a provider class
 * @param {string} mode - compose, compose-ha, k8s or k8s-ha
 * @param {ReturnType<typeof extrasFor>} [extras]
 * @returns {{monthly: number, locations: string[], items: Array<{site: string, location: string, item: string, monthly: number}>}}
 */
export function computeEnvBreakdown(Provider, mode, extras = extrasFor(Provider)) {
  if (!Provider.SUPPORTED_TIERS.includes(mode)) {
    throw new Error(`cost-grid: ${Provider.NAME} does not support ${mode}`);
  }
  const k8s = isK8sTier(mode);
  const ha = isHATier(mode);
  const roles = k8s ? ['master', 'db', 'worker'] : ['compose'];
  // The location the wizard pre-selects for this mode: for HA, ranked by
  // the pair it creates (cheapestDefaultRegion with `ha`).
  const primary = cheapestDefaultRegion(Provider, roles, { ha });
  // HA: the pair the wizard creates by default (haDefaultPair): its standby
  // location, and both sides on one CPU class, the best both locations sell
  // (haRoleSets). The k8s-ha pilot-light standby places a master and a db.
  const pair = ha ? haDefaultPair(Provider, primary, roles) : null;
  const set = ha ? null : cheapestRoleSet(Provider, primary, roles);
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
  // A zero-priced IPv4 stays as a row (the doc prints it as included); a
  // zero root volume or ingress IP is one the provider does not bill.
  const add = (site, location, item, monthly, keepZero = false) => {
    if (monthly > 0 || keepZero) items.push({ site, location, item, monthly });
  };
  for (const [site, location, types] of sites) {
    const ipv4 = ipv4MonthlyAt(Provider, location);
    for (const [role, type] of Object.entries(types)) {
      const price = Provider.priceFor(type, location);
      if (price === null || ipv4 === null) {
        throw new Error(
          `cost-grid: ${Provider.NAME} ${mode} has no price for ${type} in ${location}`,
        );
      }
      add(site, location, `${role} server (${type})`, price);
      add(site, location, `${role} public IPv4`, ipv4, true);
      add(site, location, `${role} root volume`, extras.rootVolume);
    }
    if (k8s) {
      add(site, location, 'k8s ingress IP', extras.ingressIp(location));
      add(site, location, 'database volume', extras.dbVolume);
    }
  }
  const total = items.reduce((sum, i) => sum + i.monthly, 0);
  return {
    monthly: Math.round(total * 100) / 100,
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
 * @param {ReturnType<typeof extrasFor>} [extras]
 * @returns {{monthly: number, locations: string[]}}
 */
export function computeEnvMonthly(Provider, mode, extras = extrasFor(Provider)) {
  const { monthly, locations } = computeEnvBreakdown(Provider, mode, extras);
  return { monthly, locations };
}

/**
 * One provider's grid row: its label, currency and every mode, unsupported
 * modes as 'unsupported'. Hetzner's label names the account's billing
 * currency, read with the catalog.
 *
 * @param {object} Provider
 * @param {ReturnType<typeof extrasFor>} [extras]
 */
export function providerEntry(Provider, extras = extrasFor(Provider)) {
  const id = providerId(Provider);
  const currency = currencySymbol(Provider);
  const label = id === 'hetzner' ? `Hetzner (${currencyCode(currency)} account)` : Provider.NAME;
  const rows = Object.fromEntries(
    MODES.map((mode) => [
      mode,
      Provider.SUPPORTED_TIERS.includes(mode)
        ? computeEnvMonthly(Provider, mode, extras)
        : 'unsupported',
    ]),
  );
  return { id, label, currency, rows };
}

/**
 * The object storage price for `Provider`'s line under the grid. Hetzner's is
 * in the account's billing currency, with the other currency's price beside it.
 */
export function storageLine(Provider) {
  const id = providerId(Provider);
  const table = BILLING_EXTRAS[id].objectStorage;
  if (id !== 'hetzner') return table.text;
  const code = currencyCode(currencySymbol(Provider));
  const { USD, EUR } = table.byCurrency;
  if (code === 'EUR')
    return `€${EUR.toFixed(2)} (this EUR account; $${USD.toFixed(2)} on USD accounts)`;
  return `$${USD.toFixed(2)} (this USD account; €${EUR.toFixed(2)} on EUR accounts)`;
}

/** The object storage base price per month for `Provider`, in the account's currency. */
export function storageMonthly(Provider) {
  const id = providerId(Provider);
  const table = BILLING_EXTRAS[id].objectStorage;
  if (id !== 'hetzner') return table.monthly;
  return table.byCurrency[currencyCode(currencySymbol(Provider))] ?? table.byCurrency.USD;
}

function money(currency, monthly) {
  return Number.isInteger(monthly) ? `${currency}${monthly}` : `${currency}${monthly.toFixed(2)}`;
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
 * @param {{providers: Array<{id: string, label: string, currency: string, rows: Record<string, {monthly: number, locations: string[]}|'unsupported'>}>, date: string, storage: Record<string, string>}} grid
 * @returns {string}
 */
export function renderCostGrid({ providers, date, storage }) {
  const cell = (provider, mode) => {
    const row = provider.rows[mode];
    if (!row || row === 'unsupported') return 'not yet';
    return `${money(provider.currency, row.monthly)} (${row.locations.join(' + ')})`;
  };
  const gridRows = providers.map(
    (p) => `| ${p.label} | ${MODES.map((mode) => cell(p, mode)).join(' | ')} |`,
  );
  const storageParts = providers
    .filter((p) => storage[p.id])
    .map((p) => `${NAMES[p.id] ?? p.label} ${storage[p.id]}`);
  const hetzner = providers.find((p) => p.id === 'hetzner');

  const footnote = [
    `Prices and availability from each provider's API on ${date}, excluding VAT.`,
    'Each server has at least twice its measured peak RAM: compose servers start at 2 GB, or 4 GB with the observability add-on, which these prices leave out.',
    "Totals include billed public IPv4 (Hetzner, Scaleway), the k8s ingress IP and database volume, and Scaleway's 40 GB root volume.",
    "The region in a cell is where a new project deploys by default, the cheapest location on the provider's home continent; HA standbys sit in a second location on the same continent, and both sides of an HA pair run the same class of server whenever both locations sell one.",
    'Peak RAM was measured on Hetzner: compose without add-ons on 17 November 2026, k8s on 20 October 2026 with the observability add-on running, so a default k8s install uses less.',
  ];
  if (hetzner) {
    const code = currencyCode(hetzner.currency);
    const other = code === 'EUR' ? 'USD' : 'EUR';
    footnote.push(
      `Hetzner bills this account in ${code}; ${other} accounts are billed in ${other}.`,
      "Hetzner's cheaper cx23 comes and goes from stock in the EU, and new deploys pick it automatically when it is in stock.",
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
  const amount = (n) => (n === 0 ? `${currency}0.00` : `${currency}${n.toFixed(2)}`);
  const lines = row.items.map(
    (i) =>
      `| ${i.site} | ${i.location} | ${i.item} | ${i.monthly === 0 ? 'included in the server' : amount(i.monthly)} |`,
  );
  const failover = isHATier(mode) ? 'none; failover moves DNS to the standby' : 'none';
  lines.push(
    `| all | | Load balancer | ${amount(0)} (${failover}) |`,
    `| all | | DNS zone and records (${DNS_NAMES[entry.id]}) | ${amount(0)} |`,
    `| account | | Object storage (backups, uploads) | ${entry.storageMonthly === 0 ? entry.storageText : amount(entry.storageMonthly)} |`,
  );
  return [
    `**${mode}**: ${amount(row.monthly + entry.storageMonthly)} a month (${row.locations.join(' + ')})`,
    '',
    '| Site | Location | Item | Monthly |',
    '|---|---|---|---|',
    ...lines,
    `| | | **Environment subtotal** | **${amount(row.monthly)}** |`,
    `| | | **Minimum with object storage** | **${amount(row.monthly + entry.storageMonthly)}** |`,
  ].join('\n');
}

/**
 * The pricing section (PRICING_DOC): a grid of the minimum monthly cost per provider and mode
 * (one environment plus the account's object storage), then each provider's
 * itemized tables. Pure.
 *
 * @param {{providers: Array<{id: string, label: string, currency: string, storageMonthly: number, storageText: string, breakdown: Record<string, ReturnType<typeof computeEnvBreakdown>|'unsupported'>}>, date: string}} doc
 * @returns {string}
 */
export function renderPricingDoc({ providers, date }) {
  const cell = (p, mode) => {
    const row = p.breakdown[mode];
    if (!row || row === 'unsupported') return 'not yet';
    return `${money(p.currency, Math.round((row.monthly + p.storageMonthly) * 100) / 100)}`;
  };
  const sections = providers.flatMap((p) => [
    `### ${NAMES[p.id] ?? p.label}`,
    '',
    `Billed in ${currencyCode(p.currency)}. Object storage: ${p.storageText}, billed once per account and shared by every project on it.`,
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
    "- **Servers:** the cheapest type that gives each server at least twice its measured peak RAM (compose never below 4 GB), in the cheapest location on the provider's home continent. HA pairs run the same CPU class on both sides when both locations sell one.",
    '- **IPs:** one public IPv4 per server, billed separately on Hetzner and Scaleway and included in the server price elsewhere. k8s adds an ingress IP on Hetzner (floating IP) and Linode (reserved IP); DigitalOcean and Vultr point the domain at the master.',
    "- **Storage:** k8s keeps the database on a 10 GiB block volume per cluster. Scaleway bills each server's 40 GB root volume separately; the other providers include the disk in the server price. Object storage holds backups and uploads.",
    '- **Load balancers:** none. vibecarbon routes traffic with Traefik on the servers, and HA failover moves DNS records to the standby.',
    "- **DNS:** the provider's own DNS, at no charge. Cloudflare DNS is an option on its own free plan; its health checks need a paid Cloudflare plan, and deploys skip them without one.",
    "- **Not included:** traffic beyond each plan's included transfer, snapshots, a domain registration, and the tax your account pays.",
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

/** Read Hetzner's /v1/pricing for the extras; null fields when it can't be read. */
async function fetchHetznerExtras(Provider, token) {
  try {
    const response = await fetch(`${Provider.API_BASE}/pricing`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return parseHetznerExtras(response.ok ? await response.json() : null);
  } catch {
    return parseHetznerExtras(null);
  }
}

/**
 * Load every provider's live catalog: each loaded provider with its extras.
 * Writes notes (skipped providers, fallbacks) to `log`.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {(line: string) => void} log
 */
async function loadProviders(env, log) {
  const loaded = [];
  for (const id of PROVIDER_ORDER) {
    const Provider = PROVIDERS[id];
    const token = env[Provider.TOKEN_ENV];
    const needsToken = id === 'hetzner' || id === 'digitalocean';
    if (needsToken && !token) {
      log(`skipped ${id}: ${Provider.TOKEN_ENV} is not set`);
      continue;
    }
    if (!(await Provider.fetchServerTypes(token))) {
      throw new Error(`cost-grid: ${Provider.NAME}'s live catalog could not be read`);
    }
    let extras = extrasFor(Provider);
    if (id === 'hetzner') {
      const live = await fetchHetznerExtras(Provider, token);
      if (live.floatingIpMonthly === null || live.volumePerGbMonthly === null) {
        log(
          `hetzner: /v1/pricing gave no floating IP or volume price; using the table checked ${BILLING_EXTRAS.hetzner.volume.checked}`,
        );
      }
      extras = extrasFor(Provider, live);
    }
    loaded.push({ Provider, extras });
  }
  if (loaded.length === 0) throw new Error('cost-grid: no provider could be priced');
  return loaded;
}

/** The README section, from every provider's live catalog. */
export async function buildGrid(env, log) {
  const loaded = await loadProviders(env, log);
  const providers = loaded.map(({ Provider, extras }) => providerEntry(Provider, extras));
  const storage = Object.fromEntries(
    loaded.map(({ Provider }) => [providerId(Provider), storageLine(Provider)]),
  );
  return renderCostGrid({ providers, date: today(), storage });
}

/**
 * One provider's pricing-section entry: providerEntry's label and currency,
 * every mode itemized (computeEnvBreakdown), and its object storage.
 */
export function pricingEntry(Provider, extras = extrasFor(Provider)) {
  const { id, label, currency } = providerEntry(Provider, extras);
  const breakdown = Object.fromEntries(
    TIERS.map((mode) => [
      mode,
      Provider.SUPPORTED_TIERS.includes(mode)
        ? computeEnvBreakdown(Provider, mode, extras)
        : 'unsupported',
    ]),
  );
  return {
    id,
    label,
    currency,
    breakdown,
    storageMonthly: storageMonthly(Provider),
    storageText: storageLine(Provider),
  };
}

/** The pricing section, from every provider's live catalog. */
export async function buildPricing(env, log) {
  const loaded = await loadProviders(env, log);
  const providers = loaded.map(({ Provider, extras }) => pricingEntry(Provider, extras));
  return renderPricingDoc({ providers, date: today() });
}

const USAGE = `Usage: node scripts/cost-grid.js [--write | --pricing]

Prints the README's cost-grid section, priced from each provider's live catalog.

  --write     replace the section in README.md
  --pricing   replace the pricing section in ${PRICING_DOC}, every mode itemized
  -h, --help  print this usage

Hetzner and DigitalOcean need HETZNER_API_TOKEN and DIGITALOCEAN_API_TOKEN;
without one, that provider is skipped with a note.`;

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
