/**
 * Hetzner prices are in the account's billing currency: `/v1/server_types`
 * states none, `/v1/pricing` states it (`pricing.currency`) along with the
 * billed primary IPv4 and floating IPv4 per location and the volume price.
 * `fetchServerTypes` reads `/v1/pricing` alongside the catalog walk, and
 * `parsePricing` turns it into `_currency` (a symbol) and price records.
 * A failed pricing call never fails the catalog: the static `CURRENCY`
 * stands, nothing from `/v1/pricing` is priced, and fetchPrices answers no
 * records at all, since the server prices' currency is then unknown.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { cheapestRoleSet, formatMonthly, priceOf } from '../../../src/lib/sizing.js';
import { readCatalogFixture, withHetznerPricing } from '../helpers/catalog-fixtures.js';

// biome-ignore lint/suspicious/noExplicitAny: statics the live fetch replaces
const H = HetznerProvider as any;
const KEYS = [
  'SERVER_TYPES',
  '_locationTypes',
  '_prices',
  '_currency',
  '_pricingRecords',
  '_livePrices',
];
const saved = KEYS.map((k) => [k, Object.hasOwn(H, k), H[k]] as const);

afterEach(() => {
  for (const [k, owned, v] of saved) {
    if (owned) H[k] = v;
    else delete H[k];
  }
  vi.unstubAllGlobals();
});

const EUR = readCatalogFixture('hetzner-pricing-eur');

/** A Hetzner `/v1/pricing` record for `item`. */
const rec = (item: string, amount: number, location: string | null, unit = 'month') => ({
  item,
  amount,
  currency: 'EUR',
  unit,
  location,
  source: 'api',
  url: 'https://api.hetzner.cloud/v1/pricing',
  checked: '2026-10-22',
});

describe('HetznerProvider.parsePricing', () => {
  it('reads the currency symbol and the IPv4 net per location', () => {
    const { currency, records } = HetznerProvider.parsePricing(EUR, '2026-10-22');
    expect(currency).toBe('€');
    expect(records.filter((r: { item: string }) => r.item === 'ipv4')).toEqual([
      rec('ipv4', 0.5, 'fsn1'),
      rec('ipv4', 0.5, 'nbg1'),
      rec('ipv4', 0.5, 'hel1'),
      rec('ipv4', 0.55, 'ash'),
      rec('ipv4', 0.55, 'hil'),
    ]);
  });

  it('reads the floating IP per location and the volume per GB', () => {
    const { records } = HetznerProvider.parsePricing(
      {
        pricing: {
          currency: 'EUR',
          floating_ips: [
            { type: 'ipv6', prices: [{ location: 'fsn1', price_monthly: { net: '9' } }] },
            { type: 'ipv4', prices: [{ location: 'fsn1', price_monthly: { net: '3.0000' } }] },
          ],
          volume: { price_per_gb_month: { net: '0.0440' } },
        },
      },
      '2026-10-22',
    );
    expect(records).toEqual([rec('ingressIp', 3, 'fsn1'), rec('volume', 0.044, null, 'gb-month')]);
  });

  it('USD is $; any other code is the code and a space', () => {
    expect(HetznerProvider.parsePricing({ pricing: { currency: 'USD' } }).currency).toBe('$');
    expect(HetznerProvider.parsePricing({ pricing: { currency: 'CHF' } }).currency).toBe('CHF ');
  });

  it('only the ipv4 entry counts, and an unparseable price is skipped', () => {
    const out = HetznerProvider.parsePricing(
      {
        pricing: {
          currency: 'EUR',
          primary_ips: [
            { type: 'ipv6', prices: [{ location: 'fsn1', price_monthly: { net: '9' } }] },
            {
              type: 'ipv4',
              prices: [
                { location: 'fsn1', price_monthly: { net: 'n/a' } },
                { location: 'nbg1', price_monthly: { net: '0.5' } },
              ],
            },
          ],
        },
      },
      '2026-10-22',
    );
    expect(out.records).toEqual([rec('ipv4', 0.5, 'nbg1')]);
  });

  it('a payload without pricing or a currency prices nothing', () => {
    for (const payload of [
      null,
      undefined,
      {},
      { pricing: {} },
      'oops',
      { pricing: { primary_ips: EUR.pricing.primary_ips } },
    ]) {
      expect(HetznerProvider.parsePricing(payload)).toEqual({ currency: null, records: [] });
    }
  });
});

describe('HetznerProvider.fetchServerTypes reads /v1/pricing', () => {
  const flux = readCatalogFixture('flux-hetzner-cx23-hel1');
  const catalogFetch = () =>
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ server_types: flux.server_types, meta: { pagination: {} } }),
    }));

  it('a EUR account gets EUR labels and the EUR IPv4 addend', async () => {
    H._locationTypes = null;
    const stub = vi.fn(withHetznerPricing(catalogFetch(), EUR));
    vi.stubGlobal('fetch', stub);
    expect(await HetznerProvider.fetchServerTypes('tok')).toBe(true);
    const pricingCall = stub.mock.calls.find(([url]) => String(url).endsWith('/v1/pricing'));
    expect(pricingCall?.[0]).toBe('https://api.hetzner.cloud/v1/pricing');
    expect(pricingCall?.[1]).toMatchObject({ headers: { Authorization: 'Bearer tok' } });
    expect(H._currency).toBe('€');
    H._livePrices = await HetznerProvider.fetchPrices('tok');
    expect(priceOf(HetznerProvider, 'ipv4', 'hel1')).toMatchObject({ monthly: 0.5, live: true });
    expect(priceOf(HetznerProvider, 'server:cx23', 'hel1')).toMatchObject({ monthly: 6.49 });
    expect(H._livePrices).toContainEqual(
      expect.objectContaining({ item: 'server:cx23', currency: 'EUR', location: 'hel1' }),
    );
    const hel1 = cheapestRoleSet(HetznerProvider, 'hel1', ['compose']);
    expect(hel1?.monthly).toBe(6.99); // cx23 6.49 + 0.50
    expect(formatMonthly(HetznerProvider, hel1?.monthly as number)).toBe('€6.99');
  });

  it('a failed pricing call keeps $, prices no IPv4, and the catalog still loads', async () => {
    H._locationTypes = null;
    vi.stubGlobal('fetch', withHetznerPricing(catalogFetch()));
    expect(await HetznerProvider.fetchServerTypes('tok')).toBe(true);
    expect(H._currency).toBeNull();
    expect(H._pricingRecords).toEqual([]);
    // The server prices' currency is unknown, so fetchPrices reads none.
    expect(await HetznerProvider.fetchPrices('tok')).toEqual([]);
    H._livePrices = null;
    expect(priceOf(HetznerProvider, 'ipv4', 'hel1')).toBeNull();
    expect(cheapestRoleSet(HetznerProvider, 'hel1', ['compose'])?.monthly).toBeNull();
    expect(formatMonthly(HetznerProvider, 7.09)).toBe('$7.09');
  });

  it('a pricing call that throws keeps the static currency too', async () => {
    H._locationTypes = null;
    const catalog = catalogFetch();
    vi.stubGlobal('fetch', async (url: unknown, init: unknown) => {
      if (String(url).endsWith('/v1/pricing')) throw new Error('boom');
      return catalog(url, init);
    });
    expect(await HetznerProvider.fetchServerTypes('tok')).toBe(true);
    expect(H._currency).toBeNull();
    expect(H._pricingRecords).toEqual([]);
  });

  it('a failed catalog walk records no pricing', async () => {
    H._locationTypes = null;
    H._currency = null;
    vi.stubGlobal(
      'fetch',
      withHetznerPricing(
        vi.fn(async () => ({ ok: false, status: 403, json: async () => ({}) })),
        EUR,
      ),
    );
    expect(await HetznerProvider.fetchServerTypes('tok')).toBe(false);
    expect(H._currency).toBeNull();
  });
});
