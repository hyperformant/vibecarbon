/**
 * Each provider's fetchPrices: every price its APIs state, as price records
 * (src/lib/sizing.js recordMonthly). Each parser reads a fixture payload
 * into records, and a broken payload gives no record for that item, never
 * a fallback price. The live reads are stubbed; no test reaches an API.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { serverPriceRecords } from '../../../src/lib/providers/base.js';
import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';
import { readCatalogFixture, seedCatalog } from '../helpers/catalog-fixtures.js';

const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('serverPriceRecords', () => {
  it('records the candidate types only, per location where prices differ by location', () => {
    restores.push(seedCatalog(VultrProvider, '2026-10-22/vultr'));
    const records = serverPriceRecords(VultrProvider, 'USD', '/plans', '2026-10-22');
    const candidates = new Set(Object.values(VultrProvider.ROLE_CANDIDATES).flat());
    expect(records.length).toBeGreaterThan(0);
    for (const r of records) expect(candidates.has(r.item.slice('server:'.length))).toBe(true);
    expect(records).toContainEqual({
      item: 'server:vc2-1c-2gb',
      amount: 10,
      currency: 'USD',
      unit: 'month',
      location: 'ewr',
      source: 'api',
      url: 'https://api.vultr.com/v2/plans',
      checked: '2026-10-22',
    });
  });

  it('a provider that prices a type the same everywhere records it once, with no location', () => {
    restores.push(seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean'));
    const records = serverPriceRecords(DigitalOceanProvider, 'USD', '/sizes', '2026-10-22');
    expect(records.every((r) => r.location === null)).toBe(true);
  });

  it('a type with no price has no record', () => {
    const P = {
      API_BASE: 'https://api.example.test',
      ROLE_CANDIDATES: { compose: ['a', 'b', 'c'] },
      _prices: { a: 0, b: { x: null }, c: 5 },
    };
    expect(serverPriceRecords(P, 'USD', '/t', '2026-12-03').map((r) => r.item)).toEqual([
      'server:c',
    ]);
  });
});

describe('Linode', () => {
  const { paths } = readCatalogFixture('linode-price-types');
  const [volume, reservedIp, objectStorage] = LinodeProvider.PRICE_TYPES;

  it('reads the volume per GB, with its region prices, the reserved IP by the hour, and object storage', () => {
    expect(LinodeProvider.parsePriceType(paths[volume.path], volume, '2026-12-03')).toEqual([
      expect.objectContaining({ item: 'volume', amount: 0.1, unit: 'gb-month', location: null }),
      expect.objectContaining({
        item: 'volume',
        amount: 0.12,
        unit: 'gb-month',
        location: 'id-cgk',
      }),
      expect.objectContaining({
        item: 'volume',
        amount: 0.14,
        unit: 'gb-month',
        location: 'br-gru',
      }),
    ]);
    expect(LinodeProvider.parsePriceType(paths[reservedIp.path], reservedIp, '2026-12-03')).toEqual(
      [
        expect.objectContaining({
          item: 'ingressIp',
          amount: 0.0068,
          unit: 'hour',
          location: null,
        }),
      ],
    );
    expect(
      LinodeProvider.parsePriceType(paths[objectStorage.path], objectStorage, '2026-12-03')[0],
    ).toMatchObject({ item: 'objectStorage', amount: 5, unit: 'month', currency: 'USD' });
  });

  it('a missing row or a row with no price prices nothing', () => {
    expect(LinodeProvider.parsePriceType([], volume)).toEqual([]);
    expect(
      LinodeProvider.parsePriceType(
        [{ id: 'volume', price: { monthly: 0, hourly: null } }],
        volume,
      ),
    ).toEqual([]);
    expect(LinodeProvider.parsePriceType([{ id: 'volume' }], volume)).toEqual([]);
  });

  it('a failed endpoint leaves its item unpriced and the others read', async () => {
    restores.push(seedCatalog(LinodeProvider, '2026-10-22/linode'));
    vi.stubGlobal('fetch', async (url: unknown) => {
      const path = Object.keys(paths).find((p) => String(url).includes(`/v4${p}?`));
      if (!path || path === volume.path) return { ok: false, status: 500, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: paths[path], page: 1, pages: 1 }),
      };
    });
    const records = await LinodeProvider.fetchPrices(undefined);
    const items = new Set(records.map((r: { item: string }) => r.item));
    expect(items.has('volume')).toBe(false);
    expect(items.has('ingressIp')).toBe(true);
    expect(items.has('objectStorage')).toBe(true);
    expect(items.has('server:g6-standard-1')).toBe(true);
  });
});

describe('Vultr', () => {
  const tiers = readCatalogFixture('vultr-object-storage-tiers');

  it('object storage is the cheapest non-archive tier sold in each region; a tier sold nowhere counts nowhere', () => {
    const records = VultrProvider.parseObjectStorageTiers(tiers, '2026-12-03');
    expect(records).toHaveLength(14);
    // Archival ($6) is sold in ewr too, but never prices the app's storage.
    expect(records.find((r: { location: string }) => r.location === 'ewr')).toEqual({
      item: 'objectStorage',
      amount: 18,
      currency: 'USD',
      unit: 'month',
      location: 'ewr',
      source: 'api',
      url: 'https://api.vultr.com/v2/object-storage/tiers',
      checked: '2026-12-03',
    });
  });

  it('a broken tiers payload prices nothing', () => {
    for (const payload of [
      null,
      {},
      { tiers: 'x' },
      { tiers: [{ price: 0, locations: [{ region: 'ewr' }] }] },
    ]) {
      expect(VultrProvider.parseObjectStorageTiers(payload)).toEqual([]);
    }
  });

  it('without a token the tiers are not asked for', async () => {
    vi.spyOn(VultrProvider, 'fetchServerTypes').mockResolvedValue(false);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect(await VultrProvider.fetchPrices(undefined)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('Scaleway', () => {
  const { products } = readCatalogFixture('scaleway-block-storage');

  it('reads the Volume Low Latency 5K price per GB an hour in every zone', () => {
    const records = ScalewayProvider.parseVolumePrices(products, '2026-12-03');
    expect(records.map((r: { location: string }) => r.location)).toEqual(
      Object.keys(ScalewayProvider.REGIONS),
    );
    expect(records[0]).toMatchObject({
      item: 'volume',
      amount: 0.000129999,
      currency: 'EUR',
      unit: 'gb-hour',
      source: 'api',
    });
  });

  it('another currency, unit or a zero price prices nothing', () => {
    const fr = products.find(
      (p: { sku: string }) => p.sku === ScalewayProvider.volumeSku('fr-par-1'),
    );
    for (const broken of [
      { ...fr, price: { retail_price: { ...fr.price.retail_price, currency_code: 'USD' } } },
      { ...fr, unit_of_measure: { unit: 'hour', size: 1 } },
      { ...fr, price: { retail_price: { currency_code: 'EUR', units: 0, nanos: 0 } } },
      { ...fr, price: undefined },
    ]) {
      expect(ScalewayProvider.parseVolumePrices([broken])).toEqual([]);
    }
  });
});

describe('DigitalOcean', () => {
  it('reads the droplet prices and nothing else: the rest are documented', async () => {
    restores.push(seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean'));
    vi.spyOn(DigitalOceanProvider, 'fetchServerTypes').mockResolvedValue(true);
    const records = await DigitalOceanProvider.fetchPrices('tok');
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((r: { item: string }) => r.item.startsWith('server:'))).toBe(true);
  });
});
