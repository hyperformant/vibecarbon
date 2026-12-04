/**
 * src/lib/price-cache.js: the per-user cache of each provider's last live
 * prices, and loadPrices, which reads it, reads the live prices and writes
 * them back. A failed live read shows the cached prices as estimates; a
 * cache that cannot be read is ignored, never a failure.
 */

import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadPrices,
  priceCachePath,
  readPriceCache,
  writePriceCache,
} from '../../../src/lib/price-cache.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { cheapestRoleSet, priceOf } from '../../../src/lib/sizing.js';
import { createTempDir } from '../../_shared/temp-dir.js';
import { seedCatalog } from '../helpers/catalog-fixtures.js';

const record = (item: string, amount: number, extra: Record<string, unknown> = {}) => ({
  item,
  amount,
  currency: 'USD',
  unit: 'month',
  location: null,
  source: 'api',
  url: 'https://api.example.test/prices',
  checked: '2026-11-01',
  ...extra,
});

let home: string;
beforeEach(() => {
  home = createTempDir('price-cache-');
});

describe('the cache file', () => {
  it('round-trips, private to the user', () => {
    const records = [record('ipv4', 0.6, { location: 'nbg1' }), record('server:cpx22', 9.49)];
    writePriceCache(
      'hetzner',
      { records, currency: 'USD', fetchedAt: '2026-11-01T10:00:00Z' },
      home,
    );
    expect(readPriceCache('hetzner', home)).toEqual({
      records,
      currency: 'USD',
      fetchedAt: '2026-11-01T10:00:00Z',
    });
    const path = priceCachePath('hetzner', home);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(`${home}/prices`).mode & 0o777).toBe(0o700);
  });

  it('a missing, corrupt or foreign file is no cache, and a record that is not a price is dropped', () => {
    expect(readPriceCache('hetzner', home)).toBeNull();
    writePriceCache('hetzner', { records: [], currency: 'USD', fetchedAt: 'x' }, home);
    const path = priceCachePath('hetzner', home);
    for (const text of ['{not json', '"a string"', '{"records": "no"}', 'null']) {
      writeFileSync(path, text);
      expect(readPriceCache('hetzner', home), text).toBeNull();
    }
    writeFileSync(
      path,
      JSON.stringify({ records: [record('ipv4', 0.6), record('volume', 0), 'junk', null] }),
    );
    expect(readPriceCache('hetzner', home)).toEqual({
      records: [record('ipv4', 0.6)],
      currency: null,
      fetchedAt: null,
    });
  });
});

describe('loadPrices', () => {
  // biome-ignore lint/suspicious/noExplicitAny: the price statics loadPrices sets
  const H = HetznerProvider as any;
  let restore: () => void;
  afterEach(() => {
    restore?.();
    vi.restoreAllMocks();
  });

  it('a live read becomes this run’s prices and replaces the cache', async () => {
    restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner');
    const live = [record('server:cpx22', 22.99, { location: 'nbg1' }), record('ipv4', 0.6)];
    vi.spyOn(HetznerProvider, 'fetchPrices').mockResolvedValue(live);
    await loadPrices(HetznerProvider, 'tok', { id: 'hetzner', home });
    expect(H._livePrices).toEqual(live);
    const cached = readPriceCache('hetzner', home);
    expect(cached?.records).toEqual(live);
    expect(cached?.currency).toBe('USD');
    expect(Date.parse(String(cached?.fetchedAt))).not.toBeNaN();
  });

  it('a failed live read shows the cached prices, as estimates, in the currency they were read in', async () => {
    restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner', { pricing: null });
    H._currency = null;
    writePriceCache(
      'hetzner',
      {
        records: [
          record('server:cpx22', 20, { currency: 'EUR' }),
          record('ipv4', 0.5, { currency: 'EUR' }),
        ],
        currency: 'EUR',
        fetchedAt: '2026-11-01T10:00:00Z',
      },
      home,
    );
    vi.spyOn(HetznerProvider, 'fetchPrices').mockRejectedValue(new Error('offline'));
    await loadPrices(HetznerProvider, 'tok', { id: 'hetzner', home });
    expect(H._livePrices).toBeNull();
    expect(H._cachedPricesAt).toBe('2026-11-01T10:00:00Z');
    expect(H._currency).toBe('€');
    expect(priceOf(HetznerProvider, 'ipv4', 'nbg1')).toMatchObject({
      monthly: 0.5,
      live: false,
      asOf: '2026-11-01',
      source: 'api',
    });
    // The cache is kept for the next run: a failed read never overwrites it.
    expect(readPriceCache('hetzner', home)?.records).toHaveLength(2);
  });

  it('a cache that cannot be written never fails the run', async () => {
    restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner');
    // A file where the prices directory belongs.
    writeFileSync(`${home}/prices`, 'not a directory');
    vi.spyOn(HetznerProvider, 'fetchPrices').mockResolvedValue([record('ipv4', 0.6)]);
    await expect(
      loadPrices(HetznerProvider, 'tok', { id: 'hetzner', home }),
    ).resolves.toBeUndefined();
    expect(H._livePrices).toEqual([record('ipv4', 0.6)]);
    expect(readFileSync(`${home}/prices`, 'utf8')).toBe('not a directory');
  });

  it('a cache never changes which type is picked, only what it costs', async () => {
    restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner');
    const before = cheapestRoleSet(HetznerProvider, 'nbg1', ['compose']);
    // A cache that prices cx23 far below cpx12; the live ranking ignores it.
    H._cachedPrices = [record('server:cx23', 1, { location: 'nbg1' })];
    expect(cheapestRoleSet(HetznerProvider, 'nbg1', ['compose'])?.types).toEqual(before?.types);
  });
});
