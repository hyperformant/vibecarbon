/**
 * k8s-ha across a failover when the two sides run different types.
 *
 * On the DigitalOcean 2026-10-22 catalog, sfo3 sells the -amd and -intel
 * Basic droplets and tor1 the plain and -intel ones, with no -amd. A new
 * deploy puts both sides on -intel (src/lib/sizing.js haRoleSets), but an
 * env whose primary is already on s-2vcpu-4gb-amd / s-1vcpu-2gb-amd (on
 * record from before that rule, or given with -server-type) gets a tor1
 * standby on the closest class tor1 sells, s-2vcpu-4gb-intel /
 * s-1vcpu-2gb-intel. After a failover the roles swap, and the reconverge
 * deploy must build each side on the types it already runs: the new primary
 * (tor1) never on the top-level -amd types, and the new standby (sfo3) never
 * on the old standby's -intel worker.
 *
 * Drives the real chain: the fan-out (haK8sProvisionClusters, with deployK3s
 * stubbed), the success save's per-side record (haSidesRecord), the failover
 * role swap (swapHaRoles) and the redeploy's read-back (haStacksFrom).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordedEnv } from '../../_shared/recorded-env.js';
import { seedCatalog } from '../helpers/catalog-fixtures.js';
import { type Config, projectConfigStore } from '../helpers/project-config-store.js';

const store = vi.hoisted(() => ({ current: null as ReturnType<typeof projectConfigStore> | null }));
vi.mock('../../../src/lib/config.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  loadProjectConfig: () => structuredClone(store.current?.state.disk ?? null),
  updateProjectConfig: (fn: (c: Record<string, unknown>) => unknown) =>
    store.current?.updateProjectConfig(fn),
}));

const deployK3s = vi.fn(async (opts: Record<string, unknown>) => {
  const cluster = {
    masterIp: opts.role === 'primary' ? '1.1.1.1' : '2.2.2.1',
    dbIp: opts.role === 'primary' ? '1.1.1.2' : '2.2.2.2',
    dbPrivateIp: '10.0.1.2',
    masterPrivateIp: '10.0.1.11',
    // No floatingIp: a DigitalOcean cluster takes traffic at its master.
  };
  (opts.onInfraReady as (i: unknown) => void)(cluster);
  (opts.onNamespaceReady as () => void)();
  if (opts.role === 'primary') (opts.onImageBuilt as (t: string) => void)('ref');
  return { ...cluster, kubeconfig: `/tmp/kc-${opts.role}` };
});
vi.mock('../../../src/lib/deploy/k8s/k3s.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/deploy/k8s/k3s.js')>()),
  deployK3s,
}));
vi.mock('../../../src/lib/deploy/k8s/ha/index.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/deploy/k8s/ha/index.js')>()),
  prepareReplicationTransport: vi.fn(async () => {}),
  configurePrimaryForReplication: vi.fn(async () => {}),
}));
vi.mock('../../../src/lib/deploy/k8s/ha/image-copy.js', () => ({
  copyAppImageToStandby: vi.fn(async () => ({ digest: 'sha256:aa', skipped: false })),
}));
vi.mock('@clack/prompts', async (orig) => ({
  ...(await orig<typeof import('@clack/prompts')>()),
  log: { info: vi.fn(), warn: vi.fn(), step: vi.fn(), success: vi.fn(), error: vi.fn() },
}));

const { DigitalOceanProvider } = await import('../../../src/lib/providers/digitalocean.js');
const { K8S_HA_EFFECTS } = await import('../../../src/lib/deploy/effects/k8s-ha.js');
const { haSidesRecord } = await import('../../../src/lib/deploy/orchestrator.js');
const { haStacksFrom } = await import('../../../src/lib/deploy/standby-types.js');
const { swapHaRoles } = await import('../../../src/lib/deploy/failover-guard.js');
const { SCALE_EFFECTS } = await import('../../../src/scale.js');
const { envIdentityOf } = await import('../../../src/lib/env-identity.js');
const clack = await import('@clack/prompts');

/** What the fan-out said about CPU classes (info and warn). */
function classLines() {
  return [...vi.mocked(clack.log.info).mock.calls, ...vi.mocked(clack.log.warn).mock.calls]
    .map(([m]) => String(m))
    .filter((m) => m.includes('CPU class'));
}

const AMD = { master: 's-2vcpu-4gb-amd', db: 's-1vcpu-2gb-amd', worker: 's-2vcpu-4gb-amd' };
const PLAIN = { master: 's-2vcpu-4gb', db: 's-1vcpu-2gb', worker: 's-2vcpu-4gb' };
const INTEL = {
  master: 's-2vcpu-4gb-intel',
  db: 's-1vcpu-2gb-intel',
  worker: 's-2vcpu-4gb-intel',
};

type Side = { masterServerType: string; dbServerType: string; workerServerType: string };

/** One fan-out with this env on disk, as the deploy wizard hands it over. */
async function fanOut(env: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  deployK3s.mockClear();
  const ctx: Record<string, unknown> = {
    s: { start: vi.fn(), stop: vi.fn(), message: vi.fn() },
    sharedSshKeyPath: '/k/deploy_key_prod',
    options: {
      provider: 'digitalocean',
      environment: 'prod',
      region: env.region,
      secondaryRegion: env.secondaryRegion,
      // The wizard's types: the env's top-level record, which a failover
      // leaves describing the side that was primary at the first deploy.
      masterServerType: env.masterServerType,
      dbServerType: env.dbServerType,
      workerServerType: env.workerServerType,
      serverType: env.workerServerType,
      minWorkers: 1,
      maxWorkers: 3,
      haStacks: haStacksFrom(env),
      ...extra,
    },
  };
  await K8S_HA_EFFECTS.haK8sProvisionClusters(ctx);
  const built = (role: string) => {
    const opts = deployK3s.mock.calls.find(([o]) => o.role === role)?.[0] as Record<string, string>;
    return {
      region: opts.region,
      masterServerType: opts.masterServerType,
      dbServerType: opts.dbServerType,
      workerServerType: opts.workerServerType,
    };
  };
  return {
    ctx,
    primary: built('primary'),
    standby: built('standby'),
  };
}

/** Persist the fan-out the way the success save does. */
function saveSuccess(ctx: Record<string, unknown>) {
  store.current?.updateProjectConfig((config: Config) => {
    const env = config.environments.prod;
    // The pair the fan-out recorded (k8sHaSideNode), as the orchestrator reads it.
    const nodes = ctx.nodes as never;
    env.ha = {
      ...(env.ha ?? {}),
      enabled: true,
      ...haSidesRecord('k8s-ha', nodes, { minWorkers: 1 }),
    };
  });
}

const sold = (region: string, type: string) =>
  Boolean(DigitalOceanProvider._locationTypes?.[region]?.has(type));

function expectSoldWhereBuilt(side: Side & { region: string }) {
  for (const type of [side.masterServerType, side.dbServerType, side.workerServerType]) {
    expect(sold(side.region, type), `${type} sold in ${side.region}`).toBe(true);
  }
}

describe('k8s-ha failover with mixed standby types (DigitalOcean sfo3 + tor1)', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    // The fan-out's dispatch diagnostics.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    store.current = projectConfigStore({
      projectName: 'myapp',
      environments: {
        // A k8s-ha pair as its deploy records it.
        prod: recordedEnv('k8s-ha', {
          provider: 'digitalocean',
          region: 'sfo3',
          secondaryRegion: 'tor1',
          masterServerType: AMD.master,
          dbServerType: AMD.db,
          workerServerType: AMD.worker,
          ha: { failoverRegion: 'tor1' },
        }),
      },
    });
  });
  afterEach(() => {
    restore();
    vi.restoreAllMocks();
  });

  it('first deploy: the class line once, a warning naming what works, never -server-type', async () => {
    vi.mocked(clack.log.info).mockClear();
    vi.mocked(clack.log.warn).mockClear();
    await fanOut(store.current?.state.disk.environments.prod);
    expect(classLines()).toEqual([
      'Standby server types adjusted for tor1: master=s-2vcpu-4gb-intel, ' +
        'db=s-1vcpu-2gb-intel, worker=s-2vcpu-4gb-intel; your standby runs a different CPU ' +
        'class from your primary (master: premium Intel in tor1, premium AMD in sfo3; db: ' +
        'premium Intel in tor1, premium AMD in sfo3; worker: premium Intel in tor1, premium ' +
        'AMD in sfo3), so a failover may run slower than your primary. Both locations sell ' +
        'premium Intel servers this size or larger: once this deploy finishes, run vibecarbon ' +
        'scale prod and pick premium Intel sizes for each role to put both sides on one class',
    ]);
    expect(vi.mocked(clack.log.warn)).toHaveBeenCalledTimes(1);
  });

  it('a redeploy that keeps the standby on record says nothing about classes', async () => {
    const first = await fanOut(store.current?.state.disk.environments.prod);
    saveSuccess(first.ctx);
    vi.mocked(clack.log.info).mockClear();
    vi.mocked(clack.log.warn).mockClear();
    await fanOut(store.current?.state.disk.environments.prod);
    expect(classLines()).toEqual([]);
  });

  it('first deploy: each side on types its own location sells', async () => {
    const first = await fanOut(store.current?.state.disk.environments.prod);
    expect(first.primary).toEqual({ region: 'sfo3', ...typesOf(AMD) });
    expect(first.standby).toEqual({ region: 'tor1', ...typesOf(INTEL) });
  });

  it('after swapHaRoles the reconverge deploy changes no type on either side', async () => {
    const first = await fanOut(store.current?.state.disk.environments.prod);
    saveSuccess(first.ctx);
    swapHaRoles('prod');

    const env = store.current?.state.disk.environments.prod;
    // The worker records moved with the roles.
    expect(env.ha.primary.workerServerType).toBe(INTEL.worker);
    expect(env.ha.standbyWorkerSpec.serverType).toBe(AMD.worker);

    const second = await fanOut(env);
    // The old standby (tor1) now serves; the old primary (sfo3) is the standby.
    expect(second.primary).toEqual({ ...first.standby });
    expect(second.standby).toEqual({ ...first.primary });
    expectSoldWhereBuilt(second.primary);
    expectSoldWhereBuilt(second.standby);

    // The record the next save writes keeps every type sold where it runs.
    saveSuccess(second.ctx);
    const after = store.current?.state.disk.environments.prod.ha;
    expectSoldWhereBuilt({
      region: after.primary.region,
      masterServerType: after.primary.masterServerType,
      dbServerType: after.primary.dbServerType,
      workerServerType: after.primary.workerServerType,
    });
    expectSoldWhereBuilt({
      region: after.standby.region,
      masterServerType: after.standby.masterServerType,
      dbServerType: after.standby.dbServerType,
      workerServerType: after.standbyWorkerSpec.serverType,
    });
  });

  it('destroy after a failover, then a redeploy: each side on its own types again', async () => {
    const first = await fanOut(store.current?.state.disk.environments.prod);
    saveSuccess(first.ctx);
    swapHaRoles('prod');
    // The top level now describes the serving primary.
    const env = store.current?.state.disk.environments.prod;
    expect(env).toMatchObject({
      region: 'tor1',
      masterServerType: INTEL.master,
      dbServerType: INTEL.db,
      workerServerType: INTEL.worker,
    });
    // destroy keeps the identity only (of ha, the tier's bit, none of the
    // pair's topology); the redeploy starts from it, as a pair again.
    const identity = envIdentityOf(env);
    expect(identity.ha).toEqual({ enabled: true });
    const rebuilt = await fanOut(identity);
    expect(rebuilt.primary).toEqual({ ...first.standby });
    // The rebuilt sfo3 standby follows the tor1 primary's class (-intel, sold
    // in both), not the -amd it ran before the failover.
    expect(rebuilt.standby).toEqual({ region: 'sfo3', ...typesOf(INTEL) });
    expectSoldWhereBuilt(rebuilt.primary);
    expectSoldWhereBuilt(rebuilt.standby);
  });

  it('a type scale sticks: no redeploy, before or after a failover, resizes either side back', async () => {
    const first = await fanOut(store.current?.state.disk.environments.prod);
    saveSuccess(first.ctx);
    // `scale -type`: every role on both clusters, to a type both locations sell.
    const X = 's-2vcpu-4gb-intel';
    const scaled = { region: '', masterServerType: X, dbServerType: X, workerServerType: X };
    await SCALE_EFFECTS.scaleUpdateK8sConfig({
      environment: 'prod',
      envConfig: store.current?.state.disk.environments.prod,
      newValues: { masterType: X, dbType: X, workerType: X },
      // Sold in both locations, so the standby took X too (settleStandbyScaleTypes).
      standbyValues: { masterType: X, dbType: X, workerType: X },
      isHA: true,
    });

    const redeploy = await fanOut(store.current?.state.disk.environments.prod);
    expect(redeploy.primary).toEqual({ ...scaled, region: 'sfo3' });
    expect(redeploy.standby).toEqual({ ...scaled, region: 'tor1' });
    saveSuccess(redeploy.ctx);

    swapHaRoles('prod');
    const after = await fanOut(store.current?.state.disk.environments.prod);
    expect(after.primary).toEqual({ ...scaled, region: 'tor1' });
    expect(after.standby).toEqual({ ...scaled, region: 'sfo3' });
  });

  it('failover -server-type: the new primary records the worker type it was provisioned with', () => {
    store.current?.updateProjectConfig((config: Config) => {
      config.environments.prod.ha = {
        primary: { stack: 'prod-primary', region: 'sfo3', workerServerType: AMD.worker },
        standby: { stack: 'prod-standby', region: 'tor1' },
        standbyWorkerSpec: { count: 1, serverType: PLAIN.worker },
      };
    });
    swapHaRoles('prod', { workerServerType: 's-4vcpu-8gb-intel' });
    const ha = store.current?.state.disk.environments.prod.ha;
    expect(ha.primary.workerServerType).toBe('s-4vcpu-8gb-intel');
    expect(ha.standbyWorkerSpec).toEqual({ count: 1, serverType: AMD.worker });
  });

  // A record behind the standby's servers (a scale that stopped before its
  // save): failover keeps what runs (failover-sizes.js) and the swap records
  // it, so the reconverge deploy builds the new primary on what it runs and
  // plans no resize from the stale record.
  it('failover records the sizes the promoted side runs, and the redeploy builds it on them', async () => {
    const first = await fanOut(store.current?.state.disk.environments.prod);
    saveSuccess(first.ctx);
    // Master and db both run other sizes than their record: each swap write
    // (master and db) is what carries its own into the new primary's record.
    const runs = { master: 's-4vcpu-8gb-intel', db: 's-2vcpu-4gb-intel', worker: INTEL.worker };
    const before = store.current?.state.disk.environments.prod.ha.standby;
    expect(before.masterServerType).toBe(INTEL.master);
    expect(before.dbServerType).toBe(INTEL.db);
    expect(runs.master).not.toBe(INTEL.master);
    expect(runs.db).not.toBe(INTEL.db);

    swapHaRoles('prod', {
      masterServerType: runs.master,
      dbServerType: runs.db,
      workerServerType: runs.worker,
    });
    const env = store.current?.state.disk.environments.prod;
    const promoted = {
      masterServerType: runs.master,
      dbServerType: runs.db,
      workerServerType: runs.worker,
    };
    expect(env.ha.primary).toMatchObject({ region: 'tor1', ...promoted });
    expect(env).toMatchObject(promoted);

    const second = await fanOut(env);
    expect(second.primary).toEqual({ region: 'tor1', ...promoted });
    expect(second.standby).toEqual({ ...first.primary });
  });

  it('a record without ha.primary.workerServerType swaps the top-level worker into the standby spec', () => {
    store.current?.updateProjectConfig((config: Config) => {
      config.environments.prod.ha = {
        primary: { stack: 'prod-primary', region: 'sfo3', masterServerType: AMD.master },
        standby: { stack: 'prod-standby', region: 'tor1', masterServerType: PLAIN.master },
        standbyWorkerSpec: { count: 1, serverType: PLAIN.worker },
      };
    });
    swapHaRoles('prod');
    const ha = store.current?.state.disk.environments.prod.ha;
    expect(ha.primary.workerServerType).toBe(PLAIN.worker);
    expect(ha.standby).not.toHaveProperty('workerServerType');
    expect(ha.standbyWorkerSpec).toEqual({ count: 1, serverType: AMD.worker });
  });
});

describe('k8s-ha first-deploy rerun with a different -standby-region', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    restore();
    vi.restoreAllMocks();
  });

  it('the fan-out re-resolves the standby for the new location, as the wizard did', async () => {
    // The skeleton save recorded the sfo3 standby types; no stack exists yet.
    const env = {
      region: 'nyc3',
      secondaryRegion: 'tor1',
      masterServerType: 's-2vcpu-4gb',
      dbServerType: 's-1vcpu-2gb',
      workerServerType: 's-2vcpu-4gb',
      ha: {
        standby: { masterServerType: AMD.master, dbServerType: AMD.db },
        standbyWorkerSpec: { serverType: AMD.worker },
      },
    };
    const run = await fanOut(env, { standbyRetargeted: true });
    expect(run.standby).toEqual({ region: 'tor1', ...typesOf(PLAIN) });
  });
});

function typesOf(t: { master: string; db: string; worker: string }) {
  return { masterServerType: t.master, dbServerType: t.db, workerServerType: t.worker };
}
