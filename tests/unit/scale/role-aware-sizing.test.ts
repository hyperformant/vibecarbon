import { beforeEach, describe, expect, it, vi } from 'vitest';
import { secretValues } from '../../_shared/secret-manifest.js';
import { type Config as ConfigJson, projectConfigStore } from '../helpers/project-config-store.js';

// Task 11: role-aware HA scale sizing. Stacks are cluster IDENTITIES named at
// birth ("<env>-primary" / "<env>-standby"); ROLES flip at failover, persisted
// under envConfig.ha.{primary,standby}.stack (Task 6/7). A scale run after a
// failover must:
//   1. Resolve the two stacks/regions to converge from the persisted role
//      mapping (not the stack-birth `${environment}-primary/-standby` names),
//      falling back to those names only when no mapping is persisted yet.
//   2. Force the ACTING-standby invocation to minWorkers:0/maxWorkers:0 —
//      the pilot-light cluster must never be re-warmed by a routine scale —
//      while the acting-primary keeps envConfig's persisted sizing.
//   3. Persist a `-type` change into envConfig.ha.standbyWorkerSpec.serverType
//      so the NEXT failover provisions the new hardware.
//   4. Gate the standby's app-tier pod-Ready wait off the ROLE the cluster is
//      currently playing, not a suffix sniff over the (possibly swapped)
//      stack name.

vi.mock('@clack/prompts', async (orig) =>
  (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['info', 'warn', 'error', 'step', 'success'],
    spinner: true,
    fns: ['note', 'outro'],
  }),
);

vi.mock('node:fs', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    existsSync: vi.fn(() => true),
  };
});

vi.mock('../../../src/lib/deploy/k8s/kubelet-liveness.js', () => ({
  waitForKubeletsRenewing: vi.fn(),
}));

vi.mock('../../../src/lib/iac/converge-cluster.js', () => ({
  convergeClusterInfra: vi.fn(async () => ({ outputs: {} })),
}));

// Fixture representing the carbon-autoscaler-config Secret's config.json
// BEFORE a scale re-patch — mirrors renderCarbonAutoscalerConfig's shape
// (Task 8) without importing k3s.js (which pulls in Pulumi/provider modules
// this test doesn't need). Every `get secret ... config.json` call returns
// the SAME base fixture, base64-encoded like a real Secret's .data value —
// the re-patch mutates it independently per invocation (primary vs standby).
const BASE_CA_CONFIG = {
  provider: 'hetzner',
  providerIdPrefix: 'hcloud://',
  clusterName: 'proj-prod',
  nodeGroups: {
    'worker-pool': {
      minSize: 0,
      maxSize: 1,
      serverType: 'cx22',
      region: 'nbg1',
      image: 'ubuntu-26.04',
      cloudInit: '#cloud-config\n',
      serverLabels: { 'cluster-autoscaler/node': 'worker-pool' },
      nodeLabels: {},
      taints: [],
      podsPerNode: 110,
    },
  },
  sshKeyName: 'proj-prod-nbg1-key',
  firewallName: 'proj-prod-firewall',
  networkName: 'proj-prod-network',
};

vi.mock('../../../src/lib/command.js', () => ({
  runCommand: vi.fn((args: unknown) => {
    if (!Array.isArray(args)) return '';
    if (args.includes('get') && args.includes('secret')) {
      const jsonpathArg = args.find((a) => typeof a === 'string' && a.startsWith('jsonpath='));
      if (jsonpathArg === 'jsonpath={.data.config\\.json}') {
        return Buffer.from(JSON.stringify(BASE_CA_CONFIG)).toString('base64');
      }
      if (jsonpathArg === 'jsonpath={.data.token}') {
        return Buffer.from('tok-secret').toString('base64');
      }
    }
    return '';
  }),
}));

const store = projectConfigStore();
vi.mock('../../../src/lib/config.js', () => ({
  updateProjectConfig: (fn: (c: Record<string, unknown>) => unknown) =>
    store.updateProjectConfig(fn),
}));

const { SCALE_EFFECTS } = await import('../../../src/scale.js');
const { waitForKubeletsRenewing } = await import('../../../src/lib/deploy/k8s/kubelet-liveness.js');
const { convergeClusterInfra } = await import('../../../src/lib/iac/converge-cluster.js');
const { runCommand } = await import('../../../src/lib/command.js');

const Provider = {
  K8S_ASSETS: { csiNodeDaemonSet: 'daemonset/hcloud-csi-node' },
  k8sAutoscalerEnv: () => ({}),
};

const baseApplyCtx = {
  environment: 'prod',
  projectConfig: { projectName: 'proj' },
  apiToken: 'tok',
  Provider,
  infraChanges: ['workerType'],
  changes: ['workerType'],
  newValues: { workerType: 'cx33' },
  // The standby's types, settled for its location by scaleK8s
  // (settleStandbyScaleTypes); plain k8s never reads them.
  standbyValues: { workerType: 'cx33' },
  currentWorkerType: 'cx22',
};

/** k8s-ha: the plan resizes the standby, then the primary (scale-plan.js). */
async function applyBothSides(ctx: Record<string, unknown>) {
  await SCALE_EFFECTS.scaleApplyK8sChanges(ctx, { side: 'standby' });
  await SCALE_EFFECTS.scaleApplyK8sChanges(ctx, { side: 'primary' });
}

/** Each converge call's input, by the side it was made for. */
const convergedBySide = () =>
  Object.fromEntries(
    vi
      .mocked(convergeClusterInfra)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .map((call) => [call.side as string, call]),
  );

describe('scaleApplyK8sChanges — role-aware HA stack/region resolution', () => {
  beforeEach(() => {
    vi.mocked(convergeClusterInfra).mockClear();
    vi.mocked(runCommand).mockClear();
  });

  it('targets the ACTING stacks/regions from a swapped ha mapping, forcing the standby to 0/0 workers', async () => {
    const envConfig = {
      minWorkers: 3,
      maxWorkers: 6,
      ha: {
        // A prior failover swapped roles: the physically "-standby"-named
        // stack now serves primary, and vice versa.
        primary: { stack: 'prod-standby', region: 'ash' },
        standby: { stack: 'prod-primary', region: 'nbg1' },
      },
    };
    await applyBothSides({
      ...baseApplyCtx,
      envConfig,
      region: 'nbg1',
      secondaryRegion: 'ash',
      isHA: true,
    });

    expect(convergeClusterInfra).toHaveBeenCalledTimes(2);
    const { primary: primaryCall, standby: standbyCall } = convergedBySide();

    expect(primaryCall.clusterEnv).toBe('prod-standby');
    expect(primaryCall.clusterRegion).toBe('ash');
    expect(primaryCall.overrides).toEqual({ workerType: 'cx33' });

    expect(standbyCall.clusterEnv).toBe('prod-primary');
    expect(standbyCall.clusterRegion).toBe('nbg1');
    expect(standbyCall.overrides).toEqual({
      workerType: 'cx33',
      minWorkers: 0,
      maxWorkers: 0,
    });
  });

  it('falls back to stack-birth defaults when no ha mapping is persisted yet', async () => {
    const envConfig = { minWorkers: 2, maxWorkers: 4 };
    await applyBothSides({
      ...baseApplyCtx,
      envConfig,
      region: 'nbg1',
      secondaryRegion: 'ash',
      isHA: true,
    });

    const { primary: primaryCall, standby: standbyCall } = convergedBySide();
    expect(primaryCall.clusterEnv).toBe('prod-primary');
    expect(primaryCall.clusterRegion).toBe('nbg1');
    expect(standbyCall.clusterEnv).toBe('prod-standby');
    expect(standbyCall.clusterRegion).toBe('ash');
    expect(standbyCall.overrides).toEqual(
      expect.objectContaining({ minWorkers: 0, maxWorkers: 0 }),
    );
  });

  it('the acting-primary keeps envConfig sizing (no min/max override forced)', async () => {
    const envConfig = {
      minWorkers: 3,
      maxWorkers: 6,
      ha: {
        primary: { stack: 'prod-primary', region: 'nbg1' },
        standby: { stack: 'prod-standby', region: 'ash' },
      },
    };
    await applyBothSides({
      ...baseApplyCtx,
      envConfig,
      region: 'nbg1',
      secondaryRegion: 'ash',
      isHA: true,
    });
    const { primary: primaryCall } = convergedBySide();
    expect((primaryCall.overrides as Record<string, unknown>).minWorkers).toBeUndefined();
    expect((primaryCall.overrides as Record<string, unknown>).maxWorkers).toBeUndefined();
  });

  it('non-HA scale converges a single cluster keyed on the bare environment name', async () => {
    const envConfig = { minWorkers: 1, maxWorkers: 2 };
    await SCALE_EFFECTS.scaleApplyK8sChanges({
      ...baseApplyCtx,
      envConfig,
      region: 'nbg1',
      secondaryRegion: undefined,
      isHA: false,
    });
    expect(convergeClusterInfra).toHaveBeenCalledTimes(1);
    const [call] = vi
      .mocked(convergeClusterInfra)
      .mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(call.clusterEnv).toBe('prod');
    expect(call.clusterRegion).toBe('nbg1');
  });

  it('re-patches the standby carbon-autoscaler config to the DORMANT bounds (primary floor:max), never 0:0', async () => {
    const envConfig = {
      minWorkers: 3,
      maxWorkers: 6,
      ha: {
        primary: { stack: 'prod-primary', region: 'nbg1' },
        standby: { stack: 'prod-standby', region: 'ash' },
      },
    };
    await applyBothSides({
      ...baseApplyCtx,
      envConfig,
      region: 'nbg1',
      secondaryRegion: 'ash',
      isHA: true,
    });

    // Finds the `kubectl apply -f -` call for this clusterEnv and decodes
    // the worker-pool node group off the re-applied config.json (see
    // carbonAutoscalerSecretYaml in src/lib/deploy/k8s/autoscaler-secret.js).
    const findAppliedWorkerPool = (clusterEnv: string) => {
      const call = vi
        .mocked(runCommand)
        .mock.calls.find(
          ([args, options]) =>
            Array.isArray(args) &&
            args.includes('apply') &&
            args.some((a) => typeof a === 'string' && a.includes(`kubeconfig-${clusterEnv}`)) &&
            typeof (options as { input?: string } | undefined)?.input === 'string',
        );
      if (!call) return null;
      const configJson = secretValues((call[1] as { input: string }).input)['config.json'];
      if (!configJson) return null;
      return JSON.parse(configJson).nodeGroups['worker-pool'];
    };

    // Primary keeps envConfig sizing: min=3 max=6 → CA ceiling = max-min = 3.
    expect(findAppliedWorkerPool('prod-primary')).toMatchObject({ maxSize: 3, serverType: 'cx33' });
    // Standby's Pulumi floor is 0/0, but its CA config keeps the DORMANT
    // bounds a failover relies on: min = the primary's floor (envConfig
    // minWorkers=3), max = the primary's max (envConfig maxWorkers=6) → the
    // same maxSize=3 ceiling deploy rendered, at the new type. Rendering it
    // 0:0 (the old bug) would leave a promoted standby's CA unable to spawn a
    // single worker.
    expect(findAppliedWorkerPool('prod-standby')).toMatchObject({ maxSize: 3, serverType: 'cx33' });
  });

  it('preserves the token key verbatim across a re-patch (never re-derived from ctx.apiToken)', async () => {
    const envConfig = { minWorkers: 1, maxWorkers: 2 };
    await SCALE_EFFECTS.scaleApplyK8sChanges({
      ...baseApplyCtx,
      envConfig,
      region: 'nbg1',
      secondaryRegion: undefined,
      isHA: false,
    });

    const applyCall = vi
      .mocked(runCommand)
      .mock.calls.find(
        ([args, options]) =>
          Array.isArray(args) &&
          args.includes('apply') &&
          typeof (options as { input?: string } | undefined)?.input === 'string',
      );
    if (!applyCall) throw new Error('expected an `apply -f -` call with input');
    const { token } = secretValues((applyCall[1] as { input: string }).input);
    // 'tok-secret' is the base64-decoded value the mocked `get secret ...
    // jsonpath={.data.token}` call returns — round-tripped, not re-derived
    // from ctx.apiToken ('tok' in baseApplyCtx).
    expect(token).toBe('tok-secret');
  });

  it("re-writes the provider's autoscaler env keys: an apply without one would remove it", async () => {
    const envConfig = { minWorkers: 1, maxWorkers: 2 };
    const k8sAutoscalerEnv = vi.fn(() => ({ SCALEWAY_DEFAULT_PROJECT_ID: 'proj-uuid' }));
    await SCALE_EFFECTS.scaleApplyK8sChanges({
      ...baseApplyCtx,
      Provider: { ...Provider, k8sAutoscalerEnv },
      envConfig,
      region: 'fr-par-1',
      secondaryRegion: undefined,
      isHA: false,
    });

    // Read once, before anything changed, and handed to the re-patch.
    expect(k8sAutoscalerEnv).toHaveBeenCalledTimes(1);
    const applyCall = vi
      .mocked(runCommand)
      .mock.calls.find(
        ([args, options]) =>
          Array.isArray(args) &&
          args.includes('apply') &&
          typeof (options as { input?: string } | undefined)?.input === 'string',
      );
    if (!applyCall) throw new Error('expected an `apply -f -` call with input');
    expect(secretValues((applyCall[1] as { input: string }).input)).toMatchObject({
      SCALEWAY_DEFAULT_PROJECT_ID: 'proj-uuid',
    });
  });

  it('Scaleway without SCALEWAY_DEFAULT_PROJECT_ID: a bounds-only scale refuses before it changes or records anything', async () => {
    const { runPlan } = await import('../../../src/lib/deploy/plan/runner.js');
    const { planScale } = await import('../../../src/lib/deploy/plan/scale-plan.js');
    const { ScalewayProvider } = await import('../../../src/lib/providers/scaleway.js');
    vi.stubEnv('SCALEWAY_ACCESS_KEY', 'SCWABCDEFGHIJKLMNOPQ');
    vi.stubEnv('SCALEWAY_DEFAULT_PROJECT_ID', '');
    delete process.env.SCALEWAY_DEFAULT_PROJECT_ID;
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    // The refusal names the variable (the clack log is silenced here).
    expect(() => ScalewayProvider.k8sAutoscalerEnv()).toThrow('SCALEWAY_DEFAULT_PROJECT_ID');
    const envConfig = { minWorkers: 1, maxWorkers: 3, region: 'fr-par-1' };
    store.reset({ projectName: 'proj', environments: { prod: envConfig } });
    try {
      await expect(
        runPlan(
          planScale('k8s'),
          {
            ...baseApplyCtx,
            Provider: { ...Provider, k8sAutoscalerEnv: () => ScalewayProvider.k8sAutoscalerEnv() },
            projectConfig: { projectName: 'proj', environments: { prod: envConfig } },
            envConfig,
            region: 'fr-par-1',
            secondaryRegion: undefined,
            isHA: false,
            apiToken: null,
            infraChanges: [],
            changes: ['workerBounds'],
            newValues: { minWorkers: 1, maxWorkers: 5 },
          },
          SCALE_EFFECTS,
        ),
      ).rejects.toThrow('[step:apply-scale-changes] process.exit(1)');
    } finally {
      exit.mockRestore();
      vi.unstubAllEnvs();
    }

    expect(convergeClusterInfra).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
    expect(store.state.writes).toEqual([]);
  });
});

describe('scaleApplyK8sChanges: each cluster keeps its own recorded types for the roles a scale does not change', () => {
  // DigitalOcean 2026-10-22: sfo3 sells only the -amd Basic droplets, tor1
  // only the plain ones. The top level describes the first primary.
  const AMD = { master: 's-2vcpu-4gb-amd', db: 's-1vcpu-2gb-amd', worker: 's-2vcpu-4gb-amd' };
  const PLAIN = { master: 's-2vcpu-4gb', db: 's-1vcpu-2gb', worker: 's-2vcpu-4gb' };
  const mixed = (swapped: boolean) => {
    const sfo3 = {
      stack: 'prod-primary',
      region: 'sfo3',
      masterServerType: AMD.master,
      dbServerType: AMD.db,
    };
    const tor1 = {
      stack: 'prod-standby',
      region: 'tor1',
      masterServerType: PLAIN.master,
      dbServerType: PLAIN.db,
    };
    return {
      minWorkers: 1,
      maxWorkers: 3,
      masterServerType: AMD.master,
      dbServerType: AMD.db,
      workerServerType: AMD.worker,
      ha: swapped
        ? {
            primary: { ...tor1, workerServerType: PLAIN.worker },
            standby: sfo3,
            standbyWorkerSpec: { count: 1, serverType: AMD.worker },
          }
        : {
            primary: { ...sfo3, workerServerType: AMD.worker },
            standby: tor1,
            standbyWorkerSpec: { count: 1, serverType: PLAIN.worker },
          },
    };
  };
  const types = (t: typeof AMD) => ({ masterType: t.master, dbType: t.db, workerType: t.worker });

  async function scale(
    envConfig: object,
    changes: string[],
    newValues: Record<string, unknown>,
    // The types settled for the standby's location: the new types themselves
    // unless a test names their equivalents there.
    standbyValues: Record<string, unknown> = Object.fromEntries(
      Object.entries(newValues).filter(([key]) => key.endsWith('Type')),
    ),
  ) {
    vi.mocked(convergeClusterInfra).mockClear();
    vi.mocked(runCommand).mockClear();
    await applyBothSides({
      ...baseApplyCtx,
      envConfig,
      region: 'sfo3',
      secondaryRegion: 'tor1',
      isHA: true,
      changes,
      infraChanges: changes.filter((c) => c !== 'workerBounds'),
      newValues,
      standbyValues,
      currentWorkerType: AMD.worker,
    });
    const calls = vi.mocked(convergeClusterInfra).mock.calls.map((c) => c[0] as ConfigJson);
    const byStack = Object.fromEntries(calls.map((c) => [c.clusterEnv, c.overrides]));
    return { byStack, caType: (stack: string) => caWorkerPool(stack)?.serverType };
  }
  const caWorkerPool = (clusterEnv: string) => {
    const call = vi
      .mocked(runCommand)
      .mock.calls.find(
        ([args, options]) =>
          Array.isArray(args) &&
          args.includes('apply') &&
          args.some((a) => typeof a === 'string' && a.includes(`kubeconfig-${clusterEnv}`)) &&
          typeof (options as { input?: string } | undefined)?.input === 'string',
      );
    if (!call) return null;
    return JSON.parse(secretValues((call[1] as { input: string }).input)['config.json']).nodeGroups[
      'worker-pool'
    ];
  };

  for (const swapped of [false, true]) {
    const when = swapped ? 'after a failover' : 'before a failover';
    const sfo3Primary = !swapped;

    it(`${when}: a worker-only scale keeps each side's master and db`, async () => {
      const { byStack, caType } = await scale(mixed(swapped), ['workerType'], {
        workerType: 's-4vcpu-8gb-intel',
      });
      const sfo3 = { ...types(AMD), workerType: 's-4vcpu-8gb-intel' };
      const tor1 = { ...types(PLAIN), workerType: 's-4vcpu-8gb-intel' };
      const pilot = { minWorkers: 0, maxWorkers: 0 };
      expect(byStack['prod-primary']).toEqual(sfo3Primary ? sfo3 : { ...sfo3, ...pilot });
      expect(byStack['prod-standby']).toEqual(sfo3Primary ? { ...tor1, ...pilot } : tor1);
      expect(caType('prod-primary')).toBe('s-4vcpu-8gb-intel');
      expect(caType('prod-standby')).toBe('s-4vcpu-8gb-intel');
    });

    it(`${when}: a db-only scale keeps each side's master and worker`, async () => {
      const { byStack } = await scale(mixed(swapped), ['dbType'], { dbType: 's-2vcpu-4gb-intel' });
      expect(byStack['prod-primary']).toMatchObject({ ...types(AMD), dbType: 's-2vcpu-4gb-intel' });
      expect(byStack['prod-standby']).toMatchObject({
        ...types(PLAIN),
        dbType: 's-2vcpu-4gb-intel',
      });
    });

    it(`${when}: a bounds-only scale re-patches each side's autoscaler with its own worker type`, async () => {
      const { byStack, caType } = await scale(mixed(swapped), ['workerBounds'], {
        minWorkers: 2,
        maxWorkers: 5,
      });
      expect(byStack).toEqual({});
      expect(caType('prod-primary')).toBe(AMD.worker);
      expect(caType('prod-standby')).toBe(PLAIN.worker);
    });
  }

  it("a type the standby's location lacks: each side converges and re-patches on its own type", async () => {
    // sfo3 primary on -amd; tor1 sells no -amd, so the standby took -intel.
    const { byStack, caType } = await scale(
      mixed(false),
      ['workerType', 'dbType'],
      { workerType: 's-4vcpu-8gb-amd', dbType: 's-2vcpu-4gb-amd' },
      { workerType: 's-4vcpu-8gb-intel', dbType: 's-2vcpu-4gb-intel' },
    );
    expect(byStack['prod-primary']).toEqual({
      masterType: AMD.master,
      dbType: 's-2vcpu-4gb-amd',
      workerType: 's-4vcpu-8gb-amd',
    });
    expect(byStack['prod-standby']).toEqual({
      masterType: PLAIN.master,
      dbType: 's-2vcpu-4gb-intel',
      workerType: 's-4vcpu-8gb-intel',
      minWorkers: 0,
      maxWorkers: 0,
    });
    expect(caType('prod-primary')).toBe('s-4vcpu-8gb-amd');
    expect(caType('prod-standby')).toBe('s-4vcpu-8gb-intel');
  });

  it('plain k8s is unchanged: the overrides are the new values alone', async () => {
    vi.mocked(convergeClusterInfra).mockClear();
    await SCALE_EFFECTS.scaleApplyK8sChanges({
      ...baseApplyCtx,
      envConfig: { minWorkers: 1, maxWorkers: 2, masterServerType: 'cx22', dbServerType: 'cx22' },
      region: 'nbg1',
      secondaryRegion: undefined,
      isHA: false,
      newValues: { dbType: 'cx33' },
      changes: ['dbType'],
      infraChanges: ['dbType'],
    });
    const [call] = vi.mocked(convergeClusterInfra).mock.calls.map((c) => c[0] as ConfigJson);
    expect(call.overrides).toEqual({ dbType: 'cx33' });
  });
});

type SavedProjectConfig = {
  environments: Record<
    string,
    {
      workerServerType?: string;
      ha?: {
        primary?: { stack?: string };
        standby?: { stack?: string };
        standbyWorkerSpec?: { count?: number; serverType?: string };
        scaleUpList?: unknown[];
      };
    }
  >;
};

describe('scaleUpdateK8sConfig — persists a worker-type scale into ha.standbyWorkerSpec', () => {
  beforeEach(() => {
    store.reset();
  });

  it('updates ha.standbyWorkerSpec.serverType when HA and workerType changed, preserving the rest of ha', async () => {
    const envConfig = {
      workerServerType: 'cx22',
      ha: {
        primary: { stack: 'prod-primary', region: 'nbg1' },
        standby: { stack: 'prod-standby', region: 'ash' },
        standbyWorkerSpec: { count: 1, serverType: 'cx22' },
        scaleUpList: [{ id: 1 }],
      },
    };
    const projectConfig = { projectName: 'proj', environments: { prod: envConfig } };
    store.reset(projectConfig);
    await SCALE_EFFECTS.scaleUpdateK8sConfig({
      environment: 'prod',
      envConfig,
      projectConfig,
      newValues: { workerType: 'cx33', masterType: 'cx33', dbType: 'cx33' },
      standbyValues: { workerType: 'cx33', masterType: 'cx33', dbType: 'cx33' },
      isHA: true,
    });

    expect(store.state.writes).toHaveLength(1);
    const saved = store.state.writes[0] as SavedProjectConfig;
    const savedEnv = saved.environments.prod;
    expect(savedEnv.ha.standbyWorkerSpec.serverType).toBe('cx33');
    expect(savedEnv.ha.standbyWorkerSpec.count).toBe(1);
    expect(savedEnv.ha.primary.stack).toBe('prod-primary');
    expect(savedEnv.ha.standby.stack).toBe('prod-standby');
    expect(savedEnv.ha.scaleUpList).toEqual([{ id: 1 }]);
    expect(savedEnv.workerServerType).toBe('cx33');
  });

  it("a type scale updates each side's own record, so a redeploy (which builds each side from it) keeps the scale", async () => {
    const envConfig = {
      masterServerType: 'cx22',
      dbServerType: 'cx22',
      workerServerType: 'cx22',
      ha: {
        primary: {
          stack: 'prod-primary',
          masterServerType: 'cx22',
          dbServerType: 'cx22',
          workerServerType: 'cx22',
        },
        standby: { stack: 'prod-standby', masterServerType: 'cpx22' },
        standbyWorkerSpec: { count: 1, serverType: 'cx22' },
      },
    };
    const projectConfig = { projectName: 'proj', environments: { prod: envConfig } };
    store.reset(projectConfig);
    await SCALE_EFFECTS.scaleUpdateK8sConfig({
      environment: 'prod',
      envConfig,
      projectConfig,
      newValues: { masterType: 'cx33', dbType: 'cx43' },
      // The standby's location sells no cx33: its master took the equivalent.
      standbyValues: { masterType: 'cpx32', dbType: 'cx43' },
      isHA: true,
    });
    const ha = (store.state.writes[0] as { environments: ConfigJson }).environments.prod.ha;
    expect(ha.primary).toEqual({
      stack: 'prod-primary',
      masterServerType: 'cx33',
      dbServerType: 'cx43',
      workerServerType: 'cx22',
    });
    // scaleApplyK8sChanges resized the standby's master and db to its own.
    expect(ha.standby).toEqual({
      stack: 'prod-standby',
      masterServerType: 'cpx32',
      dbServerType: 'cx43',
    });
    expect(ha.standbyWorkerSpec).toEqual({ count: 1, serverType: 'cx22' });
  });

  // M1: the next up declares each side's replication rule from the peer's
  // recorded address (replicationPeerIpFor), so a database node this scale's
  // up replaced must be on record when the scale ends.
  it("a database node the up replaced: its new addresses go on that side's record, in the same write", async () => {
    const envConfig = {
      dbServerType: 'cx22',
      ha: {
        primary: { stack: 'prod-primary', dbIp: '203.0.113.10', dbPrivateIp: '10.0.1.3' },
        standby: { stack: 'prod-standby', dbIp: '203.0.113.20', dbPrivateIp: '10.1.1.3' },
      },
    };
    const projectConfig = { projectName: 'proj', environments: { prod: envConfig } };
    store.reset(projectConfig);
    await SCALE_EFFECTS.scaleUpdateK8sConfig({
      environment: 'prod',
      envConfig,
      projectConfig,
      newValues: { dbType: 'cx33' },
      standbyValues: { dbType: 'cx33' },
      isHA: true,
      convergedDb: {
        primary: { dbIp: '203.0.113.10', dbPrivateIp: '10.0.1.3' },
        standby: { dbIp: '198.51.100.21', dbPrivateIp: '10.1.1.9' },
      },
    });
    expect(store.state.writes).toHaveLength(1);
    const ha = (store.state.writes[0] as { environments: ConfigJson }).environments.prod.ha;
    expect(ha.primary).toEqual({
      stack: 'prod-primary',
      dbIp: '203.0.113.10',
      dbPrivateIp: '10.0.1.3',
      dbServerType: 'cx33',
    });
    expect(ha.standby).toEqual({
      stack: 'prod-standby',
      dbIp: '198.51.100.21',
      dbPrivateIp: '10.1.1.9',
      dbServerType: 'cx33',
    });
  });

  it("record-standby saves the standby's record alone, as soon as its up returns", async () => {
    const envConfig = {
      masterServerType: 'cx22',
      dbServerType: 'cx22',
      minWorkers: 1,
      ha: {
        primary: { stack: 'prod-primary', masterServerType: 'cx22', dbServerType: 'cx22' },
        standby: { stack: 'prod-standby', dbIp: '203.0.113.20', dbPrivateIp: '10.1.1.3' },
        standbyWorkerSpec: { count: 1, serverType: 'cx22' },
      },
    };
    const projectConfig = { projectName: 'proj', environments: { prod: envConfig } };
    store.reset(projectConfig);
    await SCALE_EFFECTS.scaleUpdateK8sConfig(
      {
        environment: 'prod',
        envConfig,
        projectConfig,
        newValues: { masterType: 'cx33', dbType: 'cx33', workerType: 'cx33', minWorkers: 2 },
        standbyValues: { masterType: 'cpx32', dbType: 'cpx32', workerType: 'cpx32' },
        isHA: true,
        convergedDb: { standby: { dbIp: '198.51.100.21', dbPrivateIp: '10.1.1.3' } },
      },
      { side: 'standby' },
    );
    const prod = (store.state.writes[0] as { environments: ConfigJson }).environments.prod;
    expect(prod.ha.standby).toEqual({
      stack: 'prod-standby',
      masterServerType: 'cpx32',
      dbServerType: 'cpx32',
      dbIp: '198.51.100.21',
      dbPrivateIp: '10.1.1.3',
    });
    expect(prod.ha.standbyWorkerSpec).toEqual({ count: 1, serverType: 'cpx32' });
    // The primary is not resized yet: its record and the env's fields wait.
    expect(prod.ha.primary).toEqual(envConfig.ha.primary);
    expect(prod).toMatchObject({ masterServerType: 'cx22', dbServerType: 'cx22', minWorkers: 1 });
  });

  it('a moved address is saved on a scale that changed no type, and a missing output never clears the record', async () => {
    const envConfig = {
      ha: {
        primary: { stack: 'prod-primary', dbIp: '203.0.113.10', dbPrivateIp: '10.0.1.3' },
        standby: { stack: 'prod-standby', dbIp: '203.0.113.20', dbPrivateIp: '10.1.1.3' },
      },
    };
    const projectConfig = { projectName: 'proj', environments: { prod: envConfig } };
    store.reset(projectConfig);
    await SCALE_EFFECTS.scaleUpdateK8sConfig({
      environment: 'prod',
      envConfig,
      projectConfig,
      newValues: { minWorkers: 2 },
      isHA: true,
      convergedDb: {
        primary: { dbIp: '198.51.100.11', dbPrivateIp: undefined },
        standby: { dbIp: undefined, dbPrivateIp: '10.1.1.9' },
      },
    });
    const ha = (store.state.writes[0] as { environments: ConfigJson }).environments.prod.ha;
    expect(ha.primary).toEqual({
      stack: 'prod-primary',
      dbIp: '198.51.100.11',
      dbPrivateIp: '10.0.1.3',
    });
    expect(ha.standby).toEqual({
      stack: 'prod-standby',
      dbIp: '203.0.113.20',
      dbPrivateIp: '10.1.1.9',
    });
  });

  it('leaves the record alone when the up left every database node where it was', async () => {
    const envConfig = {
      ha: {
        primary: { stack: 'prod-primary', dbIp: '203.0.113.10', dbPrivateIp: '10.0.1.3' },
        standby: { stack: 'prod-standby', dbIp: '203.0.113.20', dbPrivateIp: '10.1.1.3' },
      },
    };
    const projectConfig = { projectName: 'proj', environments: { prod: envConfig } };
    store.reset(projectConfig);
    await SCALE_EFFECTS.scaleUpdateK8sConfig({
      environment: 'prod',
      envConfig,
      projectConfig,
      newValues: { minWorkers: 2 },
      isHA: true,
      convergedDb: {
        primary: { dbIp: '203.0.113.10', dbPrivateIp: '10.0.1.3' },
        standby: { dbIp: '203.0.113.20', dbPrivateIp: '10.1.1.3' },
      },
    });
    const ha = (store.state.writes[0] as { environments: ConfigJson }).environments.prod.ha;
    expect(ha).toEqual(envConfig.ha);
  });

  it('does not add an ha block for non-HA environments', async () => {
    const envConfig = { workerServerType: 'cx22' };
    const projectConfig = { projectName: 'proj', environments: { prod: envConfig } };
    store.reset(projectConfig);
    await SCALE_EFFECTS.scaleUpdateK8sConfig({
      environment: 'prod',
      envConfig,
      projectConfig,
      newValues: { workerType: 'cx33' },
      isHA: false,
    });
    const saved = store.state.writes[0] as SavedProjectConfig;
    expect(saved.environments.prod.ha).toBeUndefined();
  });

  it('leaves ha.standbyWorkerSpec.serverType untouched on a bounds-only scale (no workerType change)', async () => {
    const envConfig = { ha: { standbyWorkerSpec: { count: 1, serverType: 'cx22' } } };
    const projectConfig = { projectName: 'proj', environments: { prod: envConfig } };
    store.reset(projectConfig);
    await SCALE_EFFECTS.scaleUpdateK8sConfig({
      environment: 'prod',
      envConfig,
      projectConfig,
      newValues: { minWorkers: 2 },
      isHA: true,
    });
    const saved = store.state.writes[0] as SavedProjectConfig;
    expect(saved.environments.prod.ha.standbyWorkerSpec.serverType).toBe('cx22');
  });

  it('keeps a write-fence marker with its cutover journal and a failover journal saved mid-scale', async () => {
    const envConfig = { workerServerType: 'cx22', ha: { standbyWorkerSpec: { count: 1 } } };
    const projectConfig = { projectName: 'proj', environments: { prod: envConfig } };
    const writeFence = { ip: '1.1.1.1', source: 'scale', cutover: { newIp: '2.2.2.2', done: [] } };
    store.reset({
      projectName: 'proj',
      environments: {
        prod: { ...envConfig, ha: { ...envConfig.ha, writeFence, failoverInFlight: { id: 'j' } } },
      },
    });
    await SCALE_EFFECTS.scaleUpdateK8sConfig({
      environment: 'prod',
      envConfig,
      projectConfig,
      newValues: { workerType: 'cx33' },
      isHA: true,
    });
    const saved = store.state.writes[0] as { environments: ConfigJson };
    expect(saved.environments.prod.ha.writeFence).toEqual(writeFence);
    expect(saved.environments.prod.ha.failoverInFlight).toEqual({ id: 'j' });
  });

  it('the compose scale write keeps the safety records on disk too', async () => {
    const envConfig = { serverType: 'cx22', servers: [{ id: 1, ip: '1.1.1.1' }] };
    const projectConfig = { projectName: 'proj', environments: { prod: envConfig } };
    const writeFence = {
      ip: '1.1.1.1',
      source: 'scale',
      cutover: { newIp: '2.2.2.2', done: ['dns'] },
    };
    store.reset({
      projectName: 'proj',
      environments: {
        prod: {
          ...envConfig,
          replication: 'degraded',
          pendingServerState: [{ stack: 'proj-prod', serverId: 2 }],
          ha: { writeFence },
        },
      },
    });
    const servers = [{ id: 1, ip: '1.1.1.1', _replacement: { id: 2, ip: '2.2.2.2' } }];
    await SCALE_EFFECTS.scaleUpdateComposeConfig({
      environment: 'prod',
      envConfig,
      projectConfig,
      servers,
      targetServers: servers,
      newType: 'cx32',
    });
    const prod = (store.state.writes[0] as { environments: ConfigJson }).environments.prod;
    expect(prod.servers).toEqual([{ id: 2, ip: '2.2.2.2' }]);
    expect(prod.serverType).toBe('cx32');
    expect(prod.ha).toEqual({ writeFence });
    expect(prod.pendingServerState).toEqual([{ stack: 'proj-prod', serverId: 2 }]);
    expect(prod.replication).toBe('degraded');
  });

  it('patches the env as it is on disk, keeping what was saved after the scale loaded its copy', async () => {
    const envConfig = { workerServerType: 'cx22', ha: { standbyWorkerSpec: { count: 1 } } };
    const projectConfig = { projectName: 'proj', environments: { prod: envConfig } };
    // Saved mid-scale (a reseed's proof) and by another terminal (a new env).
    store.reset({
      projectName: 'proj',
      environments: {
        prod: { ...envConfig, ha: { ...envConfig.ha, systemIdentifier: '7412' } },
        staging: { region: 'fsn1' },
      },
    });
    await SCALE_EFFECTS.scaleUpdateK8sConfig({
      environment: 'prod',
      envConfig,
      projectConfig,
      newValues: { workerType: 'cx33' },
      standbyValues: { workerType: 'cx33' },
      isHA: true,
    });
    const saved = store.state.writes[0] as SavedProjectConfig & {
      environments: Record<string, { ha?: { systemIdentifier?: string } }>;
    };
    expect(saved.environments.prod.ha?.systemIdentifier).toBe('7412');
    expect(saved.environments.prod.ha?.standbyWorkerSpec?.serverType).toBe('cx33');
    expect(saved.environments.staging).toEqual({ region: 'fsn1' });
  });
});

describe('scaleVerifyK8sReady — role-derived standby gate (not a stack-name suffix sniff)', () => {
  beforeEach(() => {
    vi.mocked(runCommand).mockClear();
  });

  it('skips the pod-Ready wait for the ACTING standby even when its stack name ends in "-primary" (swapped mapping)', async () => {
    const envConfig = {
      ha: {
        // Swapped: the physically "-standby"-named stack now serves primary;
        // the physically "-primary"-named stack is the pilot standby.
        primary: { stack: 'prod-standby', region: 'ash' },
        standby: { stack: 'prod-primary', region: 'nbg1' },
      },
    };

    await SCALE_EFFECTS.scaleVerifyK8sReady({
      environment: 'prod',
      envConfig,
      region: 'nbg1',
      secondaryRegion: 'ash',
      isHA: true,
      Provider,
    });

    const waitCalls = vi
      .mocked(runCommand)
      .mock.calls.filter(
        ([args]) => Array.isArray(args) && args.includes('wait') && args.includes('pods'),
      );
    const kubeconfigsWaited = waitCalls.map(([args]) => (args as string[])[2]);

    // The ACTING primary is the stack named 'prod-standby' — it must be waited on.
    expect(kubeconfigsWaited.some((k) => k.includes('kubeconfig-prod-standby'))).toBe(true);
    // The ACTING standby is the stack named 'prod-primary' — it must be
    // SKIPPED despite its stack name ending in '-primary'.
    expect(kubeconfigsWaited.some((k) => k.includes('kubeconfig-prod-primary'))).toBe(false);
  });

  it('waits on the standby too when no ha mapping is persisted (stack-birth defaults, unswapped)', async () => {
    const envConfig = {};
    await SCALE_EFFECTS.scaleVerifyK8sReady({
      environment: 'prod',
      envConfig,
      region: 'nbg1',
      secondaryRegion: 'ash',
      isHA: true,
      Provider,
    });
    const waitCalls = vi
      .mocked(runCommand)
      .mock.calls.filter(
        ([args]) => Array.isArray(args) && args.includes('wait') && args.includes('pods'),
      );
    const kubeconfigsWaited = waitCalls.map(([args]) => (args as string[])[2]);
    expect(kubeconfigsWaited.some((k) => k.includes('kubeconfig-prod-primary'))).toBe(true);
    expect(kubeconfigsWaited.some((k) => k.includes('kubeconfig-prod-standby'))).toBe(false);
  });
});

describe('scaleVerifyK8sReady — a resize waits for rebooted kubelets', () => {
  const verify = (extra: Record<string, unknown>) =>
    SCALE_EFFECTS.scaleVerifyK8sReady({
      environment: 'prod',
      envConfig: {},
      region: 'nbg1',
      secondaryRegion: 'ash',
      Provider,
      ...extra,
    });
  const runCommandLog = () => vi.mocked(runCommand).mock.calls.map(([args]) => args as string[]);
  const position = (needle: string, kubeconfig: string) =>
    runCommandLog().findIndex((args) => args.includes(needle) && args[2].includes(kubeconfig));

  beforeEach(() => {
    vi.mocked(runCommand).mockClear();
    vi.mocked(waitForKubeletsRenewing).mockReset();
    // Reads once, so the gate's own kubectl call lands in the log.
    vi.mocked(waitForKubeletsRenewing).mockImplementation(async ({ readLeases }) => {
      await readLeases();
      return { settled: true, pending: [] };
    });
  });

  it('gates both HA clusters before the CSI wait, the standby included', async () => {
    await verify({ isHA: true, infraChanges: ['workerType'] });
    for (const cluster of ['kubeconfig-prod-primary', 'kubeconfig-prod-standby']) {
      const lease = position('kube-node-lease', cluster);
      expect(lease).toBeGreaterThanOrEqual(0);
      expect(lease).toBeLessThan(position('rollout', cluster));
    }
  });

  it('runs before the pod wait, which is the read that went stale', async () => {
    await verify({ isHA: false, infraChanges: ['dbType'] });
    expect(position('kube-node-lease', 'kubeconfig-prod')).toBeLessThan(
      position('wait', 'kubeconfig-prod'),
    );
  });

  it('costs nothing when no type changed, because nothing rebooted', async () => {
    await verify({ isHA: false, infraChanges: [] });
    expect(waitForKubeletsRenewing).not.toHaveBeenCalled();
  });

  it('carries on to the pod wait when a node stays silent', async () => {
    vi.mocked(waitForKubeletsRenewing).mockResolvedValue({ settled: false, pending: ['worker-1'] });
    await verify({ isHA: false, infraChanges: ['workerType'] });
    expect(position('wait', 'kubeconfig-prod')).toBeGreaterThanOrEqual(0);
  });
});
