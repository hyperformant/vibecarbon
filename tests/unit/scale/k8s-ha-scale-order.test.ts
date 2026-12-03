import { beforeEach, describe, expect, it, vi } from 'vitest';

// k8s-ha scale resizes the standby first and touches the primary only once
// the standby is back and streaming again (scale-plan.js). The standby's
// converge used to overlap the primary's reboot: a window with nothing
// serving and nothing to fail over to. A standby that does not stream stops
// the scale with the primary untouched, and the standby's new types already
// on its record, so a redeploy does not resize it back. Once the primary's
// resize is recorded the standby is read streaming again; not streaming then
// records the pair degraded (the deploy's -allow-degraded verdict) and the
// scale completes, saying how to resync. Both k8s tiers record each resize
// before its readiness wait.

const said = vi.hoisted(() => ({ warn: [] as string[], outro: [] as string[] }));
vi.mock('@clack/prompts', async (orig) => {
  const quiet = (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['info', 'warn', 'error', 'step', 'success'],
    spinner: true,
    fns: ['note'],
  });
  return {
    ...quiet,
    log: { ...(quiet.log as object), warn: (msg: string) => said.warn.push(msg) },
    outro: (msg: string) => said.outro.push(msg),
  };
});

const events = vi.hoisted(() => [] as string[]);
const store = vi.hoisted(() => ({ config: {} as Record<string, unknown> }));

vi.mock('../../../src/failover.js', () => ({
  identifyServers: vi.fn(() => ({
    primary: { ip: '1.1.1.1', dbIp: '203.0.113.10', dbPrivateIp: '10.0.1.3' },
    standby: { ip: '2.2.2.2', dbIp: '203.0.113.20', dbPrivateIp: '10.1.1.3' },
  })),
}));
vi.mock('../../../src/lib/deploy/k8s/ha/index.js', () => ({
  reestablishReplicationTransport: vi.fn(async () => {
    events.push('tunnel');
  }),
  prepareReplicationTransport: vi.fn(async () => {}),
  configurePrimaryForReplication: vi.fn(async () => {}),
  setupReplication: vi.fn(async () => ({ streaming: true, lastState: '' })),
}));
vi.mock('../../../src/lib/iac/converge-cluster.js', () => ({
  convergeClusterInfra: vi.fn(async ({ side }: { side: string }) => {
    events.push(`resize:${side}`);
    return { outputs: {} };
  }),
}));
vi.mock('../../../src/lib/deploy/replication.js', async (orig) => {
  const actual = (await orig()) as typeof import('../../../src/lib/deploy/replication.js');
  return {
    ...actual,
    readK8sReplicationState: vi.fn(),
    // The real retry loop, without its 5 s waits.
    verifyStreaming: (opts: Parameters<typeof actual.verifyStreaming>[0]) =>
      actual.verifyStreaming({ ...opts, sleep: async () => {} }),
  };
});
vi.mock('../../../src/lib/config.js', async (orig) => ({
  ...((await orig()) as object),
  updateProjectConfig: (patch: (config: Record<string, unknown>) => void) => {
    const config = structuredClone(store.config);
    patch(config);
    store.config = config;
    events.push('record');
  },
}));

const { SCALE_EFFECTS } = await import('../../../src/scale.js');
const { runPlan } = await import('../../../src/lib/deploy/plan/runner.js');
const { planScale } = await import('../../../src/lib/deploy/plan/scale-plan.js');
const { readK8sReplicationState } = await import('../../../src/lib/deploy/replication.js');
const { convergeClusterInfra } = await import('../../../src/lib/iac/converge-cluster.js');

class StubProvider {
  static NAME = 'Hetzner';
  static K8S_ASSETS = { csiNodeDaemonSet: 'daemonset/hcloud-csi-node' };
  static k8sAutoscalerEnv() {
    return {};
  }
  async ensureProjectAssignment() {
    return null;
  }
}

const envConfig = {
  region: 'nbg1',
  secondaryRegion: 'ash',
  dbServerType: 'cx22',
  ha: {
    primary: { stack: 'prod-primary', region: 'nbg1', dbServerType: 'cx22' },
    standby: { stack: 'prod-standby', region: 'ash', dbServerType: 'cpx22' },
  },
};

// A database resize: ash sells no cx33, so the standby takes cpx32.
const ctx = () => ({
  environment: 'prod',
  projectConfig: { projectName: 'proj' },
  envConfig: structuredClone(envConfig),
  region: 'nbg1',
  secondaryRegion: 'ash',
  isHA: true,
  changes: ['dbType'],
  infraChanges: ['dbType'],
  newValues: { dbType: 'cx33' },
  standbyValues: { dbType: 'cpx32' },
  currentWorkerType: 'cx22',
  apiToken: null,
  Provider: StubProvider,
  rerunCommand: 'vibecarbon scale prod -type cx33 -y',
});

const saved = () =>
  (store.config as { environments: Record<string, typeof envConfig> }).environments.prod;

beforeEach(() => {
  events.length = 0;
  said.warn.length = 0;
  said.outro.length = 0;
  store.config = { projectName: 'proj', environments: { prod: structuredClone(envConfig) } };
  vi.mocked(convergeClusterInfra).mockClear();
  vi.mocked(readK8sReplicationState)
    .mockReset()
    .mockImplementation(async () => {
      events.push('read');
      return '';
    });
});

describe('k8s-ha scale: the standby first, the primary once it streams', () => {
  it('resizes, records and rebuilds the standby, and resizes the primary only after it streams', async () => {
    const states = ['', 'startup', 'catchup', 'streaming'];
    vi.mocked(readK8sReplicationState).mockImplementation(async () => {
      const state = states.shift() ?? 'streaming';
      events.push(`read:${state || 'none'}`);
      return state;
    });
    await runPlan(planScale('k8s-ha'), ctx(), SCALE_EFFECTS);

    expect(events.slice(0, 8)).toEqual([
      'resize:standby',
      'record',
      'tunnel',
      'read:none',
      'read:startup',
      'read:catchup',
      'read:streaming',
      'resize:primary',
    ]);
    // The primary's resize is recorded at once, then gets its own tunnel
    // rebuild, then the standby is read streaming from the resized primary.
    expect(events.slice(8)).toEqual(['record', 'tunnel', 'read:streaming']);
    expect(readK8sReplicationState).toHaveBeenCalledWith(
      '1.1.1.1',
      expect.stringContaining('deploy_key_prod'),
    );
    // Each side reads back its own type.
    expect(saved().ha.primary.dbServerType).toBe('cx33');
    expect(saved().ha.standby.dbServerType).toBe('cpx32');
    expect(saved().dbServerType).toBe('cx33');
    expect(saved()).not.toHaveProperty('replication');
    expect(said.outro).toEqual([expect.not.stringContaining('degraded')]);
  });

  it('a standby that stops streaming after the primary resize: recorded degraded, the scale completes', async () => {
    const proven = { ...structuredClone(envConfig.ha), systemIdentifier: '7300000000000000001' };
    store.config = {
      projectName: 'proj',
      environments: {
        prod: {
          ...structuredClone(envConfig),
          replication: 'streaming',
          degraded: false,
          ha: proven,
        },
      },
    };
    vi.mocked(readK8sReplicationState).mockImplementation(async () => {
      const state = events.includes('resize:primary') ? 'catchup' : 'streaming';
      events.push(`read:${state}`);
      return state;
    });
    await runPlan(planScale('k8s-ha'), ctx(), SCALE_EFFECTS);

    // One read proves the standby before the primary; the same 24-read budget after it.
    expect(readK8sReplicationState).toHaveBeenCalledTimes(1 + 24);
    expect(events.indexOf('resize:primary')).toBe(events.indexOf('read:streaming') + 1);
    // Both sides keep their new types; the pair is degraded with no replica proof.
    expect(saved().ha.primary.dbServerType).toBe('cx33');
    expect(saved().ha.standby.dbServerType).toBe('cpx32');
    expect(saved()).toMatchObject({ replication: 'degraded', degraded: true });
    expect(saved().ha).not.toHaveProperty('systemIdentifier');
    expect(said.warn).toContainEqual(
      'DEGRADED HA: the primary was resized, but the standby is not streaming from it (last ' +
        'state: catchup). Disaster recovery is NOT guaranteed, and failover refuses the standby ' +
        'until it streams again. Run vibecarbon deploy prod to resync it',
    );
    expect(said.outro).toEqual([
      expect.stringContaining(
        'Replication is degraded: run vibecarbon deploy prod to resync the standby',
      ),
    ]);
  });

  it('a standby that does not stream stops the scale before the primary is touched', async () => {
    vi.mocked(readK8sReplicationState).mockImplementation(async () => {
      events.push('read');
      return 'catchup';
    });
    await expect(runPlan(planScale('k8s-ha'), ctx(), SCALE_EFFECTS)).rejects.toThrow(
      '[step:verify-standby-streaming] the standby was resized but is not streaming from the primary ' +
        '(last state: catchup), so scale stopped before resizing the primary, which still serves. ' +
        "The standby's new sizes are recorded. Run vibecarbon deploy prod to resync it, then: " +
        'vibecarbon scale prod -type cx33 -y',
    );
    // The deploy's budget for the same proof: 24 reads.
    expect(readK8sReplicationState).toHaveBeenCalledTimes(24);
    expect(vi.mocked(convergeClusterInfra).mock.calls.map((c) => c[0].side)).toEqual(['standby']);
    expect(events.filter((e) => e === 'record')).toHaveLength(1);
    // The standby's record has its new type; the primary and the env keep theirs.
    expect(saved().ha.standby.dbServerType).toBe('cpx32');
    expect(saved().ha.primary.dbServerType).toBe('cx22');
    expect(saved().dbServerType).toBe('cx22');
  });

  it('a primary read that never answers stops the scale the same way', async () => {
    vi.mocked(readK8sReplicationState).mockRejectedValue(new Error('ssh: connect timed out'));
    await expect(runPlan(planScale('k8s-ha'), ctx(), SCALE_EFFECTS)).rejects.toThrow(
      /\[step:verify-standby-streaming\] .*last state: unreadable \(could not query pg_stat_replication: ssh: connect timed out\)/,
    );
    expect(vi.mocked(convergeClusterInfra).mock.calls.map((c) => c[0].side)).toEqual(['standby']);
  });

  it('nothing to prove when no type changed, or on a pair with no standby region', async () => {
    await SCALE_EFFECTS.scaleVerifyStandbyStreaming({ ...ctx(), changes: [], infraChanges: [] });
    await SCALE_EFFECTS.scaleVerifyStandbyStreaming({ ...ctx(), isHA: false });
    expect(readK8sReplicationState).not.toHaveBeenCalled();
  });
});

describe('k8s and k8s-ha scale: the new sizes are on record before the readiness wait', () => {
  // A redeploy builds each cluster from its record: a resize whose readiness
  // wait fails (or is killed) must not stay recorded at the old types, or the
  // next deploy resizes it back.
  const readinessFails = {
    ...SCALE_EFFECTS,
    scaleVerifyK8sReady: async (_ctx: unknown, { side }: { side?: string } = {}) => {
      if (side === 'standby') return;
      events.push('ready:fail');
      throw new Error('pods did not all become Ready within 10 min');
    },
  };

  it('k8s-ha: the primary is resized, recorded, then its readiness wait fails', async () => {
    vi.mocked(readK8sReplicationState).mockResolvedValue('streaming');
    await expect(runPlan(planScale('k8s-ha'), ctx(), readinessFails)).rejects.toThrow(
      '[step:verify-ready] pods did not all become Ready within 10 min',
    );
    const after = events.slice(events.indexOf('resize:primary'));
    expect(after).toEqual(['resize:primary', 'record', 'tunnel', 'ready:fail']);
    expect(saved().ha.primary.dbServerType).toBe('cx33');
    expect(saved().ha.standby.dbServerType).toBe('cpx32');
    expect(saved().dbServerType).toBe('cx33');
  });

  it('k8s: the cluster is resized, recorded, then its readiness wait fails', async () => {
    const single = {
      region: 'nbg1',
      masterServerType: 'cx22',
      dbServerType: 'cx22',
      workerServerType: 'cx22',
    };
    store.config = { projectName: 'proj', environments: { prod: structuredClone(single) } };
    const k8sCtx = {
      ...ctx(),
      envConfig: structuredClone(single),
      secondaryRegion: undefined,
      isHA: false,
      standbyValues: undefined,
    };
    await expect(runPlan(planScale('k8s'), k8sCtx, readinessFails)).rejects.toThrow(
      '[step:verify-ready] pods did not all become Ready within 10 min',
    );
    expect(events).toEqual(['resize:primary', 'record', 'ready:fail']);
    expect(saved().dbServerType).toBe('cx33');
    expect(saved().masterServerType).toBe('cx22');
  });
});
