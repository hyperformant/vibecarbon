import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedCatalog } from '../helpers/catalog-fixtures.js';

// k8s `scale -type X` resizes the cluster. On k8s-ha the primary takes X and
// the standby X or its own location's equivalent (haStandbyType, the pick a
// first deploy makes), both settled from the live catalog before anything
// changes: a type the primary's location does not sell, nothing fitting at
// the standby's, or no catalog at all is refused before any Pulumi run. Plain
// k8s refuses a type its location does not sell when the catalog is loaded,
// and with no catalog behaves as before. A type the catalog does not list at
// all (a typo) refuses by name on both tiers, never a standby role default.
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
vi.mock('@clack/prompts', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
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
vi.mock('../../../src/lib/iac/converge-cluster.js', () => ({
  convergeClusterInfra: vi.fn(async () => ({ outputs: {} })),
}));
vi.mock('../../../src/lib/operator-ip-gate.js', () => ({ requireOperatorIpAccess: vi.fn() }));
// The plan's effects are tested on their own: here the scale stops at the
// plan, which receives the settled types.
vi.mock('../../../src/lib/deploy/plan/runner.js', () => ({ runPlan: vi.fn() }));
vi.mock('../../../src/lib/providers/index.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  // No saved token: the catalog is whatever the test seeds or fetches.
  return { ...actual, resolveProviderToken: () => null };
});

const { run } = await import('../../../src/scale.js');
const { convergeClusterInfra } = await import('../../../src/lib/iac/converge-cluster.js');
const { runPlan } = await import('../../../src/lib/deploy/plan/runner.js');
const { DigitalOceanProvider } = await import('../../../src/lib/providers/digitalocean.js');

const env = {
  status: 'deployed',
  provider: 'digitalocean',
  deployMode: 'kubernetes',
  region: 'sfo3',
  secondaryRegion: 'tor1',
  masterServerType: 's-2vcpu-4gb-amd',
  dbServerType: 's-1vcpu-2gb-amd',
  workerServerType: 's-2vcpu-4gb-amd',
  ha: {
    enabled: true,
    primary: { stack: 'prod-primary', region: 'sfo3' },
    standby: { stack: 'prod-standby', region: 'tor1' },
  },
};
const { ha: _ha, secondaryRegion: _s, ...single } = env;

/** The ctx the scale handed its plan. */
const planCtx = () => vi.mocked(runPlan).mock.calls[0]?.[1] as Record<string, unknown>;

let restore: (() => void) | undefined;
beforeEach(() => {
  errors.length = 0;
  infos.length = 0;
  vi.mocked(convergeClusterInfra).mockClear();
  vi.mocked(runPlan).mockClear();
  projectConfig = { projectName: 'proj', environments: { prod: env } };
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  vi.spyOn(DigitalOceanProvider, 'promptApiToken').mockResolvedValue('tok' as never);
  // Never a real catalog read: a test that needs one seeds it here.
  vi.spyOn(DigitalOceanProvider, 'fetchServerTypes').mockResolvedValue(false as never);
});
afterEach(() => {
  restore?.();
  restore = undefined;
  vi.restoreAllMocks();
});

describe('k8s-ha scale -type: each side settled before anything changes', () => {
  it("a type the standby's location lacks: the standby takes its equivalent there", async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    await run(['prod', '-y', '-type', 's-2vcpu-4gb-amd']);
    expect(errors).toEqual([]);
    const ctx = planCtx();
    expect(ctx.newValues).toEqual({
      masterType: 's-2vcpu-4gb-amd',
      dbType: 's-2vcpu-4gb-amd',
      workerType: 's-2vcpu-4gb-amd',
    });
    // tor1 sells no -amd: each role's pick there, as a first deploy makes it.
    expect(ctx.standbyValues).toEqual({
      masterType: 's-2vcpu-4gb-intel',
      dbType: 's-2vcpu-4gb',
      workerType: 's-2vcpu-4gb-intel',
    });
    expect(infos).toContain(
      'Standby server types adjusted for tor1: master=s-2vcpu-4gb-intel, db=s-2vcpu-4gb, worker=s-2vcpu-4gb-intel',
    );
    expect(convergeClusterInfra).not.toHaveBeenCalled();
  });

  it('a type both locations sell: both sides take it', async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    await run(['prod', '-y', '-type', 's-4vcpu-8gb-intel']);
    expect(errors).toEqual([]);
    expect(planCtx().standbyValues).toEqual(planCtx().newValues);
    expect(infos.join('\n')).not.toContain('Standby server types adjusted');
  });

  it("refuses a type the primary's own location does not sell, before the plan", async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    // tor1 sells the plain type, sfo3 (the primary) does not.
    await expect(run(['prod', '-y', '-type', 's-4vcpu-8gb'])).rejects.toThrow('exit 1');
    expect(errors).toEqual([
      "the primary's location sfo3 does not sell s-4vcpu-8gb, so the primary cannot be scaled to it",
    ]);
    expect(infos.at(-1)).toBe('pick a type sfo3 sells:\n  vibecarbon scale prod -type <type>');
    expect([...errors, ...infos].join('\n')).not.toContain('—');
    expect(runPlan).not.toHaveBeenCalled();
    expect(convergeClusterInfra).not.toHaveBeenCalled();
  });

  it('a type bigger than every candidate: the standby takes the smallest of at least its size there', async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    await run(['prod', '-y', '-type', 's-4vcpu-8gb-amd']);
    expect(errors).toEqual([]);
    // tor1 sells no -amd, and no role candidate is that big: each role takes
    // tor1's premium Intel at the same size, from the whole catalog.
    expect(planCtx().standbyValues).toEqual({
      masterType: 's-4vcpu-8gb-intel',
      dbType: 's-4vcpu-8gb-intel',
      workerType: 's-4vcpu-8gb-intel',
    });
    expect(convergeClusterInfra).not.toHaveBeenCalled();
  });

  it('refuses when nothing like the type is orderable at the standby, before the plan', async () => {
    // tor1 without its 4 vCPU / 8 GB sizes sells nothing that big.
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean', {
      drop: { tor1: TOR1_4VCPU_8GB },
    });
    await expect(run(['prod', '-y', '-type', 's-4vcpu-8gb-amd'])).rejects.toThrow('exit 1');
    expect(errors).toEqual([
      "no server like s-4vcpu-8gb-amd is orderable in the standby's location tor1 right now, so the standby cannot be scaled to it",
    ]);
    expect(infos.at(-1)).toBe('pick another type:\n  vibecarbon scale prod -type <type>');
    expect(runPlan).not.toHaveBeenCalled();
    expect(convergeClusterInfra).not.toHaveBeenCalled();
  });

  it('with no catalog, reads it with the token, then settles', async () => {
    vi.mocked(DigitalOceanProvider.fetchServerTypes).mockImplementation((async () => {
      restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
      return true;
    }) as never);
    await run(['prod', '-y', '-type', 's-2vcpu-4gb-amd']);
    expect(DigitalOceanProvider.fetchServerTypes).toHaveBeenCalledWith('tok');
    expect(errors).toEqual([]);
    expect(planCtx().standbyValues).toMatchObject({ workerType: 's-2vcpu-4gb-intel' });
  });

  it('refuses a type the catalog does not list, by name, before the plan', async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    await expect(run(['prod', '-y', '-type', TYPO])).rejects.toThrow('exit 1');
    expect(errors).toEqual([TYPO_ERROR]);
    expect(infos.at(-1)).toBe(TYPO_HINT);
    expect(runPlan).not.toHaveBeenCalled();
    expect(convergeClusterInfra).not.toHaveBeenCalled();
  });

  it('with no catalog, reads it with the token, then refuses the typo by name', async () => {
    vi.mocked(DigitalOceanProvider.fetchServerTypes).mockImplementation((async () => {
      restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
      return true;
    }) as never);
    await expect(run(['prod', '-y', '-type', TYPO])).rejects.toThrow('exit 1');
    expect(errors).toEqual([TYPO_ERROR]);
    expect(runPlan).not.toHaveBeenCalled();
  });

  it('with no catalog to read, refuses before the plan and says how to get it', async () => {
    await expect(run(['prod', '-y', '-type', 's-4vcpu-8gb-amd'])).rejects.toThrow('exit 1');
    expect(errors).toEqual([
      "scale picks the standby's type for tor1 from DigitalOcean's live server catalog and could not read it, so nothing was changed",
    ]);
    expect(infos.at(-1)).toBe(
      "the catalog is read with your DigitalOcean API token: check it with vibecarbon configure and that DigitalOcean's API answers, then scale again",
    );
    expect(runPlan).not.toHaveBeenCalled();
    expect(convergeClusterInfra).not.toHaveBeenCalled();
  });
});

describe('plain k8s scale -type is unchanged', () => {
  beforeEach(() => {
    projectConfig = { projectName: 'proj', environments: { prod: single } };
  });

  it('refuses a type its location does not sell', async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    await expect(run(['prod', '-y', '-type', 's-4vcpu-8gb'])).rejects.toThrow('exit 1');
    expect(errors).toEqual([
      "the cluster's location sfo3 does not sell s-4vcpu-8gb, so the cluster cannot be scaled to it",
    ]);
    expect(infos.at(-1)).toMatch(/a type sfo3 sells/);
    expect([...errors, ...infos].join('\n')).not.toContain('—');
    expect(DigitalOceanProvider.promptApiToken).not.toHaveBeenCalled();
  });

  it('refuses a type the catalog does not list, by name', async () => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    await expect(run(['prod', '-y', '-type', TYPO])).rejects.toThrow('exit 1');
    expect(errors).toEqual([TYPO_ERROR]);
    expect(infos.at(-1)).toBe(TYPO_HINT);
    expect(runPlan).not.toHaveBeenCalled();
  });

  it('with no catalog loaded, scales as before: no catalog read, no standby types', async () => {
    await run(['prod', '-y', '-type', 's-4vcpu-8gb']);
    expect(errors).toEqual([]);
    expect(DigitalOceanProvider.fetchServerTypes).not.toHaveBeenCalled();
    expect(planCtx().newValues).toMatchObject({ workerType: 's-4vcpu-8gb' });
    expect(planCtx().standbyValues).toEqual({});
  });

  it('still needs the token for a type change', async () => {
    vi.mocked(DigitalOceanProvider.promptApiToken).mockResolvedValue(null as never);
    await expect(run(['prod', '-y', '-type', 's-4vcpu-8gb'])).rejects.toThrow('exit 1');
    expect(errors).toEqual(['API token required for server type changes']);
  });
});
