/**
 * compose-HA must resolve the STANDBY's server type for the STANDBY's region.
 *
 * k8s-ha has always done this (effects/k8s-ha.js): an SKU stocked where the
 * primary lives is not necessarily stocked in the standby's region, and plan
 * availability FLUXES — Vultr's per-region plan list moved twice inside one
 * week (2026-08-08 vs 2026-08-19). compose-ha passed the primary's type
 * straight through to both stacks, so a DEFAULT deploy could place the primary
 * and then fail the standby, naming a region the operator never picked
 * (getDefaultStandbyRegion chose it).
 *
 * Same stop-early harness as compose-ha-default-server-type.test.ts: throwing
 * from generateSSHKeyPair halts the effect right after the server-type and
 * standby-region decisions, keeping the test off Pulumi/SSH/provider HTTP.
 */
import * as p from '@clack/prompts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedCatalog } from '../helpers/catalog-fixtures.js';

vi.mock('../../../src/lib/deploy/utils.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    generateSSHKeyPair: () => {
      throw new Error('STOP_AFTER_SERVER_TYPE_DECISION');
    },
  };
});

const { COMPOSE_HA_EFFECTS } = await import('../../../src/lib/deploy/effects/compose-ha.js');
const { HetznerProvider } = await import('../../../src/lib/providers/hetzner.js');

async function runDecision(opts: {
  serverType?: string;
  region?: string;
  secondary?: string;
  envConfig?: Record<string, unknown>;
}) {
  const ctx: Record<string, unknown> = {
    projectConfig: { projectName: 'testapp' },
    environment: 'production',
    sshKeyPath: '/tmp/never-created',
    region: opts.region ?? 'nbg1',
    secondaryRegion: opts.secondary,
    serverType: opts.serverType,
    apiToken: 'test-token',
    imageRef: 'ghcr.io/owner/repo:tag',
    envConfig: opts.envConfig ?? { provider: 'hetzner' },
    onProgress: () => {},
  };
  await expect(COMPOSE_HA_EFFECTS.haProvisionServers(ctx)).rejects.toThrow(
    'STOP_AFTER_SERVER_TYPE_DECISION',
  );
  return ctx;
}

describe('compose-ha standby server type', () => {
  it('routes the standby type through the provider resolver for the STANDBY region', async () => {
    // The bug was that this was never called at all — the primary's type went
    // to both stacks. Pin the call AND its arguments.
    const spy = vi.spyOn(HetznerProvider, 'resolveServerTypeForRegion');
    try {
      const ctx = await runDecision({ serverType: 'cpx31', region: 'nbg1' });
      // The compose role: a stock-out re-picks the compose role's type there.
      expect(spy).toHaveBeenCalledWith('cpx31', ctx.standbyRegion, 'compose');
      // Never the PRIMARY's region — that would resolve the wrong catalogue.
      expect(spy).not.toHaveBeenCalledWith('cpx31', 'nbg1', 'compose');
    } finally {
      spy.mockRestore();
    }
  });

  it('exposes the resolved type on ctx so later effects and config agree', async () => {
    const ctx = await runDecision({ serverType: 'cpx31' });
    expect(ctx.standbyServerType).toBeTruthy();
    expect(typeof ctx.standbyServerType).toBe('string');
  });

  it('leaves the PRIMARY type untouched', async () => {
    // Resolution is standby-only: the primary's region already stocks what the
    // operator asked for, and silently rewriting it would be a surprise.
    //
    // Deliberately uses an input the resolver CHANGES (cax11 -> x86). With a
    // type that resolves to itself this assertion passes even when the code
    // overwrites ctx.serverType, so it proved nothing — caught by mutating the
    // effect to assign both.
    const ctx = await runDecision({ serverType: 'cax11' });
    expect(ctx.standbyServerType).not.toBe('cax11');
    expect(ctx.serverType).toBe('cax11');
  });

  it('carries the ARM->x86 rescue onto the standby (amd64-only product)', async () => {
    // Belt-and-braces — the deploy prompt's assertAmd64ServerType normally
    // stops ARM earlier — but if one ever reaches here the standby must not be
    // provisioned on an arch the app image cannot run.
    const ctx = await runDecision({ serverType: 'cax11' });
    expect(String(ctx.standbyServerType).startsWith('cax')).toBe(false);
  });

  describe('against a live catalog', () => {
    const restores: Array<() => void> = [];
    afterEach(() => {
      for (const restore of restores.splice(0).reverse()) restore();
      vi.restoreAllMocks();
    });

    it('Review Focus 4: a cx23 primary in hel1 gets the fsn1 compose pick, and warns the classes differ', async () => {
      restores.push(seedCatalog(HetznerProvider, 'flux-hetzner-cx23-hel1'));
      const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
      const ctx = await runDecision({ serverType: 'cx23', region: 'hel1', secondary: 'fsn1' });
      expect(ctx.standbyServerType).toBe('cpx22');
      expect(warn).toHaveBeenCalledWith(
        'Standby server types adjusted for fsn1: compose=cpx22; your standby runs a different ' +
          'CPU class from your primary (compose: regular AMD (cpx) in fsn1, cost-optimized (cx) ' +
          'in hel1). Both locations sell regular AMD (cpx) servers this size or larger: once ' +
          'this deploy finishes, run vibecarbon scale production and pick a regular AMD (cpx) ' +
          'size to put both sides on one class',
      );
    });

    it('a primary type the standby sells: one line naming the shared class', async () => {
      restores.push(seedCatalog(HetznerProvider, '2026-10-22/hetzner'));
      const info = vi.spyOn(p.log, 'info').mockImplementation(() => {});
      const ctx = await runDecision({ serverType: 'cpx22', region: 'nbg1', secondary: 'fsn1' });
      expect(ctx.standbyServerType).toBe('cpx22');
      expect(info).toHaveBeenCalledWith(
        'Your primary (nbg1) and standby (fsn1) both run regular AMD (cpx) servers, the ' +
          'lowest-priced CPU class nbg1 and fsn1 both sell, so a failover lands on servers as ' +
          "fast as your primary's",
      );
    });

    it('a recorded standby type is kept as is', async () => {
      restores.push(seedCatalog(HetznerProvider, 'flux-hetzner-cx23-hel1'));
      const ctx = await runDecision({
        serverType: 'cx23',
        region: 'hel1',
        secondary: 'fsn1',
        envConfig: {
          provider: 'hetzner',
          servers: [
            { stack: 'production-primary', serverType: 'cx23', region: 'hel1' },
            { stack: 'production-standby', serverType: 'cpx32', region: 'fsn1' },
          ],
        },
      });
      expect(ctx.standbyServerType).toBe('cpx32');
    });

    it('DigitalOcean with no standby given pairs nyc3 with tor1, where the default size is stocked', async () => {
      const { DigitalOceanProvider } = await import('../../../src/lib/providers/digitalocean.js');
      restores.push(seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean'));
      const ctx = await runDecision({
        serverType: 's-2vcpu-4gb',
        region: 'nyc3',
        envConfig: { provider: 'digitalocean' },
      });
      expect(ctx.standbyRegion).toBe('tor1');
      expect(ctx.standbyServerType).toBe('s-2vcpu-4gb');
    });
  });
});
