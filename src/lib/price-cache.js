/**
 * The per-user cache of each provider's last live prices, and the one call
 * that loads a provider's prices for a run (loadPrices).
 *
 * Every price the CLI shows comes from the provider's API, read with the
 * user's own token (fetchPrices), except the few no API states (DOC_PRICES).
 * A run whose read fails, or that has no network, still shows prices: the
 * last live read, saved here as `<vibecarbonHome>/prices/<provider>.json`
 * (0600, in a 0700 directory), which src/lib/sizing.js priceOf uses after
 * this run's live prices and marks as estimates. A cache that cannot be
 * read or written never fails a deploy: it is ignored, with a line on
 * stderr under DEBUG.
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROVIDERS } from './providers/index.js';
import { accountCurrency, currencySymbol, recordMonthly } from './sizing.js';
import { vibecarbonHome } from './vibecarbon-home.js';

/** Where `id`'s cached prices live. */
export function priceCachePath(id, home = vibecarbonHome()) {
  return join(home, 'prices', `${id}.json`);
}

function debug(message) {
  if (process.env.DEBUG) process.stderr.write(`price cache: ${message}\n`);
}

/**
 * Write `id`'s cache whole: the records, their currency (ISO code) and
 * when they were read. Throws on a write error; loadPrices catches it.
 *
 * @param {string} id - provider id, e.g. `hetzner`
 * @param {{records: object[], currency: string|null, fetchedAt: string}} cache
 * @param {string} [home]
 */
export function writePriceCache(id, { records, currency, fetchedAt }, home = vibecarbonHome()) {
  const path = priceCachePath(id, home);
  mkdirSync(join(home, 'prices'), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify({ fetchedAt, currency, records }, null, 2)}\n`, {
    mode: 0o600,
  });
  chmodSync(path, 0o600);
}

/**
 * `id`'s cache, or null when there is none or it is not one (unreadable, not
 * JSON, no records). Records that are not prices (recordMonthly) are dropped.
 *
 * @param {string} id
 * @param {string} [home]
 * @returns {{records: object[], currency: string|null, fetchedAt: string|null}|null}
 */
export function readPriceCache(id, home = vibecarbonHome()) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(priceCachePath(id, home), 'utf8'));
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
      debug(`ignored ${id}: ${/** @type {Error} */ (err).message}`);
    }
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.records)) {
    debug(`ignored ${id}: not a price cache`);
    return null;
  }
  const records = parsed.records.filter(
    (r) => r && typeof r === 'object' && typeof r.item === 'string' && recordMonthly(r) !== null,
  );
  return {
    records,
    currency: typeof parsed.currency === 'string' ? parsed.currency : null,
    fetchedAt: typeof parsed.fetchedAt === 'string' ? parsed.fetchedAt : null,
  };
}

/** The registry id of `Provider`, or null for a class that is not registered. */
function providerId(Provider) {
  return Object.entries(PROVIDERS).find(([, P]) => P === Provider)?.[0] ?? null;
}

/**
 * Load `Provider`'s prices for this run: its cache first (`_cachedPrices`,
 * `_cachedPricesAt`), then a live read (fetchPrices, which also loads the
 * catalog) into `_livePrices`, which then replaces the cache. Never throws.
 * When the live read could not say the account's currency (Hetzner without
 * `/v1/pricing`), the cache's currency is taken, so the cached prices print
 * in the currency they were read in.
 *
 * @param {object} Provider - a provider class
 * @param {string} [apiToken]
 * @param {{id?: string|null, home?: string}} [options]
 * @returns {Promise<void>}
 */
export async function loadPrices(Provider, apiToken, { id = providerId(Provider), home } = {}) {
  const cached = id ? readPriceCache(id, home) : null;
  Provider._cachedPrices = cached?.records ?? null;
  Provider._cachedPricesAt = cached?.fetchedAt ?? null;
  let records = [];
  try {
    records = await Provider.fetchPrices(apiToken);
  } catch (err) {
    debug(`${id} live read failed: ${/** @type {Error} */ (err).message}`);
  }
  Provider._livePrices = records.length > 0 ? records : null;
  if (!Provider._currency && cached?.currency && records.length === 0) {
    Provider._currency = currencySymbol(cached.currency);
  }
  if (!id || records.length === 0) return;
  try {
    writePriceCache(
      id,
      { records, currency: accountCurrency(Provider), fetchedAt: new Date().toISOString() },
      home,
    );
  } catch (err) {
    debug(`${id} not written: ${/** @type {Error} */ (err).message}`);
  }
}
