import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';
import { seedCatalog } from '../helpers/catalog-fixtures.js';

// compose-ha `scale -type X` replaces both servers. The primary's replacement
// is built on X and the standby's on X or its location's equivalent
// (haStandbyType, the pick a first deploy makes), settled from the live
// catalog before any server is built: the standby arm's create used to fail
// after the primary arm had moved. A type the primary's location does not
// sell, nothing fitting at the standby's, or no catalog refuses before the
// plan. A type the catalog does not list at all (a typo) refuses by name on
// every target, the standby-only scale too: it used to become the standby's
// role default there. Single compose is unchanged otherwise.
//
// DigitalOcean 2026-10-22: sfo3 sells the -amd and -intel Basic droplets,
// tor1 the plain and -intel ones, not -amd.

/** tor1's types of 4 vCPU and 8 GB, the largest it sold on 2026-10-22. */
const TOR1_4VCPU_8GB = ['s-4vcpu-8gb', 's-4vcpu-8gb-intel', 's-4vcpu-8gb-240gb-intel'];

/** A typo of sfo3's s-2vcpu-4gb-amd: no catalog lists it. */
const TYPO = 's-2vcpu-4gb-amdd';
const TYPO_ERROR =
  "s-2vcpu-4gb-amdd is not in DigitalOcean's server catalog, so nothing was changed";
const TYPO_HINT = 'run scale without -type to pick one from the list:\n  vibecarbon scale prod';

const errors: string[] = [];
const infos: string[] = [];
// Which server(s) to scale, when asked (without -y).
const target = vi.hoisted(() => ({ value: 'both' }));
vi.mock('@clack/prompts', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    select: async () => target.value,
    confirm: async () => true,
    intro() {},
    note() {},
    outro() {},
    spinner: () => ({ start() {}, stop() {}, message() {} }),
    log: {
      info: (msg: string) => infos.push(msg),
      warn() {},
      step() {},
      success() {},
      message() {},
      error: (msg: string) => errors.push(msg),
    },
  };
});

let projectConfig: Record<string, unknown> = {};
vi.mock('../../../src/lib/project-guard.js', () => ({
  assertInProjectDir: () => projectConfig,
}));
vi.mock('../../../src/lib/cli/intro.js', () => ({ introCommand: () => {} }));
vi.mock('../../../src/lib/operator-ip-gate.js', () => ({ requireOperatorIpAccess: vi.fn() }));
vi.mock('../../../src/lib/deploy/compose/server-state-sync.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  resolveServerStateOptions: async () => ({}),
}));
// The plan's effects are tested on their own (compose-ha-standby-arm.test.ts):
// here the scale stops at the plan, which receives the settled types.
vi.mock('../../../src/lib/deploy/plan/runner.js', () => ({ runPlan: vi.fn() }));
const keyDir = vi.hoisted(() => ({ path: '' }));
vi.mock('../../../src/lib/ssh.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  sshKeyPathFor: () => join(keyDir.path, 'deploy_key_prod'),
}));

const { run, settleStandbyScaleTypes } = await import('../../../src/scale.js');
const { runPlan } = await import('../../../src/lib/deploy/plan/runner.js');
const { DigitalOceanProvider } = await import('../../../src/lib/providers/digitalocean.js');

const pairEnv = {
  status: 'deployed',
  provider: 'digitalocean',
  deployMode: 'compose-ha',
  region: 'sfo3',
  secondaryRegion: 'tor1',
  serverType: 's-2vcpu-4gb-intel',
  servers: [
    { id: 1, ip: '203.0.113.10', stack: 'prod-primary', region: 'sfo3' },
    { id: 2, ip: '203.0.113.20', stack: 'prod-standby', region: 'tor1' },
  ],
  ha: { enabled: true, primary: { stack: 'prod-primary' }, standby: { stack: 'prod-standby' } },
};

const planCtx = () => vi.mocked(runPlan).mock.calls[0]?.[1] as Record<string, unknown>;

let restore: (() => void) | undefined;
beforeEach(() => {
  errors.length = 0;
  infos.length = 0;
  target.value = 'both';
  vi.mocked(runPlan).mockClear();
  keyDir.path = createTempDir('vc-scale-key-');
  writeFileSync(join(keyDir.path, 'deploy_key_prod.pub'), 'ssh-ed25519 AAAA test\n');
  projectConfig = { projectName: 'proj', environments: { prod: pairEnv } };
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  vi.spyOn(DigitalOceanProvider, 'promptApiToken').mockResolvedValue('tok' as never);
  // Never a real catalog read: a test that needs one seeds it first.
  vi.spyOn(DigitalOceanProvider, 'fetchServerTypes').mockResolvedValue(false as never);
});
afterEach(() => {
  restore?.();
  restore = undefined;
  cleanupTempDir(keyDir.path);
  vi.restoreAllMocks();
});

describe('compose-ha scale -type: both sides settled before any server is built', () => {
  it("a type the standby's location lacks: the standby is built on its equivalent there", async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    await run(['prod', '-y', '-type', 's-2vcpu-4gb-amd']);
    expect(errors).toEqual([]);
    expect(planCtx().newType).toBe('s-2vcpu-4gb-amd');
    expect(planCtx().standbyType).toBe('s-2vcpu-4gb-intel');
    expect(infos).toContain('Standby server types adjusted for tor1: compose=s-2vcpu-4gb-intel');
  });

  it("refuses a type the primary's location does not sell, before the plan", async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    await expect(run(['prod', '-y', '-type', 's-2vcpu-4gb'])).rejects.toThrow('exit 1');
    expect(errors).toEqual([
      "the primary's location sfo3 does not sell s-2vcpu-4gb, so the primary cannot be scaled to it",
    ]);
    expect(infos.at(-1)).toBe('pick a type sfo3 sells:\n  vibecarbon scale prod -type <type>');
    expect(runPlan).not.toHaveBeenCalled();
  });

  it('a type bigger than every candidate: the standby takes the smallest of at least its size there', async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    await run(['prod', '-y', '-type', 's-4vcpu-8gb-amd']);
    expect(errors).toEqual([]);
    expect(planCtx().newType).toBe('s-4vcpu-8gb-amd');
    // tor1 sells no -amd: premium Intel at the same size, not the 240 GB disk one.
    expect(planCtx().standbyType).toBe('s-4vcpu-8gb-intel');
    expect(infos).toContain('Standby server types adjusted for tor1: compose=s-4vcpu-8gb-intel');
  });

  it('refuses when nothing like the type is orderable at the standby, before the plan', async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean', {
      drop: { tor1: TOR1_4VCPU_8GB },
    });
    await expect(run(['prod', '-y', '-type', 's-4vcpu-8gb-amd'])).rejects.toThrow('exit 1');
    expect(errors).toEqual([
      "no server like s-4vcpu-8gb-amd is orderable in the standby's location tor1 right now, so the standby cannot be scaled to it",
    ]);
    expect(runPlan).not.toHaveBeenCalled();
  });

  it('refuses a type the catalog does not list, by name, before the plan', async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    await expect(run(['prod', '-y', '-type', TYPO])).rejects.toThrow('exit 1');
    expect(errors).toEqual([TYPO_ERROR]);
    expect(infos.at(-1)).toBe(TYPO_HINT);
    expect(runPlan).not.toHaveBeenCalled();
  });

  it('with no catalog, refuses before the plan and says how to get it', async () => {
    await expect(run(['prod', '-y', '-type', 's-2vcpu-4gb-amd'])).rejects.toThrow('exit 1');
    expect(errors).toEqual([
      "scale picks the standby's type for tor1 from DigitalOcean's live server catalog and could not read it, so nothing was changed",
    ]);
    expect(infos.at(-1)).toMatch(/^the catalog is read with your DigitalOcean API token/);
    expect(runPlan).not.toHaveBeenCalled();
  });
});

describe('compose-ha scale -type of the standby only', () => {
  it('refuses a type the catalog does not list, rather than the role default', async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    target.value = 'standby';
    await expect(run(['prod', '-type', TYPO])).rejects.toThrow('exit 1');
    expect(errors).toEqual([TYPO_ERROR]);
    expect(infos.at(-1)).toBe(TYPO_HINT);
    expect(runPlan).not.toHaveBeenCalled();
  });

  it('a listed type still settles as before', async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    target.value = 'standby';
    await run(['prod', '-type', 's-2vcpu-4gb-amd']);
    expect(errors).toEqual([]);
    expect(planCtx().standbyType).toBe('s-2vcpu-4gb-intel');
  });
});

describe('settleStandbyScaleTypes', () => {
  it('refuses a type the catalog does not list, with or without the primary', () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    for (const primaryRegion of [undefined, 'sfo3']) {
      const settle = () =>
        settleStandbyScaleTypes(DigitalOceanProvider, {
          environment: 'prod',
          primaryRegion,
          standbyRegion: 'tor1',
          types: { compose: TYPO },
        });
      expect(settle, String(primaryRegion)).toThrow(TYPO_ERROR);
    }
  });

  it('a standby-only scale (no primary region) checks the standby alone', () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    // sfo3 does not sell the plain type, but the primary is not being scaled.
    expect(
      settleStandbyScaleTypes(DigitalOceanProvider, {
        environment: 'prod',
        standbyRegion: 'tor1',
        types: { compose: 's-2vcpu-4gb' },
      }),
    ).toEqual({ compose: 's-2vcpu-4gb' });
    expect(infos).toEqual([]);
  });

  it('settles only the roles the scale changes', () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    expect(
      settleStandbyScaleTypes(DigitalOceanProvider, {
        environment: 'prod',
        primaryRegion: 'sfo3',
        standbyRegion: 'tor1',
        types: { master: undefined, db: 's-1vcpu-2gb-amd', worker: undefined },
      }),
    ).toEqual({ db: 's-1vcpu-2gb-intel' });
  });
});

describe('single compose scale -type is unchanged', () => {
  it('no catalog needed and no standby type', async () => {
    const { ha: _ha, secondaryRegion: _s, ...single } = pairEnv;
    projectConfig = {
      projectName: 'proj',
      environments: {
        prod: { ...single, deployMode: 'compose', servers: [{ id: 1, ip: '203.0.113.10' }] },
      },
    };
    await run(['prod', '-y', '-type', 's-4vcpu-8gb']);
    expect(errors).toEqual([]);
    expect(planCtx().newType).toBe('s-4vcpu-8gb');
    expect(planCtx().standbyType).toBeUndefined();
  });

  it('a type the catalog does not list is refused by name there too', async () => {
    const { ha: _ha, secondaryRegion: _s, ...single } = pairEnv;
    projectConfig = {
      projectName: 'proj',
      environments: {
        prod: { ...single, deployMode: 'compose', servers: [{ id: 1, ip: '203.0.113.10' }] },
      },
    };
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    await expect(run(['prod', '-y', '-type', TYPO])).rejects.toThrow('exit 1');
    expect(errors).toEqual([TYPO_ERROR]);
    expect(runPlan).not.toHaveBeenCalled();
  });
});
