/**
 * Unit tests for lib/sizing.js, the shared default-size picker: per role,
 * the cheapest orderable amd64 server that meets the role's RAM floor, priced
 * at the target location.
 *
 * The provider-level tests run against the real HetznerProvider (its
 * ROLE_CANDIDATES and priceFor, and the IPv4 records of its /v1/pricing),
 * seeded from the dated catalog fixtures. A stub stands in only where a case
 * needs a provider shape no real class has (a custom offline offer, a
 * missing role, hand-made price records).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';
import {
  cheapestRoleSet,
  composeFloor,
  formatMonthly,
  formatMonthlyLabel,
  pickRoleType,
  priceOf,
  ROLE_MIN_RAM_GB,
  rankLocationsByPrice,
} from '../../../src/lib/sizing.js';
import { seedCatalog } from '../helpers/catalog-fixtures.js';

const catalog = {
  cx23: { ram: 4, architecture: 'x86' },
  cpx22: { ram: 4, architecture: 'x86' },
  cpx32: { ram: 8, architecture: 'x86' },
  cpx12: { ram: 2, architecture: 'x86' },
  cax11: { ram: 4, architecture: 'arm' },
};
const flat = { cx23: 6.49, cpx22: 22.99, cpx32: 41.99, cpx12: 13.49, cax11: 6.99 };
const base = {
  catalog,
  location: 'nbg1',
  priceFor: (t: string) => flat[t] ?? null,
  isArm: (t: string) => t.startsWith('cax'),
};

describe('ROLE_MIN_RAM_GB', () => {
  it('is the P1 table: 2x measured peak, compose 2 GB without add-ons', () => {
    expect(ROLE_MIN_RAM_GB).toEqual({ compose: 2, master: 4, db: 2, worker: 4 });
    expect(Object.isFrozen(ROLE_MIN_RAM_GB)).toBe(true);
  });
});

describe('composeFloor', () => {
  let restore: () => void;
  afterEach(() => restore?.());

  it('observability raises the compose floor to 4 GB; a plain project gets 2 GB', () => {
    expect(composeFloor({ observability: true })).toEqual({ compose: 4 });
    expect(composeFloor({ redis: true })).toEqual({});
    expect(composeFloor(undefined)).toEqual({});

    const P = HetznerProvider;
    restore = seedCatalog(P, '2026-10-22/hetzner');
    const plain = P.getRegionDefaults('nbg1', composeFloor({})).composeType;
    const observed = P.getRegionDefaults('nbg1', composeFloor({ observability: true })).composeType;
    expect(P.SERVER_TYPES[plain].ram).toBe(2);
    expect(P.SERVER_TYPES[observed].ram).toBe(4);
  });
});

describe('pickRoleType', () => {
  it('sorts by price, not declared order', () => {
    expect(
      pickRoleType({
        ...base,
        candidates: ['cpx32', 'cpx22', 'cx23'],
        orderable: new Set(['cpx22', 'cpx32']),
        minRamGb: 4,
      }),
    ).toBe('cpx22');
    expect(
      pickRoleType({
        ...base,
        candidates: ['cpx32', 'cpx22', 'cx23'],
        orderable: new Set(['cx23', 'cpx22']),
        minRamGb: 4,
      }),
    ).toBe('cx23');
  });

  it('takes more RAM than the floor when it is cheaper', () => {
    expect(
      pickRoleType({
        ...base,
        candidates: ['cpx12', 'cx23'],
        orderable: new Set(['cpx12', 'cx23']),
        minRamGb: ROLE_MIN_RAM_GB.db,
      }),
    ).toBe('cx23');
  });

  it('drops a candidate below the floor, even when it is cheapest', () => {
    expect(
      pickRoleType({
        ...base,
        candidates: ['cpx12', 'cpx22'],
        orderable: new Set(['cpx12', 'cpx22']),
        minRamGb: 4,
      }),
    ).toBe('cpx22');
  });

  it('never returns ARM, even when it is cheapest', () => {
    expect(
      pickRoleType({
        ...base,
        candidates: ['cax11', 'cpx22'],
        orderable: new Set(['cax11', 'cpx22']),
        minRamGb: 4,
      }),
    ).toBe('cpx22');
  });

  it('drops a type whose catalog entry is not amd64, even when isArm misses it', () => {
    expect(
      pickRoleType({
        ...base,
        isArm: () => false,
        candidates: ['cax11', 'cpx22'],
        orderable: new Set(['cax11', 'cpx22']),
        minRamGb: 4,
      }),
    ).toBe('cpx22');
  });

  it('drops a candidate missing from the catalog', () => {
    expect(
      pickRoleType({
        ...base,
        candidates: ['cx53', 'cpx22'],
        orderable: new Set(['cx53', 'cpx22']),
        minRamGb: 4,
      }),
    ).toBe('cpx22');
  });

  it('offline (no prices) keeps declared order', () => {
    expect(
      pickRoleType({
        ...base,
        priceFor: () => null,
        candidates: ['cpx22', 'cx23'],
        orderable: new Set(['cpx22', 'cx23']),
        minRamGb: 4,
      }),
    ).toBe('cpx22');
  });

  it('unknown prices sort after known ones', () => {
    const priceFor = (t: string) => (t === 'cpx32' ? 41.99 : null);
    expect(
      pickRoleType({
        ...base,
        priceFor,
        candidates: ['cpx22', 'cpx32'],
        orderable: new Set(['cpx22', 'cpx32']),
        minRamGb: 4,
      }),
    ).toBe('cpx32');
  });

  it('equal prices keep declared order', () => {
    const priceFor = () => 10;
    expect(
      pickRoleType({
        ...base,
        priceFor,
        candidates: ['cx23', 'cpx22'],
        orderable: new Set(['cpx22', 'cx23']),
        minRamGb: 4,
      }),
    ).toBe('cx23');
  });

  it('returns null when nothing fits', () => {
    expect(
      pickRoleType({ ...base, candidates: ['cpx22'], orderable: new Set(), minRamGb: 4 }),
    ).toBeNull();
  });

  it('Review Focus 5: prices by the target location', () => {
    const seen: string[] = [];
    const priceFor = (_t: string, loc: string) => {
      seen.push(loc);
      return loc === 'ash' ? 20.49 : 5.99;
    };
    pickRoleType({
      ...base,
      priceFor,
      location: 'ash',
      candidates: ['cpx22', 'cx23'],
      orderable: new Set(['cpx22', 'cx23']),
      minRamGb: 4,
    });
    expect(new Set(seen)).toEqual(new Set(['ash']));
  });
});

// A HetznerProvider-shaped stub for the synthetic edge cases below. The
// catalog state (SERVER_TYPES, _locationTypes, _prices) comes from
// seedCatalog, exactly as it lands on the real class.
function hetznerStub(
  roleCandidates: Record<string, string[]> = { compose: ['cpx22', 'cx23', 'cpx21'] },
) {
  return {
    ROLE_CANDIDATES: roleCandidates,
    CURRENCY: '$',
    SERVER_TYPES: {},
    _locationTypes: null,
    _prices: null,
    isArmServerType: (t: string) => HetznerProvider.isArmServerType(t),
    getServerTypesForRegion: (_region: string) => [] as Array<{ name: string; ram: number }>,
    priceFor(type: string, location: string) {
      return this._prices?.[type]?.[location] ?? null;
    },
  };
}

describe('rankLocationsByPrice', () => {
  let restore: () => void;
  afterEach(() => restore?.());

  describe('flux fixture', () => {
    beforeEach(() => {
      restore = seedCatalog(HetznerProvider, 'flux-hetzner-cx23-hel1');
    });

    it('cx23 stocked in hel1 only puts hel1 first at $7.09', () => {
      const ranked = rankLocationsByPrice(HetznerProvider, ['nbg1', 'fsn1', 'hel1'], ['compose']);
      expect(ranked[0]).toMatchObject({
        location: 'hel1',
        monthly: 7.09,
        types: { compose: 'cx23' },
      });
      expect(ranked.map((r) => r.location)).toEqual(['hel1', 'nbg1', 'fsn1']);
    });
  });

  describe('2026-10-22 fixture', () => {
    // The observability floor (4 GB), so cpx22 / cpx21 are the picks.
    const obs = { compose: 4 };
    beforeEach(() => {
      restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner');
    });

    it('the EU ties at $23.59 and keeps the given order', () => {
      const ranked = rankLocationsByPrice(
        HetznerProvider,
        ['nbg1', 'fsn1', 'hel1'],
        ['compose'],
        obs,
      );
      expect(ranked.map((r) => [r.location, r.monthly])).toEqual([
        ['nbg1', 23.59],
        ['fsn1', 23.59],
        ['hel1', 23.59],
      ]);
    });

    it('omits a location where a role is unorderable', () => {
      restore();
      restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner', { drop: { fsn1: ['cpx22'] } });
      const ranked = rankLocationsByPrice(
        HetznerProvider,
        ['nbg1', 'fsn1', 'hel1'],
        ['compose'],
        obs,
      );
      expect(ranked.map((r) => r.location)).toEqual(['nbg1', 'hel1']);
    });

    it('sorts by price across geographies (sin and ash cost more)', () => {
      const ranked = rankLocationsByPrice(
        HetznerProvider,
        ['ash', 'sin', 'nbg1'],
        ['compose'],
        obs,
      );
      expect(ranked).toEqual([
        { location: 'nbg1', monthly: 23.59, est: false, types: { compose: 'cpx22' } },
        { location: 'sin', monthly: 31.59, est: false, types: { compose: 'cpx22' } },
        { location: 'ash', monthly: 38.09, est: false, types: { compose: 'cpx21' } },
      ]);
    });
  });
});

describe('cheapestRoleSet', () => {
  let restore: () => void;
  afterEach(() => restore?.());

  it('k8s in nbg1: 4 GB master and worker, 2 GB db, one IPv4 per server', () => {
    const P = HetznerProvider;
    restore = seedCatalog(P, '2026-10-22/hetzner');
    // 22.99 + 13.49 + 22.99 + 3 x 0.60
    expect(cheapestRoleSet(P, 'nbg1', ['master', 'db', 'worker'])).toEqual({
      types: { master: 'cpx22', db: 'cpx12', worker: 'cpx22' },
      monthly: 61.27,
      est: false,
      cached: false,
    });
  });

  it('flux fixture: cx23 in hel1 wins every k8s role there', () => {
    const P = HetznerProvider;
    restore = seedCatalog(P, 'flux-hetzner-cx23-hel1');
    expect(cheapestRoleSet(P, 'hel1', ['master', 'db', 'worker'])).toEqual({
      types: { master: 'cx23', db: 'cx23', worker: 'cx23' },
      monthly: 21.27,
      est: false,
      cached: false,
    });
  });

  it('ash: the US line and its price', () => {
    const P = HetznerProvider;
    restore = seedCatalog(P, '2026-10-22/hetzner');
    // 37.49 + 20.49 + 2 x 0.60
    expect(cheapestRoleSet(P, 'ash', ['master', 'db'])).toEqual({
      types: { master: 'cpx21', db: 'cpx11' },
      monthly: 59.18,
      est: false,
      cached: false,
    });
  });

  it('returns null when any role is unorderable', () => {
    const P = HetznerProvider;
    restore = seedCatalog(P, '2026-10-22/hetzner', { drop: { nbg1: ['cpx12', 'cpx22'] } });
    expect(cheapestRoleSet(P, 'nbg1', ['master', 'db'])).toBeNull();
  });

  it('returns null for a role the provider declares no candidates for', () => {
    const P = hetznerStub();
    restore = seedCatalog(P, '2026-10-22/hetzner');
    expect(cheapestRoleSet(P, 'nbg1', ['compose', 'db'])).toBeNull();
  });

  it('monthly is null when a price is unknown, or the IPv4 price is', () => {
    const P = HetznerProvider;
    restore = seedCatalog(P, '2026-10-22/hetzner');
    // biome-ignore lint/suspicious/noExplicitAny: poke one seeded price
    (P as any)._prices.cpx22 = { nbg1: null };
    expect(cheapestRoleSet(P, 'nbg1', ['compose'], { compose: 4 })).toEqual({
      types: { compose: 'cpx22' },
      monthly: null,
      est: false,
      cached: false,
    });

    // No /v1/pricing read: the IPv4 price is unknown, and so is the set's.
    const Q = hetznerStub();
    const restoreQ = seedCatalog(Q, '2026-10-22/hetzner', { pricing: null });
    try {
      expect(cheapestRoleSet(Q, 'nbg1', ['compose'])?.monthly).toBeNull();
    } finally {
      restoreQ();
    }
  });

  it('offline (no live catalog): the provider offer list, declared order, no price', () => {
    const P = hetznerStub();
    P.getServerTypesForRegion = (region: string) =>
      region === 'ash'
        ? [
            { name: 'cpx21', ram: 4 },
            { name: 'cpx11', ram: 2 },
          ]
        : [
            { name: 'cx23', ram: 4 },
            { name: 'cpx22', ram: 4 },
          ];
    expect(cheapestRoleSet(P, 'nbg1', ['compose'])).toEqual({
      types: { compose: 'cpx22' },
      monthly: null,
      est: false,
      cached: false,
    });
    expect(cheapestRoleSet(P, 'ash', ['compose'])).toEqual({
      types: { compose: 'cpx21' },
      monthly: null,
      est: false,
      cached: false,
    });
  });
});

describe('seedCatalog', () => {
  it('seeds a real provider class and restores it exactly', () => {
    const before = {
      types: HetznerProvider.SERVER_TYPES,
      locations: HetznerProvider._locationTypes,
      ownsPrices: Object.hasOwn(HetznerProvider, '_prices'),
    };
    const restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner');
    // biome-ignore lint/suspicious/noExplicitAny: _prices is not on the class until Task 2
    const P = HetznerProvider as any;
    expect(P._locationTypes.nbg1.has('cpx22')).toBe(true);
    expect(P._locationTypes.nbg1.has('cx23')).toBe(false); // available: false on 2026-10-22
    expect(P._locationTypes.nbg1.has('cpx21')).toBe(false); // deprecated in the EU
    expect(P._locationTypes.ash.has('cpx21')).toBe(true);
    expect(P.SERVER_TYPES).not.toHaveProperty('cax11'); // ARM dropped, as fetchServerTypes does
    expect(P._prices.cpx22.sin).toBe(30.99);
    expect(P._prices.cpx22.nbg1).toBe(22.99);
    restore();
    expect(HetznerProvider.SERVER_TYPES).toBe(before.types);
    expect(HetznerProvider._locationTypes).toBe(before.locations);
    expect(Object.hasOwn(HetznerProvider, '_prices')).toBe(before.ownsPrices);
  });

  it('flux fixture differs from 2026-10-22 only in cx23 being orderable in hel1', () => {
    const restore = seedCatalog(HetznerProvider, 'flux-hetzner-cx23-hel1');
    try {
      expect(HetznerProvider._locationTypes?.hel1.has('cx23')).toBe(true);
      expect(HetznerProvider._locationTypes?.nbg1.has('cx23')).toBe(false);
      expect(HetznerProvider._locationTypes?.fsn1.has('cx23')).toBe(false);
    } finally {
      restore();
    }
  });

  it('DigitalOcean: the 4 GB basic size is not sold in sfo3, its -amd variant is', () => {
    const restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    // biome-ignore lint/suspicious/noExplicitAny: _prices is not on the class until Task 2
    const P = DigitalOceanProvider as any;
    try {
      expect(P._locationTypes.sfo3.has('s-2vcpu-4gb')).toBe(false);
      expect(P._locationTypes.sfo3.has('s-2vcpu-4gb-amd')).toBe(true);
      expect(P._locationTypes.nyc3.has('s-1vcpu-2gb')).toBe(true);
      expect(P.SERVER_TYPES['s-2vcpu-4gb'].ram).toBe(4);
      expect(P._prices['s-2vcpu-4gb']).toBe(24);
      expect(P._prices['s-2vcpu-4gb-intel']).toBe(28);
    } finally {
      restore();
    }
  });

  it('Scaleway: DEV1-M at 14.74 per zone, a shortage type is not orderable', () => {
    const restore = seedCatalog(ScalewayProvider, '2026-10-22/scaleway');
    // biome-ignore lint/suspicious/noExplicitAny: _prices is not on the class until Task 2
    const P = ScalewayProvider as any;
    try {
      expect(P._prices['DEV1-M']['fr-par-1']).toBeCloseTo(14.74, 2);
      expect(P.SERVER_TYPES['DEV1-M']).toMatchObject({ vcpu: 3, ram: 4 });
      expect(P._locationTypes['fr-par-1'].has('DEV1-M')).toBe(true);
      expect(P._locationTypes['fr-par-1'].has('BASIC3-X2C-4G')).toBe(true); // scarce stays
      expect(P._locationTypes['fr-par-1'].has('COMPUTE3-X32C-64G')).toBe(false); // shortage
      expect(P.isArmServerType('BASIC2-A12C-24G')).toBe(true); // _typeArch seeded
    } finally {
      restore();
    }
  });

  it('Linode: region prices override the base, dedicated plans carry no price', () => {
    const restore = seedCatalog(LinodeProvider, '2026-10-22/linode');
    // biome-ignore lint/suspicious/noExplicitAny: _prices is not on the class until Task 2
    const P = LinodeProvider as any;
    try {
      expect(P._prices['g6-standard-2']['us-iad']).toBe(24);
      expect(P._locationTypes['us-iad'].has('g6-standard-2')).toBe(true);
      expect(P._prices['g8-dedicated-4-2']['us-iad']).toBeNull();
    } finally {
      restore();
    }
  });

  it('Vultr: per-location plan prices (sao carries its own) and per-plan locations', () => {
    const restore = seedCatalog(VultrProvider, '2026-10-22/vultr');
    // biome-ignore lint/suspicious/noExplicitAny: provider classes are untyped JS
    const P = VultrProvider as any;
    try {
      expect(P._prices['vc2-2c-4gb'].ewr).toBe(20);
      expect(P._prices['vc2-2c-4gb'].sao).toBe(30);
      expect(P._prices['vhf-2c-4gb'].ewr).toBe(24);
      expect(P._locationTypes.ewr.has('vc2-2c-4gb')).toBe(true);
    } finally {
      restore();
    }
  });
});

describe('formatMonthly', () => {
  it("prints a monthly in the provider's currency, to the cent", () => {
    expect(formatMonthly(HetznerProvider, 7.09)).toBe('$7.09');
    expect(formatMonthly(DigitalOceanProvider, 24)).toBe('$24.00');
    expect(formatMonthly(VultrProvider, 20)).toBe('$20.00');
    expect(formatMonthly(LinodeProvider, 28.8)).toBe('$28.80');
    expect(formatMonthly(ScalewayProvider, 18.39)).toBe('\u20ac18.39');
  });

  it('a live currency wins over the static one', () => {
    expect(formatMonthly({ CURRENCY: '$', _currency: '\u20ac' }, 7)).toBe('\u20ac7.00');
    expect(formatMonthly({ CURRENCY: '$', _currency: null }, 7)).toBe('$7.00');
  });
});

/** A price record as fetchPrices, DOC_PRICES and the cache hold them. */
function rec(item: string, amount: number, extra: Record<string, unknown> = {}) {
  return {
    item,
    amount,
    currency: 'USD',
    unit: 'month',
    location: null,
    source: 'api',
    url: 'https://api.example.test/prices',
    checked: '2026-12-01',
    ...extra,
  };
}

describe('priceOf', () => {
  const stub = (fields: Record<string, unknown> = {}) => ({
    CURRENCY: '$',
    _currency: null,
    _prices: null,
    _livePrices: null,
    _cachedPrices: null,
    DOC_PRICES: [] as object[],
    priceFor(this: { _prices: Record<string, number> | null }, type: string) {
      return this._prices?.[type] ?? null;
    },
    ...fields,
  });

  it('a live price beats the cache, and the cache beats the docs', () => {
    const P = stub({
      _livePrices: [rec('volume', 0.1)],
      _cachedPrices: [rec('volume', 0.2), rec('ipv4', 0.5)],
      DOC_PRICES: [
        rec('volume', 0.3, { source: 'docs' }),
        rec('ipv4', 0.7, { source: 'docs' }),
        rec('objectStorage', 5, { source: 'docs' }),
      ],
    });
    expect(priceOf(P, 'volume')).toEqual({
      monthly: 0.1,
      live: true,
      asOf: '2026-12-01',
      source: 'api',
    });
    expect(priceOf(P, 'ipv4')).toMatchObject({ monthly: 0.5, live: false, source: 'api' });
    expect(priceOf(P, 'objectStorage')).toMatchObject({ monthly: 5, live: false, source: 'docs' });
    expect(priceOf(P, 'ingressIp')).toBeNull();
  });

  it("a server's live price is the catalog's, else its cached record", () => {
    const P = stub({
      _prices: { cpx22: 9 },
      _cachedPrices: [rec('server:cpx22', 8), rec('server:cx23', 4)],
    });
    expect(priceOf(P, 'server:cpx22', 'nbg1')).toMatchObject({ monthly: 9, live: true });
    expect(priceOf(P, 'server:cx23', 'nbg1')).toMatchObject({ monthly: 4, live: false });
  });

  it('a location record wins over one priced everywhere, and another location is never used', () => {
    const P = stub({
      _livePrices: [
        rec('volume', 0.1),
        rec('volume', 0.14, { location: 'br-gru' }),
        rec('ingressIp', 3, { location: 'fsn1' }),
      ],
    });
    expect(priceOf(P, 'volume', 'br-gru')?.monthly).toBe(0.14);
    expect(priceOf(P, 'volume', 'us-iad')?.monthly).toBe(0.1);
    expect(priceOf(P, 'ingressIp', 'ash')).toBeNull();
  });

  it('a record in another currency than the account is missing, never converted', () => {
    const P = stub({
      _currency: '\u20ac',
      _livePrices: [rec('ipv4', 0.6)],
      DOC_PRICES: [
        rec('objectStorage', 7.99, { source: 'docs' }),
        rec('objectStorage', 6.49, { source: 'docs', currency: 'EUR' }),
      ],
    });
    expect(priceOf(P, 'ipv4')).toBeNull();
    expect(priceOf(P, 'objectStorage')?.monthly).toBe(6.49);
  });

  it('hourly units bill 730 hours, and an included record is 0 and never an estimate', () => {
    const P = stub({
      DOC_PRICES: [
        rec('ipv4', 0.005, { unit: 'hour', source: 'docs' }),
        rec('volume', 0.0001, { unit: 'gb-hour', source: 'docs' }),
      ],
    });
    expect(priceOf(P, 'ipv4')?.monthly).toBeCloseTo(3.65, 10);
    expect(priceOf(P, 'volume')?.monthly).toBeCloseTo(0.073, 10);
    const Q = stub({ DOC_PRICES: [rec('ipv4', 0, { source: 'included' })] });
    expect(priceOf(Q, 'ipv4')).toMatchObject({ monthly: 0, live: true, source: 'included' });
  });

  it('a record that is not a price prices nothing', () => {
    const P = stub({
      _livePrices: [rec('ipv4', 0), rec('volume', -1), rec('ingressIp', 3, { unit: 'year' })],
    });
    for (const item of ['ipv4', 'volume', 'ingressIp']) expect(priceOf(P, item)).toBeNull();
  });
});

describe('estimates in a set', () => {
  let restore: () => void;
  afterEach(() => restore?.());

  it('a failed live read falls back to the cache, and the set is est and cached', () => {
    const P = HetznerProvider;
    restore = seedCatalog(P, '2026-10-22/hetzner', { pricing: null });
    // biome-ignore lint/suspicious/noExplicitAny: the cache loadPrices would set
    (P as any)._cachedPrices = [rec('ipv4', 0.6, { location: 'nbg1' })];
    expect(cheapestRoleSet(P, 'nbg1', ['compose'], { compose: 4 })).toEqual({
      types: { compose: 'cpx22' },
      monthly: 23.59,
      est: true,
      cached: true,
    });
  });

  it('offline the picks keep declared order and the cache only prices them', () => {
    const P = hetznerStub({ compose: ['cpx22', 'cx23'] });
    P.getServerTypesForRegion = () => [
      { name: 'cpx22', ram: 4 },
      { name: 'cx23', ram: 4 },
    ];
    Object.assign(P, {
      DOC_PRICES: [],
      _livePrices: null,
      _cachedPrices: [rec('server:cpx22', 22.99), rec('server:cx23', 4.99), rec('ipv4', 0.6)],
    });
    // cx23 is cheaper in the cache, but offline nothing says it is in stock.
    expect(cheapestRoleSet(P, 'nbg1', ['compose'])).toEqual({
      types: { compose: 'cpx22' },
      monthly: 23.59,
      est: true,
      cached: true,
    });
  });

  it('a documented price makes the set est but not cached', () => {
    const P = ScalewayProvider;
    restore = seedCatalog(P, '2026-10-22/scaleway');
    const set = cheapestRoleSet(P, 'fr-par-1', ['compose']);
    expect(set).toMatchObject({ est: true, cached: false });
    expect(formatMonthlyLabel(P, set as { monthly: number; est: boolean })).toMatch(
      /^\u20ac\d+\.\d\d\/mo est$/,
    );
    expect(formatMonthlyLabel(P, { monthly: 7, est: false })).toBe('\u20ac7.00/mo');
  });
});
