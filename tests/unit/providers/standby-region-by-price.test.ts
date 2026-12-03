/**
 * The default HA standby location is the cheapest same-continent partner
 * (never the primary) where every role the standby places is orderable right
 * now, priced as servers plus billed IPv4 (src/lib/sizing.js
 * rankLocationsByPrice). Ties keep the conventional pair. With no catalog
 * loaded, or no partner that qualifies, the conventional pair stands and the
 * deploy wizard's refusal names the cause at type resolution.
 *
 * The standby's own server type, when the primary's type is not stocked in
 * the standby location, is the picker's choice for the role there, never an
 * unstocked default (the DigitalOcean sfo3 bug), and null when the role has
 * nothing orderable there.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';
import { seedCatalog } from '../helpers/catalog-fixtures.js';

const restores: Array<() => void> = [];
function seed(...args: Parameters<typeof seedCatalog>) {
  restores.push(seedCatalog(...args));
}
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
});

const DO_SFO3_4GB = ['s-2vcpu-4gb-amd', 's-2vcpu-4gb-intel'];
const DO_SFO3_2GB = ['s-1vcpu-2gb-amd', 's-1vcpu-2gb-intel'];
// The observability floor: compose at 4 GB, as these cases were written for.
const OBS = { compose: 4 };

describe('getDefaultStandbyRegion by price', () => {
  it('Hetzner 2026-10-22: EU ties keep the conventional partner', () => {
    seed(HetznerProvider, '2026-10-22/hetzner');
    expect(HetznerProvider.getDefaultStandbyRegion('nbg1')).toBe('fsn1');
    expect(HetznerProvider.getDefaultStandbyRegion('hel1')).toBe('fsn1'); // deterministic: REGION_CONTINENT order
    expect(HetznerProvider.getDefaultStandbyRegion('ash')).toBe('hil');
  });

  it('DigitalOcean 2026-10-22: nyc3 pairs with tor1, not the unstocked sfo3', () => {
    seed(DigitalOceanProvider, '2026-10-22/digitalocean');
    expect(DigitalOceanProvider.getDefaultStandbyRegion('nyc3')).toBe('tor1');
    expect(DigitalOceanProvider.getDefaultStandbyRegion('nyc3', ['master', 'db'])).toBe('tor1');
  });

  it('offline keeps the static pairs', () => {
    expect(DigitalOceanProvider._locationTypes).toBeFalsy();
    expect(DigitalOceanProvider.getDefaultStandbyRegion('nyc3')).toBe('sfo3');
    expect(HetznerProvider.getDefaultStandbyRegion('nbg1')).toBe('fsn1');
  });

  it('never the primary, and only a partner where every role is orderable', () => {
    seed(DigitalOceanProvider, '2026-10-22/digitalocean', {
      drop: { tor1: ['s-1vcpu-2gb', 's-1vcpu-2gb-intel'] },
    });
    // tor1 still sells a 4 GB compose box, so compose may pair there...
    expect(DigitalOceanProvider.getDefaultStandbyRegion('nyc3', ['compose'], {}, OBS)).toBe('tor1');
    // ...but its db role now only has the 4 GB last resort, so the master +
    // db standby is cheaper in sfo3 ($28 + $14 vs $24 + $24).
    expect(DigitalOceanProvider.getDefaultStandbyRegion('nyc3', ['master', 'db'])).toBe('sfo3');
  });

  it('no partner qualifies: the static pair stands (the refusal fires at type resolution)', () => {
    seed(DigitalOceanProvider, '2026-10-22/digitalocean', {
      drop: {
        sfo3: [...DO_SFO3_4GB, ...DO_SFO3_2GB],
        tor1: ['s-2vcpu-4gb', 's-2vcpu-4gb-intel'],
      },
    });
    expect(DigitalOceanProvider.getDefaultStandbyRegion('nyc3', ['compose'], {}, OBS)).toBe('sfo3');
  });

  it('a bigger primary type pairs with a partner that stocks it, not the tie-break pair', () => {
    // cpx32 (8 GB) is bigger than every compose candidate, so a standby where
    // it is not stocked has no fit (never shrunk). fsn1 is the conventional
    // pair for nbg1; with cpx32 gone there, hel1 is the one that fits.
    seed(HetznerProvider, '2026-10-22/hetzner', { drop: { fsn1: ['cpx32'] } });
    expect(HetznerProvider.getDefaultStandbyRegion('nbg1', ['compose'], { compose: 'cpx32' })).toBe(
      'hel1',
    );
    // Without the primary type, the 4 GB pick fits fsn1 and the pair stands.
    expect(HetznerProvider.getDefaultStandbyRegion('nbg1', ['compose'])).toBe('fsn1');
  });

  it('a stocked primary type keeps the conventional pair on a price tie', () => {
    seed(HetznerProvider, '2026-10-22/hetzner');
    expect(HetznerProvider.getDefaultStandbyRegion('nbg1', ['compose'], { compose: 'cpx32' })).toBe(
      'fsn1',
    );
  });
});

describe('a provider with compose candidates only', () => {
  // No registered provider is compose-only now, so a Scaleway subclass with
  // only ROLE_CANDIDATES.compose stands in for the path regionRoleDefaults
  // and cheapestStandbyRegion keep for one.
  class ComposeOnly extends ScalewayProvider {
    static ROLE_CANDIDATES = { compose: ['BASIC3-X2C-4G', 'DEV1-M', 'PLAY2-NANO'] };
  }

  it('answers composeType for all four role types, and keeps a same-continent standby', () => {
    const primary = 'fr-par-1';
    const offline = ComposeOnly.getDefaultStandbyRegion(primary);
    seed(ComposeOnly, '2026-10-22/scaleway');
    const defaults = ComposeOnly.getRegionDefaults(primary);
    expect(defaults.composeType).toBeTruthy();
    expect(defaults.masterType).toBe(defaults.composeType);
    expect(defaults.dbType).toBe(defaults.composeType);
    expect(defaults.workerType).toBe(defaults.composeType);
    const live = ComposeOnly.getDefaultStandbyRegion(primary);
    expect(live).not.toBe(primary);
    expect(ComposeOnly.REGION_CONTINENT[live]).toBe(ComposeOnly.REGION_CONTINENT[primary]);
    expect(ComposeOnly.getDefaultStandbyRegion(primary, ['master', 'db'])).toBe(offline);
  });
});

describe('Linode k8s-ha standby region', () => {
  const NO_VPC = LinodeProvider.K8S_UNSUPPORTED_REGIONS;
  const k8sRoles = ['master', 'db', 'worker'];

  it('never picks a region without a VPC, offline or live, for any primary', () => {
    const primaries = Object.keys(LinodeProvider.REGIONS).filter((r) => !NO_VPC.includes(r));
    for (const live of [false, true]) {
      if (live) seed(LinodeProvider, '2026-10-22/linode');
      for (const primary of primaries) {
        const standby = LinodeProvider.getDefaultStandbyRegion(primary, k8sRoles);
        expect(NO_VPC, `${primary} (live=${live}) -> ${standby}`).not.toContain(standby);
        expect(standby).not.toBe(primary);
      }
    }
  });

  it('compose-ha may still pair the VPC-less regions', () => {
    expect(LinodeProvider.getDefaultStandbyRegion('us-east', ['compose'])).toBe('us-southeast');
  });
});

describe('Vultr k8s-ha standby region', () => {
  const k8sRoles = ['master', 'db', 'worker'];

  it('a lax primary, whose conventional partner is sjc, gets a standby that runs Kubernetes, offline or live', () => {
    expect(VultrProvider.conventionalStandbyRegion('lax')).toBe('sjc');
    for (const live of [false, true]) {
      if (live) seed(VultrProvider, '2026-10-22/vultr');
      const standby = VultrProvider.getDefaultStandbyRegion('lax', k8sRoles);
      expect(standby, `live=${live}`).not.toBe('sjc');
      expect(standby, `live=${live}`).not.toBe('lax');
      expect(VultrProvider.k8sRegionProblem(standby), `live=${live}`).toBeNull();
      expect(VultrProvider.REGION_CONTINENT[standby]).toBe('na');
    }
  });

  it('never picks sjc for any primary, offline or live', () => {
    for (const live of [false, true]) {
      if (live) seed(VultrProvider, '2026-10-22/vultr');
      for (const primary of Object.keys(VultrProvider.REGIONS).filter((r) => r !== 'sjc')) {
        const standby = VultrProvider.getDefaultStandbyRegion(primary, k8sRoles);
        expect(standby, `${primary} (live=${live})`).not.toBe('sjc');
        expect(standby).not.toBe(primary);
      }
    }
  });

  it('compose-ha may still pair lax with sjc', () => {
    expect(VultrProvider.getDefaultStandbyRegion('lax', ['compose'])).toBe('sjc');
  });
});

describe('Scaleway k8s-ha standby region', () => {
  const k8sRoles = ['master', 'db', 'worker'];

  it('an fr-par-1 primary gets nl-ams-1 on the 2026-10-22 catalog', () => {
    seed(ScalewayProvider, '2026-10-22/scaleway');
    expect(ScalewayProvider.getDefaultStandbyRegion('fr-par-1', k8sRoles)).toBe('nl-ams-1');
  });

  it('every standby is another zone on the same continent, offline or live', () => {
    for (const live of [false, true]) {
      if (live) seed(ScalewayProvider, '2026-10-22/scaleway');
      for (const primary of Object.keys(ScalewayProvider.REGIONS)) {
        const standby = ScalewayProvider.getDefaultStandbyRegion(primary, k8sRoles);
        expect(standby, `${primary} (live=${live})`).not.toBe(primary);
        expect(ScalewayProvider.REGION_CONTINENT[standby]).toBe(
          ScalewayProvider.REGION_CONTINENT[primary],
        );
      }
    }
  });
});

describe('resolveServerTypeForRegion with a role', () => {
  it('a stocked type is kept as is', () => {
    seed(HetznerProvider, 'flux-hetzner-cx23-hel1');
    expect(HetznerProvider.resolveServerTypeForRegion('cpx12', 'fsn1', 'db')).toBe('cpx12');
    expect(HetznerProvider.resolveServerTypeForRegion('cpx32', 'fsn1', 'compose')).toBe('cpx32');
  });

  it('an unstocked type is re-picked for its role in the target location', () => {
    seed(HetznerProvider, 'flux-hetzner-cx23-hel1');
    expect(HetznerProvider.resolveServerTypeForRegion('cx23', 'fsn1', 'master')).toBe('cpx22');
    expect(HetznerProvider.resolveServerTypeForRegion('cx23', 'fsn1', 'compose')).toBe('cpx22');
    // Never smaller than the type it stands in for: a 4 GB db stays 4 GB.
    expect(HetznerProvider.resolveServerTypeForRegion('cx23', 'fsn1', 'db')).toBe('cpx22');
    // A 2 GB db is re-picked at the db floor.
    expect(HetznerProvider.resolveServerTypeForRegion('cpx11', 'fsn1', 'db')).toBe('cpx12');
  });

  it('DigitalOcean sfo3 gets the stocked twin, never the unstocked default', () => {
    seed(DigitalOceanProvider, '2026-10-22/digitalocean');
    expect(DigitalOceanProvider.resolveServerTypeForRegion('s-2vcpu-4gb', 'sfo3', 'compose')).toBe(
      's-2vcpu-4gb-amd',
    );
    expect(DigitalOceanProvider.resolveServerTypeForRegion('s-1vcpu-2gb', 'sfo3', 'db')).toBe(
      's-1vcpu-2gb-amd',
    );
  });

  it('nothing orderable for the role there: null, never an unstocked type', () => {
    seed(DigitalOceanProvider, '2026-10-22/digitalocean', { drop: { sfo3: DO_SFO3_4GB } });
    expect(
      DigitalOceanProvider.resolveServerTypeForRegion('s-2vcpu-4gb', 'sfo3', 'compose'),
    ).toBeNull();
    expect(DigitalOceanProvider.resolveServerTypeForRegion('s-2vcpu-4gb', 'sfo3')).toBeNull();
  });

  it('a type bigger than every candidate is not shrunk: null, so the deploy refuses', () => {
    seed(HetznerProvider, '2026-10-22/hetzner', { drop: { fsn1: ['cpx32'] } });
    expect(HetznerProvider.resolveServerTypeForRegion('cpx32', 'fsn1', 'compose')).toBeNull();
  });

  it('offline the requested type is assumed placeable', () => {
    expect(DigitalOceanProvider.resolveServerTypeForRegion('s-2vcpu-4gb', 'sfo3', 'compose')).toBe(
      's-2vcpu-4gb',
    );
  });
});
