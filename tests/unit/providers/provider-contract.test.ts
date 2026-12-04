/**
 * Provider contract suite.
 *
 * Runs the same set of invariants against every registered provider class
 * (`describe.each(Object.entries(PROVIDERS))`). At n=1 (Hetzner only) most
 * assertions are trivially true; the point is that when a second provider
 * (e.g. DigitalOcean, Phase B) is registered, these tests immediately catch
 * a class that forgot a static, picked a duplicate TOKEN_ENV, or returned an
 * invalid catalog shape — without hand-writing a parallel test file per
 * provider.
 *
 * Hetzner-specific behavior (e.g. the cax/cpx architecture-fallback RCA
 * cases) stays in hetzner.test.ts — this file only asserts the generic
 * contract every provider must satisfy.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderCarbonAutoscalerConfig } from '../../../src/lib/deploy/k8s/k3s.js';
import { BaseProvider } from '../../../src/lib/providers/base.js';
import { PROVIDERS } from '../../../src/lib/providers/index.js';
import { recordMonthly } from '../../../src/lib/sizing.js';
import { bootScriptFiles } from '../../_shared/k3s-boot-scripts.js';
// Exact-value table (moved to a shared, non-test module so registry.test.ts
// can also derive its provider-count assertion from it — biome's
// noExportsInTest rule forbids exporting straight from a *.test.ts file).
// Each row pins the literal values a provider's identity/credentials
// statics must hold. This is the "customer-visible contract" surface —
// TOKEN_ENV in particular is the variable a project's .env.local holds and
// must never be silently renamed.
import { EXPECTED } from '../../_shared/provider-expected.js';

describe('Provider registry vs EXPECTED table', () => {
  it('EXPECTED covers exactly the registered providers', () => {
    expect(Object.keys(PROVIDERS).sort()).toEqual(Object.keys(EXPECTED).sort());
  });
});

/**
 * The prices each provider documents rather than reads (DOC_PRICES): the
 * few no provider API states, and IPv4 that the server price includes.
 */
const DOC_ONLY: Record<string, string[]> = {
  hetzner: ['objectStorage docs USD', 'objectStorage docs EUR'],
  digitalocean: ['ipv4 included USD', 'volume docs USD', 'objectStorage docs USD'],
  vultr: ['ipv4 included USD', 'volume docs USD'],
  linode: ['ipv4 included USD'],
  scaleway: ['ipv4 docs EUR'],
};

describe.each(Object.entries(PROVIDERS))('Provider contract: %s', (id, Provider) => {
  const expected = EXPECTED[id];

  describe('static surface', () => {
    it('conventionalStandbyRegion names another known region for every region', () => {
      for (const region of Object.keys(Provider.REGIONS)) {
        const pair = Provider.conventionalStandbyRegion(region);
        expect(pair).not.toBe(region);
        expect(Object.keys(Provider.REGIONS)).toContain(pair);
      }
    });

    it('declares catalog statics with the expected shapes', () => {
      expect(typeof Provider.REGIONS).toBe('object');
      expect(typeof Provider.SERVER_TYPES).toBe('object');
      expect(typeof Provider.DEFAULT_TYPE).toBe('string');
      expect(Array.isArray(Provider.HA_REGIONS)).toBe(true);
      expect(typeof Provider.fetchServerTypes).toBe('function');
      expect(typeof Provider.getServerTypesForRegion).toBe('function');
      expect(typeof Provider.getRegionDefaults).toBe('function');
      expect(typeof Provider.getDefaultStandbyRegion).toBe('function');
      // Its own standby pairs and last resort, not BaseProvider's empty ones.
      // The last resort has a pair, so it is never the answer for itself.
      expect(Object.hasOwn(Provider, 'STANDBY_PAIRS')).toBe(true);
      expect(Object.hasOwn(Provider, 'STANDBY_LAST_RESORT')).toBe(true);
      expect(Provider.STANDBY_PAIRS[Provider.STANDBY_LAST_RESORT]).toBeTruthy();
      expect(typeof Provider.resolveServerTypeForRegion).toBe('function');
      expect(typeof Provider.getPublicIP).toBe('function');
    });

    it('armToAmd64Equivalent never suggests an ARM type', () => {
      // Whatever a provider offers as the way out of an ARM SKU has to be one
      // the platform can actually run. Also covers the passthrough contract for
      // types that were never ARM.
      for (const t of [...Object.keys(Provider.SERVER_TYPES), Provider.DEFAULT_TYPE, 'nonsense']) {
        expect(Provider.isArmServerType(Provider.armToAmd64Equivalent(t))).toBe(false);
      }
    });

    it('offers no ARM server type in its own default catalog', () => {
      for (const name of Object.keys(Provider.SERVER_TYPES)) {
        expect(Provider.isArmServerType(name)).toBe(false);
      }
      expect(Provider.isArmServerType(Provider.DEFAULT_TYPE)).toBe(false);
      expect(Provider.isArmServerType(Provider.DEFAULT_COMPOSE_TYPE)).toBe(false);
      expect(Provider.isArmServerType(Provider.DEFAULT_K8S_NODE_TYPE)).toBe(false);
    });

    it('never offers an ARM type from getServerTypesForRegion in any region', () => {
      for (const region of Object.keys(Provider.REGIONS)) {
        for (const t of Provider.getServerTypesForRegion(region)) {
          expect(Provider.isArmServerType(t.name)).toBe(false);
          expect(t.architecture ?? 'x86').toBe('x86');
        }
      }
    });

    it('never resolves an ARM type for a standby region', () => {
      for (const region of Object.keys(Provider.REGIONS)) {
        for (const t of Object.keys(Provider.SERVER_TYPES)) {
          expect(Provider.isArmServerType(Provider.resolveServerTypeForRegion(t, region))).toBe(
            false,
          );
        }
      }
    });

    // The three k8s user-data statics are BaseProvider's, rendered from this.
    it('names its own id and two k3s boot scripts that ship (K8S_BOOT)', () => {
      expect(Object.hasOwn(Provider, 'K8S_BOOT')).toBe(true);
      expect(Provider.K8S_BOOT.id).toBe(id);
      expect(bootScriptFiles()).toContain(Provider.K8S_BOOT.master);
      expect(bootScriptFiles()).toContain(Provider.K8S_BOOT.worker);
      expect(Provider.K8S_BOOT.master).not.toBe(Provider.K8S_BOOT.worker);
    });

    it('matches the EXPECTED exact-value table', () => {
      expect(expected, `no EXPECTED row for provider "${id}"`).toBeDefined();
      expect(Provider.NAME).toBe(expected.name);
      expect(Provider.TOKEN_ENV).toBe(expected.tokenEnv);
      expect(Provider.CLI_TOKEN_ENV).toBe(expected.cliTokenEnv);
      expect(Provider.PROVIDER_ID_PREFIX).toBe(expected.providerIdPrefix);
      expect(Provider.DEFAULT_REGION).toBe(expected.defaultRegion);
      expect(Provider.PRICING_URL).toBe(expected.pricingUrl);
      expect(Provider.S3_REGION_ENV).toBe(expected.s3RegionEnv);
      expect(Provider.DEFAULT_COMPOSE_TYPE).toBe(expected.defaultComposeType);
      expect(Provider.DEFAULT_K8S_NODE_TYPE).toBe(expected.defaultK8sNodeType);
      expect(Provider.K8S_ASSETS).toEqual(expected.k8sAssets);
      expect(Provider.K8S_STORAGE_CLASS).toBe(expected.k8sStorageClass);
      expect(Provider.OS_IMAGE).toBe(expected.osImage);
    });
  });

  describe('catalog invariants', () => {
    it('DEFAULT_TYPE is a member of SERVER_TYPES', () => {
      expect(Provider.SERVER_TYPES).toHaveProperty(Provider.DEFAULT_TYPE);
    });

    it('HA_REGIONS is a subset of REGIONS', () => {
      for (const region of Provider.HA_REGIONS) {
        expect(Object.keys(Provider.REGIONS)).toContain(region);
      }
    });

    it('getDefaultStandbyRegion never returns the primary region, for every region', () => {
      for (const region of Object.keys(Provider.REGIONS)) {
        expect(Provider.getDefaultStandbyRegion(region)).not.toBe(region);
      }
    });

    it('getRegionDefaults returns a valid {composeType, masterType, dbType, workerType} shape for every known region', () => {
      for (const region of Object.keys(Provider.REGIONS)) {
        const defaults = Provider.getRegionDefaults(region);
        expect(typeof defaults.composeType).toBe('string');
        expect(defaults.composeType.length).toBeGreaterThan(0);
        expect(typeof defaults.masterType).toBe('string');
        expect(defaults.masterType.length).toBeGreaterThan(0);
        expect(typeof defaults.dbType).toBe('string');
        expect(defaults.dbType.length).toBeGreaterThan(0);
        expect(typeof defaults.workerType).toBe('string');
        expect(defaults.workerType.length).toBeGreaterThan(0);
      }
    });

    it('getRegionDefaults returns a valid shape for an unknown region (no throw)', () => {
      const defaults = Provider.getRegionDefaults('nonexistent-region');
      expect(typeof defaults.composeType).toBe('string');
      expect(defaults.composeType.length).toBeGreaterThan(0);
      expect(typeof defaults.masterType).toBe('string');
      expect(defaults.masterType.length).toBeGreaterThan(0);
      expect(typeof defaults.dbType).toBe('string');
      expect(defaults.dbType.length).toBeGreaterThan(0);
      expect(typeof defaults.workerType).toBe('string');
      expect(defaults.workerType.length).toBeGreaterThan(0);
    });
  });

  describe('price contract', () => {
    it('reads its prices itself and answers priceFor null with no live catalog', () => {
      // Its own fetchPrices, not BaseProvider's throwing stub.
      expect(Object.hasOwn(Provider, 'fetchPrices')).toBe(true);
      expect(Provider._prices).toBeNull();
      expect(Provider.priceFor(Provider.DEFAULT_TYPE, Provider.DEFAULT_REGION)).toBeNull();
    });

    it('documents only the prices no API of its states, each a dated, sourced price', () => {
      // Every other price comes from fetchPrices. A new entry here is a price
      // checked into the repo: add it only when no API states it.
      expect(
        Provider.DOC_PRICES.map(
          (r: { item: string; source: string; currency: string }) =>
            `${r.item} ${r.source} ${r.currency}`,
        ),
      ).toEqual(DOC_ONLY[id]);
      for (const r of Provider.DOC_PRICES) {
        expect(recordMonthly(r), r.item).not.toBeNull();
        expect(r.url).toMatch(/^https:\/\//);
        expect(r.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(r.location).toBeNull();
      }
    });

    it('states the currency symbol its prices are in', () => {
      expect(typeof Provider.CURRENCY).toBe('string');
      expect(Provider.CURRENCY.length).toBeGreaterThan(0);
    });

    it('declares a pure parseCatalog for fetchServerTypes', () => {
      expect(typeof Provider.parseCatalog).toBe('function');
    });
  });

  describe('IP extractor null-safety', () => {
    it('getPublicIP returns null (not throw) for a server missing public_net', () => {
      expect(Provider.getPublicIP({})).toBeNull();
      expect(Provider.getPublicIP(undefined)).toBeNull();
      expect(Provider.getPublicIP(null)).toBeNull();
    });
  });

  describe('k8s user data', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    // One step for what the provider's user-data path can carry, on every
    // route to a node: the three roles the Pulumi program renders, and the
    // worker the autoscaler creates, which no program touches.
    it('every role, and the worker the autoscaler renders, returns through k8sUserDataForWire', async () => {
      const wire = vi
        .spyOn(Provider, 'k8sUserDataForWire')
        .mockImplementation((text: string) => `wire:${text.length}`);
      const vars = { k3s_version: 'v1.37.2+k3s1', k3s_token: 'token', master_ip: '10.0.1.1' };
      expect(await Provider.getK8sMasterUserData(vars)).toMatch(/^wire:\d+$/);
      expect(await Provider.getK8sWorkerUserData(vars)).toMatch(/^wire:\d+$/);
      expect(await Provider.getK8sDbUserData(vars)).toMatch(/^wire:\d+$/);
      const config = JSON.parse(
        await renderCarbonAutoscalerConfig({
          k3sVersion: vars.k3s_version,
          k3sToken: vars.k3s_token,
          clusterName: 'acme-prod',
          environment: 'prod',
          providerId: id,
          ProviderClass: Provider,
          region: Provider.DEFAULT_REGION,
          workerServerType: Provider.DEFAULT_K8S_NODE_TYPE,
          minWorkers: 1,
          maxWorkers: 2,
        }),
      );
      expect(config.nodeGroups['worker-pool'].cloudInit).toMatch(/^wire:\d+$/);
      expect(wire).toHaveBeenCalledTimes(4);
    });
  });
});

describe('k8s user data: who changes it on the way out', () => {
  // A provider's own step needs a provider fact. DigitalOcean's pipeline
  // double-encodes non-ASCII bytes (RCA in iac/programs/digitalocean-compose.js).
  it('only DigitalOcean overrides k8sUserDataForWire', () => {
    const overriding = Object.entries(PROVIDERS)
      .filter(([, Provider]) => Object.hasOwn(Provider, 'k8sUserDataForWire'))
      .map(([id]) => id);
    expect(overriding).toEqual(['digitalocean']);
  });
});

describe('buildIacEnv contract', () => {
  // Companion env vars a provider's buildIacEnv reads off process.env (the
  // multi-credential seam — Scaleway is the only member today). Stubbed so
  // the generic assertion below can run for every provider; the
  // provider-specific suite (scaleway.test.ts) owns the missing-var throw
  // behavior and the exact extra-key values.
  const IAC_ENV_FIXTURES: Record<string, Record<string, string>> = {
    scaleway: {
      SCALEWAY_ACCESS_KEY: 'SCWTESTTESTTESTTEST1',
      SCALEWAY_DEFAULT_PROJECT_ID: '11111111-2222-3333-4444-555555555555',
    },
  };

  it.each(Object.entries(PROVIDERS))(
    '%s buildIacEnv(token) yields a non-empty map carrying the token under CLI_TOKEN_ENV',
    (id, Provider) => {
      for (const [k, v] of Object.entries(IAC_ENV_FIXTURES[id] ?? {})) vi.stubEnv(k, v);
      try {
        const map = Provider.buildIacEnv('tok-contract-value');
        expect(Object.keys(map).length).toBeGreaterThan(0);
        expect(map[Provider.CLI_TOKEN_ENV]).toBe('tok-contract-value');
        // Any extra keys must be real env-var names with defined values —
        // an `undefined` in the bag would clobber a live process.env value
        // when call sites Object.assign it over a spread of process.env.
        for (const [k, v] of Object.entries(map)) {
          expect(k.length, `buildIacEnv returned an empty env-var name`).toBeGreaterThan(0);
          expect(v, `buildIacEnv[${k}] is undefined`).toBeDefined();
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});

describe('Cross-provider uniqueness', () => {
  const entries = Object.entries(PROVIDERS);

  it('TOKEN_ENV is unique across all registered providers', () => {
    const values = entries.map(([, Provider]) => Provider.TOKEN_ENV);
    expect(new Set(values).size).toBe(values.length);
  });

  it('CLI_TOKEN_ENV is unique across all registered providers', () => {
    const values = entries.map(([, Provider]) => Provider.CLI_TOKEN_ENV);
    expect(new Set(values).size).toBe(values.length);
  });

  it('PROVIDER_ID_PREFIX is unique across all registered providers', () => {
    // The providerID prefix is cluster-autoscaler's join key between k8s
    // nodes and cloud instances — a collision would let one provider's
    // autoscaler claim another provider's nodes.
    const values = entries.map(([, Provider]) => Provider.PROVIDER_ID_PREFIX);
    expect(new Set(values).size).toBe(values.length);
  });
});

/**
 * Abstract-surface completeness (2026-08-07 test-architecture audit).
 *
 * Everything above checks STATICS — none of it ever instantiates a provider,
 * so until now a registered provider could inherit every one of
 * BaseProvider's ~30 throwing instance stubs (createServer, deleteServer,
 * the destroy-sweep field accessors...) and this suite stayed green; the
 * miss surfaced at deploy/destroy time on real infra. This block closes
 * that: a provider may not RESOLVE any abstract member to the base stub.
 *
 * "Abstract" is derived from the base class itself (any own method whose
 * source carries the `must be implemented` marker), so a new abstract
 * member added to BaseProvider is automatically demanded from every
 * registered provider with no edit here. typeof checks above stay for
 * shape; THIS is the one that catches a forgotten override, because the
 * inherited stub satisfies typeof.
 */
const ABSTRACT_MARKER = /must be implemented/;

function abstractMemberNames(host: object): string[] {
  return Object.entries(Object.getOwnPropertyDescriptors(host))
    .filter(([name, d]) => name !== 'constructor' && typeof d.value === 'function')
    .filter(([, d]) => ABSTRACT_MARKER.test(String(d.value)))
    .map(([name]) => name);
}

/** Abstract members the class still resolves to a throwing base stub. */
function unimplementedAbstractMembers(ProviderClass: {
  prototype: Record<string, unknown>;
  [key: string]: unknown;
}): string[] {
  const instance = abstractMemberNames(BaseProvider.prototype)
    .filter((n) => ABSTRACT_MARKER.test(String(ProviderClass.prototype[n])))
    .map((n) => `instance ${n}()`);
  const statics = abstractMemberNames(BaseProvider)
    .filter((n) => ABSTRACT_MARKER.test(String(ProviderClass[n])))
    .map((n) => `static ${n}()`);
  return [...instance, ...statics];
}

describe('abstract-surface completeness', () => {
  it('the abstract-member extractor still sees the base surface (not vacuously green)', () => {
    const instance = abstractMemberNames(BaseProvider.prototype);
    const statics = abstractMemberNames(BaseProvider);
    // ~31 instance / 16 static existed when this was written, 30 / 9 since the
    // k8s user-data statics moved into BaseProvider (K8S_BOOT), 30 / 8 since
    // conventionalStandbyRegion became a base method over STANDBY_PAIRS; if
    // BaseProvider drops the `must be implemented` idiom, rework the
    // extractor, not the floor.
    expect(instance.length).toBeGreaterThanOrEqual(25);
    expect(statics.length).toBeGreaterThanOrEqual(8);
    expect(instance).toContain('createServer');
    expect(instance).toContain('serverVolumeIds');
    expect(statics).toContain('fetchServerTypes');
    expect(statics).toContain('getComposeUserData');
  });

  it.each(Object.entries(PROVIDERS))(
    '%s implements every abstract member (no inherited throwing stub)',
    (_id, Provider) => {
      expect(
        unimplementedAbstractMembers(Provider as never),
        "These abstract members still resolve to BaseProvider's throwing stub — the suite " +
          'would previously stay green and the miss surfaced at deploy/destroy time on real ' +
          'infra. Implement them (or, for a genuinely inapplicable member, make the override ' +
          'throw its own provider-specific error explaining why).',
      ).toEqual([]);
    },
  );

  it('the checker flags a provider that forgets overrides (positive control)', () => {
    class IncompleteProvider extends BaseProvider {}
    const missing = unimplementedAbstractMembers(IncompleteProvider as never);
    expect(missing).toContain('instance createServer()');
    expect(missing).toContain('static fetchServerTypes()');
    expect(missing.length).toBeGreaterThanOrEqual(37);
  });

  it('the checker clears an implemented override and still flags the rest (positive control)', () => {
    class PartialProvider extends BaseProvider {
      async createServer() {
        return { id: 'x' };
      }
    }
    const missing = unimplementedAbstractMembers(PartialProvider as never);
    expect(missing).not.toContain('instance createServer()');
    expect(missing).toContain('instance deleteServer()');
  });
});
