import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import { getProviderClass } from '../../../src/lib/providers/index.js';
import { REPO_ROOT } from '../../_shared/source-files.js';

/**
 * Dated provider catalogs for unit tests, and a loader that seeds a provider
 * class with one as if `fetchServerTypes` had just read it.
 *
 * The fixtures under tests/unit/fixtures/catalogs/ are the provider API
 * payloads `fetchServerTypes` reads, captured on 2026-10-22 and trimmed to the
 * fields it uses (specs, architecture, per-location availability and the
 * monthly price). They are public catalog data with no account identifiers.
 * `flux-hetzner-cx23-hel1` is synthetic and has no file: it is the 2026-10-22
 * Hetzner catalog with `cx23` set orderable in hel1 only, the shape Hetzner
 * showed on 2026-10-20, derived in `DERIVED_FIXTURES` below.
 * `scaleway-product-catalog` is hand-written from the 2026-12-01 shape of
 * Scaleway's Instance and product catalog answers (two zones, a second
 * product page, a GPU type priced by the minute); Scaleway's prices come
 * from the product catalog since then, and its `productPages` are the pages
 * a fetch test serves.
 *
 * The loader hands the fixture's payload to the provider's own
 * `parseCatalog`, the pure step `fetchServerTypes` runs on what it walked, so
 * a seeded class answers exactly as the live path would and a filter change
 * in the provider reaches these tests with no copy to keep in step.
 */

const FIXTURE_DIR = join(REPO_ROOT, 'tests/unit/fixtures/catalogs');

// biome-ignore lint/suspicious/noExplicitAny: fixtures are untyped API JSON
type Json = any;

/**
 * Fixtures with no file of their own: each is a stored capture with a few
 * fields changed, so the capture stays the one copy of the catalog.
 */
const DERIVED_FIXTURES: Record<string, () => Json> = {
  'flux-hetzner-cx23-hel1': () => {
    const fixture = readCatalogFixture('2026-10-22/hetzner');
    fixture.captured = '2026-10-22 (edited)';
    fixture.source =
      'Synthetic: the 2026-10-22 Hetzner capture with cx23 available in hel1 only (the 2026-10-20 shape)';
    const cx23 = fixture.server_types.find((t: Json) => t.name === 'cx23');
    const hel1 = cx23?.locations.find((l: Json) => l.name === 'hel1');
    // The capture has cx23 orderable nowhere. A re-capture that changes that
    // makes this fixture something other than "hel1 only", so refuse it.
    if (!hel1 || cx23.locations.some((l: Json) => l.available)) {
      throw new Error(
        'flux-hetzner-cx23-hel1: the capture no longer has cx23 unavailable in every location',
      );
    }
    hel1.available = true;
    return fixture;
  },
};

/** Read a fixture by name, e.g. `2026-10-22/hetzner` or `flux-hetzner-cx23-hel1`. */
export function readCatalogFixture(name: string): Json {
  const derive = DERIVED_FIXTURES[name];
  if (derive) return derive();
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), 'utf8'));
}

/**
 * Where each provider's fixture keeps the payload `parseCatalog` takes: the
 * walked collection (Hetzner `server_types`, DigitalOcean `sizes`, Vultr
 * `plans`, Linode `data`), or Scaleway's per-zone `{servers, availability}`.
 */
const PAYLOAD_KEY: Record<string, string> = {
  hetzner: 'server_types',
  digitalocean: 'sizes',
  vultr: 'plans',
  linode: 'data',
  scaleway: 'zones',
};

/**
 * A Scaleway fixture's product catalog: every product on its `productPages`
 * (zone -> the pages the API answered, in order).
 */
function scalewayFixtureProducts(fixture: Json): Json[] {
  return Object.values<Json[]>(fixture.productPages ?? {}).flatMap((pages) =>
    pages.flatMap((page) => page.products ?? []),
  );
}

/**
 * A Scaleway capture from before prices came from the product catalog, as
 * `parseCatalog` reads it now. The 2026-10-22 capture's servers carry the
 * Instance API's `monthly_price`, which was the hourly retail price x 730
 * (DEV1-M 14.74308 = €0.020196 x 730), and no billing `sku`. Each type gets
 * its sku in its zone (`/instance/server/<type>/<zone>`, the shape every
 * type's sku had on 2026-12-01) and, where it had a price, the hourly product
 * that price came from, so the capture stays the one copy of that catalog.
 * Of its 465 type-zone prices, 438 were the same in the product catalog on
 * 2026-12-01, every role candidate among them.
 */
function restateScalewayCapture(zones: Json): [Json, Json[]] {
  const products: Json[] = [];
  const withSku: Json = {};
  for (const [zone, { servers, ...rest }] of Object.entries<Json>(zones)) {
    const restated: Json = {};
    for (const [name, spec] of Object.entries<Json>(servers)) {
      const sku = `/instance/server/${name.toLowerCase().replaceAll('-', '_')}/${zone}`;
      restated[name] = { ...spec, sku };
      if (!(spec.monthly_price > 0)) continue;
      const nanos = Math.round((spec.monthly_price / 730) * 1e9);
      products.push({
        sku,
        locality: { zone },
        price: {
          retail_price: {
            currency_code: 'EUR',
            units: Math.floor(nanos / 1e9),
            nanos: nanos % 1e9,
          },
        },
        unit_of_measure: { unit: 'hour', size: 1 },
      });
    }
    withSku[zone] = { ...rest, servers: restated };
  }
  return [withSku, products];
}

/** What `parseCatalog` takes for `fixture`: its walked payload, and Scaleway's product catalog. */
function parseCatalogArgs(fixture: Json): Json[] {
  const payload = fixture[PAYLOAD_KEY[fixture.provider]];
  if (fixture.provider !== 'scaleway') return [payload];
  if (fixture.productPages) return [payload, scalewayFixtureProducts(fixture)];
  return restateScalewayCapture(payload);
}

/**
 * The live price records each provider's APIs state beside its catalog,
 * from their own fixtures, as fetchPrices parses them: Linode's volume,
 * reserved IP and object storage types, Scaleway's block storage products
 * (both captured 2026-12-03, public) and Vultr's object storage tiers
 * (synthetic). A seed gets them unless `pricing: null`.
 */
const EXTRA_PRICES: Record<string, () => Json[]> = {
  linode: () => {
    const { paths, captured } = readCatalogFixture('linode-price-types');
    const Linode = getProviderClass('linode') as Json;
    return Linode.PRICE_TYPES.flatMap((type: Json) =>
      Linode.parsePriceType(paths[type.path] ?? [], type, captured),
    );
  },
  scaleway: () => {
    const { products, captured } = readCatalogFixture('scaleway-block-storage');
    return (getProviderClass('scaleway') as Json).parseVolumePrices(products, captured);
  },
  vultr: () =>
    (getProviderClass('vultr') as Json).parseObjectStorageTiers(
      readCatalogFixture('vultr-object-storage-tiers'),
      '2026-12-03',
    ),
};

const SEEDED_KEYS = [
  'SERVER_TYPES',
  '_locationTypes',
  '_prices',
  '_typeArch',
  '_currency',
  '_livePrices',
  '_cachedPrices',
  '_cachedPricesAt',
] as const;

/**
 * Seed `Provider` with a catalog fixture: sets `SERVER_TYPES`,
 * `_locationTypes` and `_prices` (and Scaleway's `_typeArch`), and replaces
 * the live and cached price records (`_currency`, `_livePrices`,
 * `_cachedPrices`) so a seed never inherits another test's. Returns a
 * restore function for `afterEach`, which puts back exactly what was there
 * (deleting a key the class did not own before).
 *
 * `options.drop` removes types from given locations' orderable sets, for a
 * stock-out case: `{ drop: { nbg1: ['cpx22'] } }`.
 * `options.prices` overrides monthly prices: `{ cpx22: { nbg1: 60 } }`.
 * `options.pricing` names a Hetzner `/v1/pricing` fixture to read through
 * `parsePricing`, as the live fetch does: `{ pricing: 'hetzner-pricing-eur' }`.
 * A Hetzner seed reads `hetzner-pricing-usd` (the 2026-10-22 capture's
 * account) by default, and Linode, Scaleway and Vultr seeds their
 * EXTRA_PRICES; `pricing: null` seeds no live price records at all.
 */
export function seedCatalog(
  // biome-ignore lint/suspicious/noExplicitAny: any provider class, or a stub shaped like one
  Provider: any,
  fixtureName: string,
  options: {
    drop?: Record<string, string[]>;
    prices?: Record<string, Record<string, number>>;
    pricing?: string | null;
  } = {},
): () => void {
  const fixture = readCatalogFixture(fixtureName);
  const key = PAYLOAD_KEY[fixture.provider];
  if (!key) throw new Error(`catalog fixture ${fixtureName} names no known provider`);
  const ProviderClass = getProviderClass(fixture.provider);
  const seed = {
    ...ProviderClass.parseCatalog(...parseCatalogArgs(fixture)),
    _currency: null,
    _livePrices: null,
    _cachedPrices: null,
    _cachedPricesAt: null,
  };
  const pricing =
    options.pricing === undefined && fixture.provider === 'hetzner'
      ? 'hetzner-pricing-usd'
      : options.pricing;
  if (pricing) {
    const { currency, records } = ProviderClass.parsePricing(
      readCatalogFixture(pricing),
      fixture.captured.slice(0, 10),
    );
    seed._currency = currency;
    seed._livePrices = records;
  }
  const extras = EXTRA_PRICES[fixture.provider];
  if (extras && options.pricing !== null) seed._livePrices = extras();
  for (const [type, byLocation] of Object.entries(options.prices ?? {})) {
    seed._prices[type] = { ...seed._prices[type], ...byLocation };
  }

  for (const [location, types] of Object.entries(options.drop ?? {})) {
    const kept = new Set(seed._locationTypes[location]);
    for (const t of types) kept.delete(t);
    seed._locationTypes[location] = kept;
  }

  const saved = SEEDED_KEYS.map((key) => [key, Object.hasOwn(Provider, key), Provider[key]]);
  for (const key of SEEDED_KEYS) if (key in seed) Provider[key] = seed[key];

  return () => {
    for (const [key, owned, value] of saved) {
      if (owned) Provider[key as string] = value;
      else delete Provider[key as string];
    }
  };
}

/**
 * A `fetch` stub for `HetznerProvider.fetchServerTypes`, which asks for
 * `/v1/pricing` alongside the `/v1/server_types` walk: pricing requests get
 * `pricing` (a 404 when omitted, so the static currency stands and
 * nothing from `/v1/pricing` is priced), and every other request goes to `catalogFetch`, so a test's
 * call-order expectations on it see only the catalog walk.
 */
export function withHetznerPricing(
  // biome-ignore lint/suspicious/noExplicitAny: a vi.fn or any fetch-shaped stub
  catalogFetch: (...args: any[]) => any,
  pricing?: Json,
) {
  return async (url: unknown, init?: unknown) => {
    if (String(url).endsWith('/v1/pricing')) {
      return pricing
        ? { ok: true, status: 200, json: async () => pricing }
        : { ok: false, status: 404, json: async () => ({}) };
    }
    return catalogFetch(url, init);
  };
}

/**
 * Stand the seeded catalog in for a live price read: `Provider.fetchPrices`
 * calls the (stubbed) `fetchServerTypes` and answers the seed's
 * `_livePrices`, so a wizard test reads no provider API. Undone by
 * `vi.restoreAllMocks`.
 */
export function stubLivePrices(
  // biome-ignore lint/suspicious/noExplicitAny: any provider class
  Provider: any,
) {
  return vi.spyOn(Provider, 'fetchPrices').mockImplementation(async (token: unknown) => {
    await Provider.fetchServerTypes(token);
    return Provider._livePrices ?? [];
  });
}
