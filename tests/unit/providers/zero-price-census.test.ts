/**
 * A zero price is never a price, for any provider (2026-12-01).
 *
 * Scaleway's Instance API began answering `monthly_price: 0` for every
 * server, and its parse stored any number, so every Scaleway type ranked as
 * free: the wizard picked on a tie and the README grid priced compose at the
 * IPv4 and root volume alone (€7.10). Scaleway's prices now come from its
 * product catalog (price-for.test.ts), and every catalog price parse reads
 * through `catalogPrice` (src/lib/sizing.js), registered in
 * shared-helper-consumers.test.ts.
 *
 * This file is the behavioural census: each registered provider's own parse
 * is fed a type priced 0 (and negative, and missing) beside a priced one, and
 * the zero-priced type must come out unpriced. A provider added to the
 * registry without a row here fails by name. The remaining price parses (the
 * Hetzner `/v1/pricing` reads in the provider and the cost grid, and the e2e
 * cost snapshot) and the sizing paths an unpriced catalog takes are pinned
 * below them.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { parseHetznerExtras } from '../../../scripts/cost-grid.js';
import { PROVIDERS } from '../../../src/lib/providers/index.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import {
  catalogPrice,
  cheapestDefaultRegion,
  cheapestRoleSet,
  ipv4MonthlyAt,
  ROLE_MIN_RAM_GB,
} from '../../../src/lib/sizing.js';
import { parseTypePrices } from '../../e2e/metrics/hetzner-prices.js';
import { seedCatalog } from '../helpers/catalog-fixtures.js';

// biome-ignore lint/suspicious/noExplicitAny: provider classes and API payloads are untyped JS
type Json = any;

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

describe('catalogPrice', () => {
  it.each([
    [6.49, 6.49],
    ['6.4900', 6.49],
    [0.0001, 0.0001],
  ])('%j is a price', (value, price) => {
    expect(catalogPrice(value)).toBe(price);
  });

  it.each([
    0,
    -0,
    -1,
    '0',
    '0.0000',
    '-3.5',
    '',
    '  ',
    'abc',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    null,
    undefined,
    true,
    {},
  ])('%j is not', (value) => {
    expect(catalogPrice(value)).toBeNull();
  });
});

/**
 * Per registered provider: the arguments its parseCatalog takes, with
 * `zero` priced 0, `negative` below 0, `missing` unpriced and `paid` priced,
 * all sold in `location`; and `paidPrice`, what `paid` costs there.
 */
const ZERO_PRICED: Record<
  string,
  { args: Json[]; location: string; paidPrice: number; types: Record<string, string> }
> = {
  hetzner: {
    location: 'nbg1',
    paidPrice: 6.49,
    types: { zero: 'zz-zero', negative: 'zz-negative', missing: 'zz-missing', paid: 'zz-paid' },
    args: [
      [
        ['zz-zero', '0.0000'],
        ['zz-negative', '-1.0000'],
        ['zz-missing', undefined],
        ['zz-paid', '6.4900'],
      ].map(([name, net]) => ({
        name,
        cores: 2,
        memory: 4,
        disk: 40,
        cpu_type: 'shared',
        architecture: 'x86',
        locations: [],
        prices: [{ location: 'nbg1', price_monthly: net === undefined ? {} : { net } }],
      })),
    ],
  },
  digitalocean: {
    location: 'nyc3',
    paidPrice: 24,
    types: { zero: 'zz-zero', negative: 'zz-negative', missing: 'zz-missing', paid: 'zz-paid' },
    args: [
      [
        ['zz-zero', 0],
        ['zz-negative', -24],
        ['zz-missing', undefined],
        ['zz-paid', 24],
      ].map(([slug, price]) => ({
        slug,
        vcpus: 2,
        memory: 4096,
        disk: 80,
        regions: ['nyc3'],
        price_monthly: price,
      })),
    ],
  },
  vultr: {
    location: 'ewr',
    paidPrice: 20,
    types: { zero: 'zz-zero', negative: 'zz-negative', missing: 'zz-missing', paid: 'zz-paid' },
    args: [
      [
        // A location's own price of 0 is no price either, not the plan's.
        ['zz-zero', 20, 0],
        ['zz-negative', -20, undefined],
        ['zz-missing', undefined, undefined],
        ['zz-paid', 20, undefined],
      ].map(([id, monthly, ewr]) => ({
        id,
        vcpu_count: 2,
        ram: 4096,
        disk: 80,
        locations: ['ewr'],
        monthly_cost: monthly,
        ...(ewr === undefined ? {} : { location_cost: { ewr: { monthly_cost: ewr } } }),
      })),
    ],
  },
  linode: {
    location: 'us-iad',
    paidPrice: 24,
    types: { zero: 'zz-zero', negative: 'zz-negative', missing: 'zz-missing', paid: 'zz-paid' },
    args: [
      [
        // A region's own price of 0 is no price either, not the base one.
        ['zz-zero', 24, 0],
        ['zz-negative', -24, undefined],
        ['zz-missing', undefined, undefined],
        ['zz-paid', 24, undefined],
      ].map(([id, monthly, iad]) => ({
        id,
        class: 'standard',
        vcpus: 2,
        memory: 4096,
        disk: 81920,
        price: monthly === undefined ? {} : { monthly },
        region_prices: iad === undefined ? [] : [{ id: 'us-iad', monthly: iad }],
      })),
    ],
  },
  scaleway: (() => {
    const sku = (type: string) => `/instance/server/${type.toLowerCase()}/fr-par-1`;
    const server = (type: string) => ({
      arch: 'x86_64',
      ncpus: 2,
      ram: 4 * 2 ** 30,
      // The Instance API's own price, never read: 0, as on 2026-12-01, and
      // positive on the type the product catalog leaves out.
      monthly_price: type === 'ZZ_MISSING' ? 9.99 : 0,
      end_of_service: false,
      sku: sku(type),
    });
    const product = (type: string, units: number, nanos: number) => ({
      sku: sku(type),
      locality: { zone: 'fr-par-1' },
      price: { retail_price: { currency_code: 'EUR', units, nanos } },
      unit_of_measure: { unit: 'hour', size: 1 },
    });
    return {
      location: 'fr-par-1',
      paidPrice: 14.74308,
      types: { zero: 'ZZ_ZERO', negative: 'ZZ_NEGATIVE', missing: 'ZZ_MISSING', paid: 'ZZ_PAID' },
      args: [
        {
          'fr-par-1': {
            servers: Object.fromEntries(
              ['ZZ_ZERO', 'ZZ_NEGATIVE', 'ZZ_MISSING', 'ZZ_PAID'].map((t) => [t, server(t)]),
            ),
            availability: {},
          },
        },
        [
          product('ZZ_ZERO', 0, 0),
          product('ZZ_NEGATIVE', 0, -20196000),
          product('ZZ_PAID', 0, 20196000),
        ],
      ],
    };
  })(),
};

/** `_prices[type]` at `location`, for a flat (DigitalOcean) or per-location capture. */
function captured(prices: Json, type: string, location: string) {
  const entry = prices[type];
  return entry !== null && typeof entry === 'object' ? entry[location] : entry;
}

describe('every provider parse leaves a zero price unpriced', () => {
  it('covers every registered provider', () => {
    expect(Object.keys(ZERO_PRICED).sort()).toEqual(Object.keys(PROVIDERS).sort());
  });

  describe.each(Object.entries(ZERO_PRICED))('%s', (id, row) => {
    const Provider: Json = PROVIDERS[id as keyof typeof PROVIDERS];
    const parsed = () => Provider.parseCatalog(...row.args);

    it.each(['zero', 'negative', 'missing'])('a %s price is captured as no price', (kind) => {
      const type = row.types[kind];
      const { SERVER_TYPES, _prices } = parsed();
      // The type is still in the catalog; only its price is unknown.
      expect(SERVER_TYPES[type]).toBeDefined();
      expect(captured(_prices, type, row.location)).toBeNull();
    });

    it('a real price beside it is kept', () => {
      expect(captured(parsed()._prices, row.types.paid, row.location)).toBe(row.paidPrice);
    });

    it('priceFor answers the same once the parse is loaded', () => {
      const saved = { prices: Provider._prices, owned: Object.hasOwn(Provider, '_prices') };
      Provider._prices = parsed()._prices;
      try {
        expect(Provider.priceFor(row.types.zero, row.location)).toBeNull();
        expect(Provider.priceFor(row.types.paid, row.location)).toBe(row.paidPrice);
      } finally {
        if (saved.owned) Provider._prices = saved.prices;
        else delete Provider._prices;
      }
    });
  });
});

describe('Scaleway product catalog prices that are not prices', () => {
  const base = {
    sku: '/instance/server/dev1_m/fr-par-1',
    price: { retail_price: { currency_code: 'EUR', units: 0, nanos: 20196000 } },
    unit_of_measure: { unit: 'hour', size: 1 },
  };

  it('a whole-euro amount and a numeric-string units count, as the Money type allows', () => {
    expect(
      ScalewayProvider.productMonthlyPrice({
        ...base,
        price: { retail_price: { currency_code: 'EUR', units: '1', nanos: 500000000 } },
      }),
    ).toBe(1095);
  });

  it('a price for several units is divided by them', () => {
    expect(
      ScalewayProvider.productMonthlyPrice({
        ...base,
        unit_of_measure: { unit: 'hour', size: 2 },
      }),
    ).toBe(7.37154);
  });

  it.each([
    [
      'another currency',
      { price: { retail_price: { ...base.price.retail_price, currency_code: 'USD' } } },
    ],
    ['a unit that is not a time', { unit_of_measure: { unit: 'gigabyte', size: 1 } }],
    ['an unknown unit', { unit_of_measure: { unit: 'unknown_countable_unit', size: 1 } }],
    ['a size of 0', { unit_of_measure: { unit: 'hour', size: 0 } }],
    ['no price at all', { price: undefined }],
  ])('%s gives no price', (_label, override) => {
    expect(ScalewayProvider.productMonthlyPrice({ ...base, ...override })).toBeNull();
  });
});

describe('the other price parses', () => {
  it("Hetzner's live IPv4 price of 0 is not read, so the static one stands", () => {
    const { ipv4Monthly } = (PROVIDERS.hetzner as Json).parsePricing({
      pricing: {
        currency: 'EUR',
        primary_ips: [
          { type: 'ipv4', prices: [{ location: 'nbg1', price_monthly: { net: '0' } }] },
        ],
      },
    });
    expect(ipv4Monthly).toBeNull();
    const { IPV4_MONTHLY } = PROVIDERS.hetzner as Json;
    expect(IPV4_MONTHLY).toBeGreaterThan(0);
    expect(ipv4MonthlyAt({ IPV4_MONTHLY, _ipv4Monthly: ipv4Monthly }, 'nbg1')).toBe(IPV4_MONTHLY);
  });

  it("the cost grid's Hetzner floating IP and volume prices of 0 fall back to its table", () => {
    expect(
      parseHetznerExtras({
        pricing: {
          floating_ips: [
            { type: 'ipv4', prices: [{ location: 'nbg1', price_monthly: { net: '0' } }] },
          ],
          volume: { price_per_gb_month: { net: '0.0000' } },
        },
      }),
    ).toEqual({ floatingIpMonthly: null, volumePerGbMonthly: null });
  });

  it('the e2e cost snapshot leaves a type priced 0 unpriced', () => {
    const prices = parseTypePrices([
      {
        server_types: [
          {
            name: 'zz-zero',
            prices: [{ price_hourly: { net: '0' }, price_monthly: { net: '0' } }],
          },
          {
            name: 'cx23',
            prices: [{ price_hourly: { net: '0.0080' }, price_monthly: { net: '4.99' } }],
          },
        ],
      },
    ]);
    expect(prices.has('zz-zero')).toBe(false);
    expect(prices.get('cx23')).toEqual({ hourly: 0.008, monthly: 4.99 });
  });
});

describe('an unpriced catalog takes the unknown-price path, not a free one', () => {
  /** Every captured price of `Provider` set to 0, as Scaleway's Instance API answered. */
  function zeroEveryPrice(Provider: Json) {
    for (const [type, entry] of Object.entries<Json>(Provider._prices)) {
      if (entry !== null && typeof entry === 'object') {
        for (const location of Object.keys(entry)) entry[location] = 0;
      } else {
        Provider._prices[type] = 0;
      }
    }
  }

  it.each(Object.entries(PROVIDERS))(
    '%s: declared order picks, no monthly, and the default region stands',
    (id, Provider: Json) => {
      restore = seedCatalog(Provider, `2026-10-22/${id}`);
      zeroEveryPrice(Provider);
      const region = Provider.DEFAULT_REGION;
      const orderable = Provider._locationTypes[region];
      // The first declared candidate that is orderable and fits, as offline.
      const declared = Provider.ROLE_CANDIDATES.compose.find(
        (t: string) =>
          orderable.has(t) &&
          Provider.SERVER_TYPES[t]?.ram >= ROLE_MIN_RAM_GB.compose &&
          !Provider.isArmServerType(t),
      );
      const set = cheapestRoleSet(Provider, region, ['compose']);
      expect(set?.types.compose).toBe(declared);
      // Unknown, not the IPv4 alone (the €7.10 grid cell).
      expect(set?.monthly).toBeNull();
      expect(cheapestDefaultRegion(Provider, ['compose'])).toBe(region);
    },
  );

  it('Scaleway: a type priced 0 no longer beats a priced one', () => {
    // BASIC3-X2C-4G is declared first and costs the most; at 0 it was "free".
    restore = seedCatalog(ScalewayProvider, '2026-10-22/scaleway', {
      prices: { 'BASIC3-X2C-4G': { 'fr-par-1': 0 } },
    });
    expect(ScalewayProvider.priceFor('BASIC3-X2C-4G', 'fr-par-1')).toBeNull();
    // At the 4 GB observability floor, where BASIC3-X2C-4G competes.
    expect(ScalewayProvider.getRegionDefaults('fr-par-1', { compose: 4 }).composeType).toBe(
      'DEV1-M',
    );
  });
});
