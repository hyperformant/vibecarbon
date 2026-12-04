/**
 * Live prices and the role defaults they drive, per provider.
 *
 * `fetchServerTypes` captures each type's monthly price from the catalog
 * payload it already reads (no extra request; Scaleway from its product
 * catalog, walked beside the Instance catalog), `priceFor(type, location)`
 * answers from that capture, and `getRegionDefaults` picks the cheapest
 * orderable candidate per role (src/lib/sizing.js). The fixtures are the
 * 2026-10-22 provider catalogs (tests/unit/fixtures/catalogs), loaded through
 * the providers' own `parseCatalog`, and Scaleway's hand-written 2026-12-01
 * product catalog.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';
import { cheapestRoleSet, pickRoleType, ROLE_MIN_RAM_GB } from '../../../src/lib/sizing.js';
import {
  readCatalogFixture,
  seedCatalog,
  withHetznerPricing,
} from '../helpers/catalog-fixtures.js';

// biome-ignore lint/suspicious/noExplicitAny: provider classes are untyped JS
type AnyProvider = any;
const ALL: AnyProvider[] = [
  HetznerProvider,
  DigitalOceanProvider,
  VultrProvider,
  LinodeProvider,
  ScalewayProvider,
];

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
  vi.unstubAllGlobals();
});

describe('Hetzner', () => {
  it('2026-10-22: nbg1 and ash defaults, and location prices', () => {
    restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner');
    expect(HetznerProvider.getRegionDefaults('nbg1')).toEqual({
      composeType: 'cpx12',
      masterType: 'cpx22',
      dbType: 'cpx12',
      workerType: 'cpx22',
    });
    expect(HetznerProvider.getRegionDefaults('ash')).toEqual({
      composeType: 'cpx11',
      masterType: 'cpx21',
      dbType: 'cpx11',
      workerType: 'cpx21',
    });
    // The observability floor: 4 GB compose.
    expect(HetznerProvider.getRegionDefaults('nbg1', { compose: 4 }).composeType).toBe('cpx22');
    expect(HetznerProvider.priceFor('cpx22', 'sin')).toBe(30.99);
    expect(HetznerProvider.priceFor('cpx22', 'nbg1')).toBe(22.99);
    expect(HetznerProvider.priceFor('cpx22', 'ash')).toBeNull(); // not priced there
    expect(HetznerProvider.priceFor('no-such-type', 'nbg1')).toBeNull();
  });

  it('flux fixture: cx23 in hel1 wins every role there', () => {
    restore = seedCatalog(HetznerProvider, 'flux-hetzner-cx23-hel1');
    expect(HetznerProvider.getRegionDefaults('hel1')).toEqual({
      composeType: 'cx23',
      masterType: 'cx23',
      dbType: 'cx23',
      workerType: 'cx23',
    });
  });

  it('ash cpx11 stock-out: the db falls to cpx21, the US 4 GB last resort', () => {
    restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner', { drop: { ash: ['cpx11'] } });
    expect(HetznerProvider.getRegionDefaults('ash').dbType).toBe('cpx21');
  });

  it('a location with nothing orderable has no default (live knowledge, not fallback optimism)', () => {
    restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner', {
      drop: { nbg1: ['cpx12', 'cpx11', 'cpx22', 'cpx21', 'cx23'] },
    });
    expect(HetznerProvider.getRegionDefaults('nbg1').composeType).toBeNull();
  });

  it('Review Focus 2: offline Hetzner never names a retired SKU', () => {
    // no seedCatalog: _locationTypes null
    expect(HetznerProvider._locationTypes).toBeNull();
    expect(HetznerProvider.getRegionDefaults('nbg1')).toEqual({
      composeType: 'cpx12',
      masterType: 'cpx22',
      dbType: 'cpx12',
      workerType: 'cpx22',
    });
    expect(HetznerProvider.getRegionDefaults('hil')).toEqual({
      composeType: 'cpx11',
      masterType: 'cpx21',
      dbType: 'cpx11',
      workerType: 'cpx21',
    });
  });

  it('offline: the US offer leaves out the cpx*2 line, the EU offer the retired cpx*1 line', () => {
    const us = HetznerProvider.getServerTypesForRegion('ash').map((t) => t.name);
    const eu = HetznerProvider.getServerTypesForRegion('nbg1').map((t) => t.name);
    expect(us).toContain('cpx21');
    expect(us.filter((n) => /^cpx\d2$/.test(n))).toEqual([]);
    expect(eu).toContain('cpx22');
    expect(eu.filter((n) => /^cpx\d1$|^cx\d2$/.test(n))).toEqual([]);
  });

  it('a standby type the target lacks maps to a default of the same RAM tier', () => {
    restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner');
    // cx23 (4 GB) is not orderable in fsn1: the 4 GB pick, never the 2 GB db.
    expect(HetznerProvider.resolveServerTypeForRegion('cx23', 'fsn1')).toBe('cpx22');
    // cpx11 (2 GB) is retired in the EU: the 2 GB db pick.
    expect(HetznerProvider.resolveServerTypeForRegion('cpx11', 'fsn1')).toBe('cpx12');
  });
});

describe('DigitalOcean', () => {
  it('4 GB master and worker, 2 GB compose and db; sfo3 falls to the $28 variants', () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    expect(DigitalOceanProvider.getRegionDefaults('nyc3')).toEqual({
      composeType: 's-1vcpu-2gb',
      masterType: 's-2vcpu-4gb',
      dbType: 's-1vcpu-2gb',
      workerType: 's-2vcpu-4gb',
    });
    const sfo3 = DigitalOceanProvider.getRegionDefaults('sfo3');
    expect(sfo3.masterType).toMatch(/^s-2vcpu-4gb-(amd|intel)$/);
    expect(sfo3.composeType).toMatch(/^s-1vcpu-2gb-(amd|intel)$/);
    expect(sfo3.dbType).toMatch(/^s-1vcpu-2gb-(amd|intel)$/);
    expect(DigitalOceanProvider.priceFor(sfo3.masterType, 'sfo3')).toBe(28);
  });

  it('prices are location-uniform', () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    expect(DigitalOceanProvider.priceFor('s-2vcpu-4gb', 'nyc3')).toBe(24);
    expect(DigitalOceanProvider.priceFor('s-2vcpu-4gb', 'fra1')).toBe(24);
  });

  it('atl1 sells none of the candidates: no default there', () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    expect(DigitalOceanProvider.getRegionDefaults('atl1').composeType).toBeNull();
  });
});

describe('Vultr', () => {
  it('ewr: vc2-1c-2gb for compose, vc2-2c-4gb at $20; sao carries its own location price', () => {
    restore = seedCatalog(VultrProvider, '2026-10-22/vultr');
    expect(VultrProvider.getRegionDefaults('ewr').composeType).toBe('vc2-1c-2gb');
    expect(VultrProvider.getRegionDefaults('ewr').masterType).toBe('vc2-2c-4gb');
    expect(VultrProvider.priceFor('vc2-2c-4gb', 'ewr')).toBe(20);
    expect(VultrProvider.priceFor('vc2-2c-4gb', 'sao')).toBe(30);
    expect(VultrProvider.priceFor('vhf-2c-4gb', 'ewr')).toBe(24);
  });
});

describe('Linode', () => {
  it('region prices override the base price', () => {
    restore = seedCatalog(LinodeProvider, '2026-10-22/linode');
    expect(LinodeProvider.priceFor('g6-standard-2', 'us-iad')).toBe(24);
    expect(LinodeProvider.priceFor('g6-standard-2', 'br-gru')).toBe(33.6);
    expect(LinodeProvider.getRegionDefaults('us-iad').composeType).toBe('g6-standard-1');
    expect(LinodeProvider.getRegionDefaults('us-iad', { compose: 4 }).composeType).toBe(
      'g6-standard-2',
    );
  });

  it('an unpriced type sorts after a priced one', () => {
    restore = seedCatalog(LinodeProvider, '2026-10-22/linode');
    // g8-dedicated-4-2 (2 vCPU, 4 GB) has price.monthly null.
    expect(LinodeProvider.priceFor('g8-dedicated-4-2', 'us-iad')).toBeNull();
    const pick = pickRoleType({
      candidates: ['g8-dedicated-4-2', 'g6-standard-2'],
      catalog: LinodeProvider.SERVER_TYPES,
      orderable: LinodeProvider._locationTypes['us-iad'],
      location: 'us-iad',
      priceFor: (t: string, l: string) => LinodeProvider.priceFor(t, l),
      isArm: () => false,
      minRamGb: ROLE_MIN_RAM_GB.master,
    });
    expect(pick).toBe('g6-standard-2');
  });
});

describe('Scaleway', () => {
  it('fr-par-1: DEV1-S for compose, DEV1-M at €14.74 for 4 GB', () => {
    restore = seedCatalog(ScalewayProvider, '2026-10-22/scaleway');
    expect(ScalewayProvider.getRegionDefaults('fr-par-1').composeType).toBe('DEV1-S');
    expect(ScalewayProvider.getRegionDefaults('fr-par-1', { compose: 4 }).composeType).toBe(
      'DEV1-M',
    );
    expect(ScalewayProvider.priceFor('DEV1-M', 'fr-par-1')).toBeCloseTo(14.74, 2);
  });

  it('offline keeps the audited default first', () => {
    expect(ScalewayProvider.getRegionDefaults('fr-par-1').composeType).toBe('DEV1-S');
    expect(ScalewayProvider.getRegionDefaults('fr-par-1').masterType).toBe('BASIC3-X2C-4G');
  });
});

describe('offline: no live catalog means no price', () => {
  it.each(ALL.map((P) => [P.NAME, P]))('%s priceFor is null', (_name, P) => {
    expect(P._locationTypes).toBeNull();
    const type = P.ROLE_CANDIDATES.compose[0];
    expect(P.priceFor(type, P.DEFAULT_REGION)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// fetchServerTypes captures the prices from the payload it already reads
// ---------------------------------------------------------------------------

function jsonResp(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/** Snapshot the catalog statics a live fetch replaces, and put them back. */
function snapshot(P: AnyProvider) {
  const keys = [
    'SERVER_TYPES',
    '_locationTypes',
    '_prices',
    '_typeArch',
    '_currency',
    '_pricingRecords',
  ];
  const saved = keys.map((k) => [k, Object.hasOwn(P, k), P[k]] as const);
  return () => {
    for (const [k, owned, v] of saved) {
      if (owned) P[k] = v;
      else delete P[k];
    }
  };
}

describe('fetchServerTypes captures prices', () => {
  it('Hetzner: per location, from prices[].price_monthly.net', async () => {
    restore = snapshot(HetznerProvider);
    const fixture = readCatalogFixture('2026-10-22/hetzner');
    const fetchMock = vi.fn(async () =>
      jsonResp({ server_types: fixture.server_types, meta: { pagination: {} } }),
    );
    vi.stubGlobal('fetch', withHetznerPricing(fetchMock));
    expect(await HetznerProvider.fetchServerTypes('tok')).toBe(true);
    // Server prices come from the catalog walk itself (/v1/pricing is read
    // only for the currency and IPv4, hetzner-pricing.test.ts).
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(HetznerProvider._prices.cpx22).toMatchObject({ nbg1: 22.99, sin: 30.99 });
    expect(HetznerProvider.priceFor('cpx12', 'fsn1')).toBe(13.49);
  });

  it('DigitalOcean: flat, from price_monthly', async () => {
    restore = snapshot(DigitalOceanProvider);
    const fixture = readCatalogFixture('2026-10-22/digitalocean');
    const fetchMock = vi.fn(async () => jsonResp({ sizes: fixture.sizes, links: {} }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await DigitalOceanProvider.fetchServerTypes('tok')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(DigitalOceanProvider._prices['s-2vcpu-4gb']).toBe(24);
    expect(DigitalOceanProvider.priceFor('s-1vcpu-2gb-amd', 'sfo3')).toBe(14);
  });

  it('Vultr: monthly_cost, overridden per location by location_cost', async () => {
    restore = snapshot(VultrProvider);
    const fixture = readCatalogFixture('2026-10-22/vultr');
    const fetchMock = vi.fn(async () => jsonResp({ plans: fixture.plans, meta: { links: {} } }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await VultrProvider.fetchServerTypes('tok')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(VultrProvider.priceFor('vc2-2c-4gb', 'ord')).toBe(20);
    expect(VultrProvider.priceFor('vc2-2c-4gb', 'sao')).toBe(30);
    // A plan is priced only where it is sold.
    expect(VultrProvider.priceFor('vc2-1c-0.5gb', 'sao')).toBeNull();
  });

  it('Linode: base price per region, overridden by region_prices', async () => {
    restore = snapshot(LinodeProvider);
    const fixture = readCatalogFixture('2026-10-22/linode');
    const fetchMock = vi.fn(async () => jsonResp({ data: fixture.data, page: 1, pages: 1 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await LinodeProvider.fetchServerTypes('tok')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(LinodeProvider.priceFor('g6-standard-2', 'us-ord')).toBe(24);
    expect(LinodeProvider.priceFor('g6-standard-2', 'br-gru')).toBe(33.6);
  });

  describe('Scaleway', () => {
    // Hand-written from the 2026-12-01 answers: the Instance API says 0 for
    // every type, and the product catalog has the prices, fr-par-1's over
    // two pages.
    const fixture = readCatalogFixture('scaleway-product-catalog');
    const zones = Object.keys(ScalewayProvider.REGIONS);
    const PRODUCTS = 'https://api.scaleway.com/product-catalog/v2alpha1/public-catalog/products';

    /**
     * The API's answer to one URL: a product catalog page, products/servers,
     * or its availability. A zone the fixture leaves out answers nothing.
     */
    function bodyFor(url: string) {
      const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1);
      if (url.startsWith(PRODUCTS)) {
        const zone = /[?&]zone=([^&]+)/.exec(url)?.[1] as string;
        const pages = fixture.productPages[zone] ?? [];
        return pages[page - 1] ?? { products: [], total_count: pages[0]?.total_count ?? 0 };
      }
      const zone = /zones\/([^/]+)\//.exec(url)?.[1] as string;
      const z = fixture.zones[zone];
      if (page > 1 || !z) return { servers: {} };
      if (url.includes('/availability')) {
        return {
          servers: Object.fromEntries(
            Object.entries<string>(z.availability).map(([n, a]) => [n, { availability: a }]),
          ),
        };
      }
      return { servers: z.servers };
    }

    /** Point fetchServerTypes at the fixture, and record what it asked for. */
    function serveFixture(answer: (url: string) => unknown = (url) => jsonResp(bodyFor(url))) {
      const calls: Array<{ url: string; init: unknown }> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: unknown) => {
          calls.push({ url, init });
          return answer(url);
        }),
      );
      return calls;
    }

    it('per zone, from the product catalog over every page, never the Instance API', async () => {
      restore = snapshot(ScalewayProvider);
      ScalewayProvider._locationTypes = null;
      const calls = serveFixture();
      const urls = () => calls.map((c) => c.url);
      expect(await ScalewayProvider.fetchServerTypes('tok')).toBe(true);
      // The Instance API's own price is 0, and is not read.
      expect(fixture.zones['fr-par-1'].servers['DEV1-M'].monthly_price).toBe(0);
      // €0.020196 an hour x 730, the figure the Instance API used to give.
      expect(ScalewayProvider.priceFor('DEV1-M', 'fr-par-1')).toBe(14.74308);
      expect(ScalewayProvider.priceFor('BASIC3-X2C-4G', 'nl-ams-1')).toBe(28.79777);
      // DEV1-L and L4-1-24G are on fr-par-1's second page; L4-1-24G is priced
      // by the minute: €0.013125 x 60 x 730.
      expect(urls()).toContain(
        `${PRODUCTS}?product_types=instance&zone=fr-par-1&page_size=100&page=2`,
      );
      expect(ScalewayProvider.priceFor('DEV1-L', 'fr-par-1')).toBe(31.2732);
      expect(ScalewayProvider.priceFor('L4-1-24G', 'fr-par-1')).toBe(574.875);
      // nl-ams-1's one page holds its total_count, so its walk stops there.
      expect(urls()).not.toContain(
        `${PRODUCTS}?product_types=instance&zone=nl-ams-1&page_size=100&page=2`,
      );
      // A type is priced only where the product catalog prices its sku.
      expect(ScalewayProvider.priceFor('L4-1-24G', 'nl-ams-1')).toBeNull();
      // The product catalog is public: no credential goes to it.
      const productCalls = calls.filter((c) => c.url.startsWith(PRODUCTS));
      expect(productCalls.length).toBeGreaterThan(0);
      for (const { init } of productCalls) expect(JSON.stringify(init ?? {})).not.toContain('tok');
      // Availability still comes from the Instance API: scarce can be
      // placed, shortage cannot.
      expect(ScalewayProvider._locationTypes['fr-par-1'].has('BASIC3-X2C-4G')).toBe(true);
      expect(fixture.zones['fr-par-1'].availability['L4-1-24G']).toBe('shortage');
      expect(ScalewayProvider._locationTypes['fr-par-1'].has('L4-1-24G')).toBe(false);
    });

    it('fr-par-1 defaults are the cheapest types that fit again: DEV1-M, and DEV1-S for compose and the db', async () => {
      restore = snapshot(ScalewayProvider);
      ScalewayProvider._locationTypes = null;
      serveFixture();
      expect(await ScalewayProvider.fetchServerTypes('tok')).toBe(true);
      expect(ScalewayProvider.getRegionDefaults('fr-par-1')).toEqual({
        composeType: 'DEV1-S',
        masterType: 'DEV1-M',
        dbType: 'DEV1-S',
        workerType: 'DEV1-M',
      });
      // Servers plus €3.65 billed IPv4 each: 6.55 + 3.65, and
      // 2 x 14.74 + 6.55 + 3 x 3.65. The IPv4 price is documented, not
      // read (no Scaleway API states it), so the total is an estimate.
      expect(cheapestRoleSet(ScalewayProvider, 'fr-par-1', ['compose'])).toEqual({
        types: { compose: 'DEV1-S' },
        monthly: 10.2,
        est: true,
        cached: false,
      });
      expect(
        cheapestRoleSet(ScalewayProvider, 'fr-par-1', ['master', 'db', 'worker'])?.monthly,
      ).toBe(46.99);
    });

    it('a product catalog that prices nothing leaves the picks in declared order, unpriced', async () => {
      restore = snapshot(ScalewayProvider);
      ScalewayProvider._locationTypes = null;
      serveFixture((url) =>
        jsonResp(url.startsWith(PRODUCTS) ? { products: [], total_count: 0 } : bodyFor(url)),
      );
      expect(await ScalewayProvider.fetchServerTypes('tok')).toBe(true);
      expect(ScalewayProvider.priceFor('DEV1-M', 'fr-par-1')).toBeNull();
      // What an offline catalog picks: the declared order, not a free server.
      expect(ScalewayProvider.getRegionDefaults('fr-par-1')).toEqual({
        composeType: 'DEV1-S',
        masterType: 'BASIC3-X2C-4G',
        dbType: 'DEV1-S',
        workerType: 'BASIC3-X2C-4G',
      });
      expect(cheapestRoleSet(ScalewayProvider, 'fr-par-1', ['compose'])?.monthly).toBeNull();
    });

    it.each([
      ['its first page', 1],
      ['a later page', 2],
    ])(
      'a product catalog that fails on %s fails the fetch, so the fallback catalog stands',
      async (_label, failing) => {
        restore = snapshot(ScalewayProvider);
        ScalewayProvider._locationTypes = null;
        serveFixture((url) =>
          url.startsWith(PRODUCTS) && url.endsWith(`&page=${failing}`)
            ? jsonResp({}, 403)
            : jsonResp(bodyFor(url)),
        );
        expect(await ScalewayProvider.fetchServerTypes('tok')).toBe(false);
        expect(ScalewayProvider._locationTypes).toBeNull();
        expect(ScalewayProvider.priceFor('DEV1-M', 'fr-par-1')).toBeNull();
        expect(ScalewayProvider.getRegionDefaults('fr-par-1').masterType).toBe('BASIC3-X2C-4G');
      },
    );

    // fr-par-1 as it pages live (2026-12-01): a full first page that holds
    // BASIC3-X2C-4G and retired products, and DEV1-M, DEV1-S and PLAY2 on
    // the second. `count` is the total_count both pages carry; undefined
    // leaves it out.
    const BASIC3_SKU = '/instance/server/basic3_x2c_4g/fr-par-1';
    const frPar1Products = fixture.productPages['fr-par-1'].flatMap(
      (p: { products: unknown[] }) => p.products,
    ) as Array<{ sku: string }>;
    const retired = (n: number, from = 0) =>
      Array.from({ length: n }, (_, i) => ({
        sku: `/compute/retired_${from + i}/run_fr-par-1`,
        locality: { zone: 'fr-par-1' },
        price: { retail_price: { currency_code: 'EUR', units: 0, nanos: 0 } },
        unit_of_measure: { unit: 'hour', size: 1 },
        status: 'retired',
      }));
    function frPar1Page(page: number, count: unknown) {
      const products =
        page === 1
          ? [frPar1Products.find((p) => p.sku === BASIC3_SKU), ...retired(99)]
          : page === 2
            ? frPar1Products.filter((p) => p.sku !== BASIC3_SKU)
            : [];
      return count === undefined ? { products } : { products, total_count: count };
    }
    const serveFrPar1 = (page: (n: number) => unknown) =>
      serveFixture((url) => {
        if (!url.startsWith(PRODUCTS) || !url.includes('zone=fr-par-1&'))
          return jsonResp(bodyFor(url));
        return jsonResp(page(Number(/[?&]page=(\d+)/.exec(url)?.[1])));
      });
    const productPage = (n: number) =>
      `${PRODUCTS}?product_types=instance&zone=fr-par-1&page_size=100&page=${n}`;

    it.each([
      ['null', null],
      ['0', 0],
      ['missing', undefined],
    ])(
      'a total_count of %s beside a full page still reads the next page',
      async (_label, count) => {
        restore = snapshot(ScalewayProvider);
        ScalewayProvider._locationTypes = null;
        const calls = serveFrPar1((n) => frPar1Page(n, count));
        expect(await ScalewayProvider.fetchServerTypes('tok')).toBe(true);
        const urls = calls.map((c) => c.url);
        expect(urls).toContain(productPage(2));
        // Page 2 is short, so it is the last.
        expect(urls).not.toContain(productPage(3));
        // Page 1 alone prices BASIC3-X2C-4G only, and every role would take it.
        expect(ScalewayProvider.priceFor('DEV1-M', 'fr-par-1')).toBe(14.74308);
        expect(ScalewayProvider.getRegionDefaults('fr-par-1')).toEqual({
          composeType: 'DEV1-S',
          masterType: 'DEV1-M',
          dbType: 'DEV1-S',
          workerType: 'DEV1-M',
        });
      },
    );

    it('a product walk that reaches its 20-page bound fails the fetch, never a partial catalog', async () => {
      restore = snapshot(ScalewayProvider);
      ScalewayProvider._locationTypes = null;
      // Every page full and no count: the walk never sees a last page.
      const calls = serveFrPar1((n) => ({
        products: n === 1 ? frPar1Page(1, null).products : retired(100, n * 100),
        total_count: null,
      }));
      expect(await ScalewayProvider.fetchServerTypes('tok')).toBe(false);
      const urls = calls.map((c) => c.url);
      expect(urls).toContain(productPage(20));
      expect(urls).not.toContain(productPage(21));
      expect(ScalewayProvider._locationTypes).toBeNull();
      expect(ScalewayProvider.priceFor('BASIC3-X2C-4G', 'fr-par-1')).toBeNull();
    });

    it('pages that run out short of a positive total_count fail the fetch', async () => {
      restore = snapshot(ScalewayProvider);
      ScalewayProvider._locationTypes = null;
      // Page 1 holds 5 of the 9 products the count promises, and page 2 is empty.
      serveFrPar1((n) =>
        n === 1 ? fixture.productPages['fr-par-1'][0] : { products: [], total_count: 9 },
      );
      expect(await ScalewayProvider.fetchServerTypes('tok')).toBe(false);
      expect(ScalewayProvider._locationTypes).toBeNull();
    });

    it('issues every zone request before awaiting any', async () => {
      restore = snapshot(ScalewayProvider);
      ScalewayProvider._locationTypes = null;
      const pending: Array<() => void> = [];
      const urls: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(
          (url: string) =>
            new Promise((resolve) => {
              urls.push(url);
              pending.push(() => resolve(jsonResp(bodyFor(url))));
            }),
        ),
      );
      const done = ScalewayProvider.fetchServerTypes('tok');
      await new Promise((r) => setImmediate(r));
      // Nothing has answered yet, and every zone's servers, availability and
      // product catalog walk has already started.
      const firstPages = urls.filter((u) => /[?&]page=1(&|$)/.test(u));
      for (const zone of zones) {
        expect(firstPages).toContain(
          `https://api.scaleway.com/instance/v1/zones/${zone}/products/servers?per_page=100&page=1`,
        );
        expect(firstPages).toContain(
          `https://api.scaleway.com/instance/v1/zones/${zone}/products/servers/availability?per_page=100&page=1`,
        );
        expect(firstPages).toContain(
          `${PRODUCTS}?product_types=instance&zone=${zone}&page_size=100&page=1`,
        );
      }
      // Drain: answer every request, including later pages as they arrive.
      while (pending.length > 0) {
        pending.shift()?.();
        await new Promise((r) => setImmediate(r));
      }
      expect(await done).toBe(true);
    });

    it('a failed availability walk fails the fetch, like a failed servers walk', async () => {
      restore = snapshot(ScalewayProvider);
      ScalewayProvider._locationTypes = null;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
          url.includes('/availability') ? jsonResp({}, 403) : jsonResp(bodyFor(url)),
        ),
      );
      expect(await ScalewayProvider.fetchServerTypes('tok')).toBe(false);
      expect(ScalewayProvider._locationTypes).toBeNull();
    });
  });
});
