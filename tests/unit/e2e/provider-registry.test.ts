import { describe, expect, it } from 'vitest';
import { testConfig } from '../../config.js';

describe('e2e provider registry', () => {
  const providers = testConfig.e2e.providers;

  it('lists hetzner first — registry ORDER only, not precedence', () => {
    // Order decides README block order and the sequence a multi-provider run
    // walks. It confers nothing else: no provider is a default (resolveSelection
    // throws without an explicit --provider) and none gates a release.
    expect(Object.keys(providers)[0]).toBe('hetzner');
  });

  it('carries no per-provider precedence flag at all', () => {
    // `releaseGating` was removed 2026-08-12. It named a privilege that did not
    // exist — nothing consumed it but the bare-run fallback in selection.ts,
    // and release.yml fires on the unit/integration Test Suite, never on e2e.
    // A reader checking whether vibecarbon favours a provider must find nothing.
    for (const [name, p] of Object.entries(providers)) {
      expect(Object.keys(p), `${name} must carry no precedence flag`).not.toContain(
        'releaseGating',
      );
    }
  });

  it('env prefixes are unique across all providers', () => {
    const prefixes = Object.values(providers).flatMap((p) => p.scenarios.map((s) => s.envPrefix));
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it('every defaultSelection entry names a supported scenario mode', () => {
    for (const p of Object.values(providers)) {
      const modes = new Set(p.scenarios.map((s) => s.mode));
      for (const m of p.defaultSelection) expect(modes.has(m)).toBe(true);
    }
  });

  it('every provider runs all its registered modes by default except compose-ha', () => {
    // compose-ha is not a mode we ship right now (2026-11-25), so it runs only
    // when named. Any other mode left out of a default list would drop out of
    // the matrix without anyone deciding it should.
    for (const [name, p] of Object.entries(providers)) {
      const modes = p.scenarios.map((s) => s.mode);
      expect(modes, `${name} must keep a runnable compose-ha scenario`).toContain('compose-ha');
      expect([...p.defaultSelection], name).toEqual(modes.filter((m) => m !== 'compose-ha'));
    }
  });
});

/**
 * What every provider's row must say, written out so an edit to a row trips
 * a test, not a live e2e run. The table below walks the registry, not this
 * map: a provider added to the registry gets every case, and fails them
 * until it has a row here.
 */
const EXPECTED: Record<string, { displayName: string; prefix: string; requiredEnv: string[] }> = {
  hetzner: { displayName: 'Hetzner Cloud', prefix: 'e', requiredEnv: ['HETZNER_API_TOKEN'] },
  digitalocean: {
    displayName: 'DigitalOcean',
    prefix: 'd',
    requiredEnv: ['DIGITALOCEAN_API_TOKEN', 'DIGITALOCEAN_ACCESS_KEY', 'DIGITALOCEAN_SECRET_KEY'],
  },
  linode: {
    displayName: 'Linode',
    prefix: 'l',
    // LINODE_STORAGE_REGION stays out: a deploy reads the account's cluster
    // from Linode's endpoint list, and the e2e must run that path.
    requiredEnv: ['LINODE_API_TOKEN', 'LINODE_ACCESS_KEY', 'LINODE_SECRET_KEY'],
  },
  vultr: {
    displayName: 'Vultr',
    prefix: 'v',
    requiredEnv: [
      'VULTR_API_TOKEN',
      'VULTR_ACCESS_KEY',
      'VULTR_SECRET_KEY',
      'VULTR_STORAGE_REGION',
    ],
  },
  scaleway: {
    displayName: 'Scaleway',
    prefix: 's',
    requiredEnv: ['SCALEWAY_SECRET_KEY', 'SCALEWAY_ACCESS_KEY', 'SCALEWAY_DEFAULT_PROJECT_ID'],
  },
};

describe.each(Object.keys(testConfig.e2e.providers))('%s reference scenarios', (id) => {
  const provider = (
    testConfig.e2e.providers as Record<
      string,
      {
        displayName: string;
        requiredEnv: readonly string[];
        scenarios: readonly object[];
        defaultSelection: readonly string[];
      }
    >
  )[id];
  const want = EXPECTED[id];

  it('has a row of expectations', () => {
    expect(want, `add ${id} to EXPECTED`).toBeDefined();
  });

  it('has one scenario per mode, in order, each on its own DNS and nothing else', () => {
    // Same-provider DNS: the backend signs with the compute credential, so a
    // one-provider run needs no Cloudflare token, and an HA failover flips
    // the records of the provider that owns the servers. A scenario flipped
    // to 'cloudflare' would bring that dependency back and fail nothing
    // until preflight on a machine without the token.
    expect(provider.scenarios).toEqual(
      ['compose', 'compose-ha', 'k8s', 'k8s-ha'].map((mode, i) => ({
        mode,
        dnsProvider: id,
        envPrefix: `${want.prefix}${i + 1}`,
      })),
    );
  });

  it('runs compose, k8s and k8s-ha by default', () => {
    // compose-ha runs only when named (2026-11-25).
    expect(provider.defaultSelection).toEqual(['compose', 'k8s', 'k8s-ha']);
  });

  it('names its required credentials, in order, and no others', () => {
    expect(provider.requiredEnv).toEqual(want.requiredEnv);
  });

  it('has its display name', () => {
    expect(provider.displayName).toBe(want.displayName);
  });
});

// What only one provider has. The capacity ladders and region lists are each
// provider's own catalog, and two credential lists carry a reason.

describe('providers.vultr credentials', () => {
  it('requires the object-storage REGION alongside the key pair (per-subscription keys are cluster-scoped)', () => {
    // The one credential-shape divergence from every sibling provider: on
    // Hetzner/DO/Linode the region is an optional override because the keys
    // are account-wide. A Vultr key pair belongs to ONE subscription, i.e.
    // ONE cluster, so nothing can infer the cluster from the keys — the
    // deploy, the preflight probe, and the sweep's bucket half all need it
    // stated. Pinned so a future "tidy up the required list" edit has to
    // confront the reason.
    expect(testConfig.e2e.providers.vultr.requiredEnv).toContain('VULTR_STORAGE_REGION');
  });
});

describe('providers.scaleway credentials', () => {
  it('requires the project id and access key alongside the secret key (the Pulumi triple)', () => {
    const { requiredEnv } = testConfig.e2e.providers.scaleway;
    // The credential-shape divergence from every sibling: not a second
    // storage credential (the SAME IAM pair signs S3) but two REQUIRED
    // companions — the Pulumi provider demands all three, and
    // ScalewayProvider.buildIacEnv fails deploy-start naming a missing
    // one. SCALEWAY_DEFAULT_PROJECT_ID additionally carries the isolation
    // doctrine: it must name a DEDICATED Scaleway Project, because SSH
    // keys are Project-scoped and re-applied to every instance at boot.
    expect(requiredEnv).toContain('SCALEWAY_ACCESS_KEY');
    expect(requiredEnv).toContain('SCALEWAY_DEFAULT_PROJECT_ID');
    // And deliberately NO separate object-storage keys.
    expect(requiredEnv.some((v) => /OBJECT_STORAGE|SPACES|^S3_/.test(v))).toBe(false);
  });
});

describe('capacityPreferences.digitalocean', () => {
  it('scales each default Basic droplet one size up (d1–d4 deploy the picker default)', () => {
    expect(testConfig.e2e.capacityPreferences.digitalocean.scaleTo).toEqual({
      's-2vcpu-4gb': ['s-4vcpu-8gb', 's-4vcpu-8gb-intel'],
      's-1vcpu-2gb': 's-2vcpu-4gb',
      's-1vcpu-2gb-amd': 's-2vcpu-4gb-amd',
      // The db default of an HA pair on -intel (both sides one CPU class).
      's-1vcpu-2gb-intel': 's-2vcpu-4gb-intel',
      's-2vcpu-4gb-amd': ['s-4vcpu-8gb-amd', 's-4vcpu-8gb-intel'],
      's-2vcpu-4gb-intel': 's-4vcpu-8gb-intel',
    });
  });

  it('carries the Spaces-supporting regions subset', () => {
    expect(testConfig.e2e.capacityPreferences.digitalocean.regions).toEqual([
      'nyc3',
      'sfo3',
      'ams3',
      'fra1',
    ]);
  });
});

describe('capacityPreferences.linode', () => {
  it('scales every default Standard plan one size up (db g6-standard-1, the rest g6-standard-2)', () => {
    expect(testConfig.e2e.capacityPreferences.linode.scaleTo).toEqual({
      'g6-standard-1': 'g6-standard-2',
      'g6-standard-2': 'g6-standard-4',
    });
  });

  it('carries the base-price Object-Storage-supporting regions subset', () => {
    expect(testConfig.e2e.capacityPreferences.linode.regions).toEqual([
      'us-iad',
      'us-ord',
      'fr-par',
      'us-sea',
    ]);
  });
});

describe('capacityPreferences.vultr', () => {
  it('scales every default plan one size up (compose and db vc2-1c-2gb, the rest vc2-2c-4gb, and their vhf fallbacks)', () => {
    expect(testConfig.e2e.capacityPreferences.vultr.scaleTo).toEqual({
      'vc2-1c-2gb': 'vc2-2c-4gb',
      'vhf-1c-2gb': 'vhf-2c-4gb',
      'vc2-2c-4gb': 'vc2-4c-8gb',
      'vhf-2c-4gb': 'vhf-3c-8gb',
    });
  });

  it('keeps ewr out (2026-11-30 experiment), lax first, and pins the HA standby to ord', () => {
    // Compute region ids, NOT cluster slugs (ewr→ewr1, ord→chi3, sjc→sjc1,
    // lax→lax1, ams→ams1 — VultrObjectStorageProvider.COMPUTE_TO_S3). The
    // list orders the primary only; the standby is the pin, because the
    // customer's default is ewr for a lax and an ord primary alike. Plan
    // availability FLUXES; the resolver's live check skips a primary region
    // that loses it. sjc stays for compose: the resolver skips it for k8s,
    // which Vultr does not run there (no NVMe block storage).
    expect(testConfig.e2e.capacityPreferences.vultr.regions).toEqual(['lax', 'ord', 'sjc', 'ams']);
    expect(testConfig.e2e.capacityPreferences.vultr.standbyRegion).toBe('ord');
  });
});

describe('capacityPreferences.scaleway', () => {
  it('scales the defaults (DEV1-M, DEV1-S), the BASIC3 baseline and PLAY2-PICO one size up', () => {
    // The matrix deploys what a customer gets by default, and on 2026-10-22
    // that is DEV1-M (the cheapest 4 GB candidate in every zone) for master
    // and worker, and DEV1-S (the cheapest 2 GB one) for compose and the db.
    // PLAY2-PICO is the 2 GB stock-out fallback.
    expect(testConfig.e2e.capacityPreferences.scaleway.scaleTo).toEqual({
      'DEV1-M': 'DEV1-L',
      'BASIC3-X2C-4G': 'BASIC3-X4C-8G',
      'DEV1-S': 'DEV1-M',
      'PLAY2-PICO': 'PLAY2-NANO',
    });
  });

  it('carries only ZONES that offer both pair members AND the DEV1-M fallback', () => {
    // Zones, not regions — Scaleway's Instance API is zone-scoped, and NO
    // type exists in all ten zones (live per-zone catalog 2026-08-09).
    // fr-par-3 / nl-ams-3 / pl-waw-* / it-mil-1 are deliberately absent:
    // BASIC3 or the DEV1 fallback is missing there, and it-mil's S3 region
    // has ONEZONE_IA only.
    // The order picks the primary zone only: the s2 standby goes where a
    // customer's deploy puts it (getDefaultStandbyRegion).
    expect(testConfig.e2e.capacityPreferences.scaleway.regions).toEqual([
      'fr-par-1',
      'nl-ams-1',
      'fr-par-2',
      'nl-ams-2',
    ]);
    expect(testConfig.e2e.capacityPreferences.scaleway.regions).not.toContain('fr-par-3');
    expect(testConfig.e2e.capacityPreferences.scaleway.regions).not.toContain('it-mil-1');
  });
});
