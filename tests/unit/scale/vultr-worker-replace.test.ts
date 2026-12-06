/**
 * On a provider whose scale replaces workers (BaseProvider.SCALE_REPLACES_WORKERS,
 * Vultr), a worker-type scale takes each worker out of its cluster before the
 * up deletes it: cordon every one, drain each, stop its k3s agent, delete its
 * Node. Then the up, then a wait for the new workers to join, then the waits a
 * resize already had. A Node that still exists keeps the new server, which
 * registers under the same name, out of the cluster, and a running agent
 * registers its Node again. Each step is safe to repeat on a rerun.
 * Why: docs/decisions/2026-12-06-vultr-scale-replaces-each-worker-instead-of-resizing-it.md
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const events = vi.hoisted(() => [] as string[]);
const said = vi.hoisted(() => ({
  warn: [] as string[],
  error: [] as string[],
  info: [] as string[],
}));
const store = vi.hoisted(() => ({ config: {} as Record<string, unknown> }));
const up = vi.hoisted(() => ({ replaces: [] as string[], workerIps: [] as string[] }));

vi.mock('@clack/prompts', async (orig) => {
  const quiet = (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['info', 'warn', 'error', 'step', 'success'],
    spinner: true,
    fns: ['note', 'outro'],
  });
  return {
    ...quiet,
    log: {
      ...(quiet.log as object),
      warn: (m: string) => said.warn.push(m),
      error: (m: string) => said.error.push(m),
      info: (m: string) => said.info.push(m),
    },
  };
});

/** A cluster of named Nodes: what kubectl on the master and ssh to a worker see. */
type FakeNode = { ip: string; agent: boolean; cordoned: boolean; drained: boolean };
const cluster = vi.hoisted(() => ({
  nodes: {} as Record<string, FakeNode>,
  /** The one call (as `calls` records it) that fails, once. */
  failOn: null as string | null,
  calls: [] as string[],
  /** The address each kubectl went to over ssh: the cluster's k3s server. */
  kubectlHosts: new Set<string>(),
}));

/** kubectl on the master, against `cluster`. A broken order is thrown, not recorded. */
async function fakeKubectl(argv: string[]): Promise<string> {
  const [verb, ...rest] = argv;
  const name = verb === 'get' || verb === 'delete' ? rest[1] : rest[0];
  const call = `${verb} ${name}`;
  cluster.calls.push(call);
  events.push(call);
  if (cluster.failOn === call) {
    cluster.failOn = null;
    throw new Error(`kubectl ${call}: boom`);
  }
  const node = cluster.nodes[name];
  if (verb === 'get') {
    if (!node) return '';
    return JSON.stringify({
      status: {
        conditions: [{ type: 'Ready', status: node.agent ? 'True' : 'False' }],
        addresses: [
          { type: 'InternalIP', address: '10.0.0.9' },
          { type: 'ExternalIP', address: node.ip },
        ],
      },
    });
  }
  if (verb === 'cordon') node.cordoned = true;
  if (verb === 'uncordon') node.cordoned = false;
  if (verb === 'drain') {
    if (!node.cordoned) throw new Error(`drained ${name} before cordoning it`);
    node.drained = true;
  }
  if (verb === 'delete' && node) {
    if (node.agent)
      throw new Error(`deleted ${name} while its agent runs: it would register again`);
    delete cluster.nodes[name];
  }
  return '';
}

/** ssh to a worker: the only command is the agent stop. */
async function fakeSsh(ip: string, argv: string[]): Promise<string> {
  const call = `${argv.join(' ')} ${ip}`;
  cluster.calls.push(call);
  events.push(call);
  if (cluster.failOn === call) {
    cluster.failOn = null;
    throw new Error(`ssh ${ip}: Connection timed out`);
  }
  const node = Object.values(cluster.nodes).find((n) => n.ip === ip);
  if (node && !node.drained) throw new Error(`stopped the agent on ${ip} before draining it`);
  if (node) node.agent = false;
  return '';
}

vi.mock('../../../src/lib/ssh.js', async (orig) => ({
  ...((await orig()) as object),
  sshKubectl: (ip: string, _key: string, argv: string[]) => {
    cluster.kubectlHosts.add(ip);
    return fakeKubectl(argv);
  },
  sshRun: (ip: string, _key: string, argv: string[]) => fakeSsh(ip, argv),
}));

// The up: retires what its preview replaces, then makes the new servers.
vi.mock('../../../src/lib/iac/converge-cluster.js', () => ({
  convergeClusterInfra: vi.fn(
    async ({ retireWorkers }: { retireWorkers: ((n: string[]) => Promise<void>) | null }) => {
      if (retireWorkers && up.replaces.length > 0) await retireWorkers(up.replaces);
      events.push('up');
      return { outputs: { workerIps: up.workerIps, k3sToken: 'K3S-SENTINEL' } };
    },
  ),
}));

vi.mock('../../../src/failover.js', () => ({
  identifyServers: vi.fn(() => null),
  waitForWorkersReady: vi.fn(async () => {
    events.push('join');
    return 1;
  }),
}));

vi.mock('../../../src/lib/deploy/k8s/index.js', async (orig) => ({
  ...((await orig()) as object),
  waitForKubeletsRenewing: vi.fn(async () => {
    events.push('kubelets');
    return { settled: true, pending: [] };
  }),
}));

const CA_CONFIG = {
  provider: 'vultr',
  clusterName: 'proj-prod',
  nodeGroups: {
    'worker-pool': { minSize: 0, maxSize: 2, serverType: 'vc2-2c-4gb', region: 'ewr' },
  },
};
vi.mock('../../../src/lib/command.js', async (orig) => ({
  ...((await orig()) as object),
  runCommand: vi.fn((args: unknown) => {
    if (!Array.isArray(args)) return '';
    if (args.includes('--raw=/healthz')) return 'ok';
    if (args.includes('get') && args.includes('secret')) {
      const jsonpath = args.find((a) => typeof a === 'string' && a.startsWith('jsonpath='));
      return jsonpath === 'jsonpath={.data.config\\.json}'
        ? Buffer.from(JSON.stringify(CA_CONFIG)).toString('base64')
        : Buffer.from('tok').toString('base64');
    }
    if (args.includes('rollout') && args.includes('status')) events.push('csi');
    return '';
  }),
}));

vi.mock('../../../src/lib/config.js', async (orig) => ({
  ...((await orig()) as object),
  updateProjectConfig: (patch: (config: Record<string, unknown>) => void) => {
    const config = structuredClone(store.config);
    patch(config);
    store.config = config;
    events.push('record');
  },
}));

const { retireReplacedWorkers, SCALE_EFFECTS, workerReplacementNotice } = await import(
  '../../../src/scale.js'
);
const { runPlan } = await import('../../../src/lib/deploy/plan/runner.js');
const { planScale } = await import('../../../src/lib/deploy/plan/scale-plan.js');
const { waitForWorkersReady } = await import('../../../src/failover.js');

const W1 = 'proj-prod-worker-1';
const W2 = 'proj-prod-worker-2';
const IP1 = '198.51.100.21';
const IP2 = '198.51.100.22';
const MASTER = '192.0.2.10';
const RERUN = 'vibecarbon scale prod -type vc2-4c-8gb -y';

let dir: string;
const keyPath = () => join(dir, '.vibecarbon', 'deploy_key_prod');
const knownHosts = () => join(dir, '.vibecarbon', 'known_hosts_prod');

const liveNode = (ip: string): FakeNode => ({ ip, agent: true, cordoned: false, drained: false });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vc-worker-replace-'));
  mkdirSync(join(dir, '.vibecarbon'));
  writeFileSync(
    knownHosts(),
    [`${MASTER} ssh-ed25519 AAAAmaster`, `${IP1} ssh-ed25519 AAAAw1`, `${IP2} ssh-ed25519 AAAAw2`]
      .map((l) => `${l}\n`)
      .join(''),
  );
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  events.length = 0;
  said.warn.length = 0;
  said.error.length = 0;
  said.info.length = 0;
  cluster.nodes = { [W1]: liveNode(IP1), [W2]: liveNode(IP2) };
  cluster.failOn = null;
  cluster.calls = [];
  cluster.kubectlHosts = new Set();
  up.replaces = [];
  up.workerIps = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const retire = (names = [W1, W2]) =>
  retireReplacedWorkers(names, { masterIp: MASTER, sshKeyPath: keyPath(), rerunCommand: RERUN });

describe('retireReplacedWorkers: cordon all, drain each, stop each agent, delete each Node', () => {
  it('runs the steps in that order and forgets each old address', async () => {
    await retire();
    expect(cluster.calls).toEqual([
      `get ${W1}`,
      `get ${W2}`,
      `cordon ${W1}`,
      `cordon ${W2}`,
      `drain ${W1}`,
      `drain ${W2}`,
      `systemctl stop k3s-agent ${IP1}`,
      `systemctl stop k3s-agent ${IP2}`,
      `delete ${W1}`,
      `delete ${W2}`,
    ]);
    expect(cluster.nodes).toEqual({});
    // A new server may come up at an old address: accept-new must not meet
    // the old key there. The master's stays.
    expect(readFileSync(knownHosts(), 'utf-8').trim().split('\n')).toEqual([
      `${MASTER} ssh-ed25519 AAAAmaster`,
    ]);
  });

  it('a NotReady worker has nothing to drain or stop: only its Node goes', async () => {
    cluster.nodes[W1].agent = false;
    await retire([W1]);
    expect(cluster.calls).toEqual([`get ${W1}`, `delete ${W1}`]);
  });

  it('a Node already gone is skipped: nothing to do', async () => {
    cluster.nodes = {};
    await retire();
    expect(cluster.calls).toEqual([`get ${W1}`, `get ${W2}`]);
  });

  it('says what failed, that no server was deleted, and the rerun', async () => {
    cluster.failOn = `drain ${W2}`;
    const err = (await retire().catch((e: unknown) => e)) as Error & {
      logLines: string[];
      hint: string;
    };
    expect(err.logLines).toEqual([
      `Could not drain the worker ${W2} (kubectl drain ${W2}: boom), so scale stopped before ` +
        'deleting any server. The workers it had cordoned are uncordoned again.',
    ]);
    expect(err.hint).toContain('`kubectl get pods -A -o wide`');
    expect(err.hint.endsWith(`then run the same scale again:\n  ${RERUN}`)).toBe(true);
  });

  // Each failure point, then the same scale again: the rerun picks up where
  // the first stopped, and the fake refuses any step out of order (a Node
  // deleted while its agent runs, an agent stopped before its drain).
  const FAILURES = [
    `get ${W2}`,
    `cordon ${W2}`,
    `drain ${W1}`,
    `drain ${W2}`,
    `systemctl stop k3s-agent ${IP2}`,
    `delete ${W1}`,
    `delete ${W2}`,
  ];
  it.each(FAILURES)('fails at "%s": nothing deleted is lost, and a rerun finishes', async (at) => {
    cluster.failOn = at;
    const err = (await retire().catch((e: unknown) => e)) as { logLines?: string[] };
    expect(err.logLines?.[0]).toContain('so scale stopped before deleting any server');
    if (!at.startsWith('delete')) {
      // Before the first delete: both Nodes are there, and none stays cordoned.
      expect(Object.keys(cluster.nodes)).toEqual([W1, W2]);
      expect(Object.values(cluster.nodes).map((n) => n.cordoned)).toEqual([false, false]);
    }
    cluster.calls = [];
    await retire();
    expect(cluster.nodes).toEqual({});
    if (at === `delete ${W2}`) {
      // W1 is gone and W2's agent stopped: the rerun deletes W2 alone.
      expect(cluster.calls).toEqual([`get ${W1}`, `get ${W2}`, `delete ${W2}`]);
    }
  });
});

class StubVultr {
  static NAME = 'Vultr';
  static SCALE_REPLACES_WORKERS = true;
  static K8S_ASSETS = { csiNodeDaemonSet: 'daemonset/vultr-csi-node' };
  static k8sAutoscalerEnv() {
    return {};
  }
  async ensureProjectAssignment() {
    return null;
  }
}

const envConfig = {
  region: 'ewr',
  minWorkers: 2,
  maxWorkers: 4,
  workerServerType: 'vc2-2c-4gb',
  servers: [
    { role: 'master', name: 'master', ip: MASTER },
    { role: 'db', name: 'db', ip: '192.0.2.11' },
    { role: 'worker', name: 'worker-1', ip: IP1 },
    { role: 'worker', name: 'worker-2', ip: IP2 },
  ],
};

const k8sCtx = () => ({
  environment: 'prod',
  projectConfig: { projectName: 'proj' },
  envConfig: structuredClone(envConfig),
  region: 'ewr',
  isHA: false,
  changes: ['workerType'],
  infraChanges: ['workerType'],
  newValues: { workerType: 'vc2-4c-8gb' },
  standbyValues: {},
  currentWorkerType: 'vc2-2c-4gb',
  apiToken: 'tok',
  Provider: StubVultr,
  rerunCommand: RERUN,
});

describe('a Vultr k8s worker-type scale', () => {
  beforeEach(() => {
    store.config = { projectName: 'proj', environments: { prod: structuredClone(envConfig) } };
    writeFileSync(join(dir, '.vibecarbon', 'kubeconfig-prod'), '');
    up.replaces = [W1, W2];
    up.workerIps = ['203.0.113.31', '203.0.113.32'];
  });

  it('retires the workers, ups, records, then waits for them to join before the other waits', async () => {
    await runPlan(planScale('k8s'), k8sCtx(), SCALE_EFFECTS);
    const order = (e: string) => events.indexOf(e);
    for (const name of [W1, W2]) {
      expect(order(`drain ${name}`)).toBeLessThan(order(`delete ${name}`));
      expect(order(`delete ${name}`)).toBeLessThan(order('up'));
    }
    expect(order(`systemctl stop k3s-agent ${IP2}`)).toBeLessThan(order(`delete ${W1}`));
    expect(events.slice(order('up'))).toEqual(['up', 'record', 'join', 'kubelets', 'csi']);
    // By the addresses the up left them at, with the probe and its secret.
    expect(waitForWorkersReady).toHaveBeenCalledWith(
      MASTER,
      keyPath(),
      2,
      expect.objectContaining({
        workerIps: ['203.0.113.31', '203.0.113.32'],
        describeServers: expect.any(Function),
        probeFromCluster: expect.any(Function),
      }),
    );
    // The record's workers take their new addresses; the rest stays.
    const saved = (store.config as { environments: { prod: typeof envConfig } }).environments.prod;
    expect(saved.servers.map((s) => s.ip)).toEqual([
      MASTER,
      '192.0.2.11',
      '203.0.113.31',
      '203.0.113.32',
    ]);
    expect(saved.workerServerType).toBe('vc2-4c-8gb');
  });

  it('a rerun after the up waits for the join again, with nothing left to retire', async () => {
    up.replaces = [];
    await runPlan(planScale('k8s'), k8sCtx(), SCALE_EFFECTS);
    expect(events.filter((e) => /^(get|cordon|drain|delete|systemctl) /.test(e))).toEqual([]);
    expect(events.slice(events.indexOf('up'))).toEqual(['up', 'record', 'join', 'kubelets', 'csi']);
  });

  it('a provider that resizes workers in place neither retires nor waits for a join', async () => {
    class StubHetzner extends StubVultr {
      static NAME = 'Hetzner';
      static SCALE_REPLACES_WORKERS = false;
    }
    await runPlan(planScale('k8s'), { ...k8sCtx(), Provider: StubHetzner }, SCALE_EFFECTS);
    expect(events).not.toContain(`drain ${W1}`);
    expect(events).not.toContain('join');
    expect(events.slice(events.indexOf('up'))).toEqual(['up', 'record', 'kubelets', 'csi']);
  });

  it('a retire that fails stops the scale before the up and says how to go on', async () => {
    cluster.failOn = `systemctl stop k3s-agent ${IP1}`;
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit');
    }) as never);
    await expect(runPlan(planScale('k8s'), k8sCtx(), SCALE_EFFECTS)).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(events).not.toContain('up');
    expect(events).not.toContain('record');
    expect(said.error).toEqual([
      `Could not take ${W1} out of the cluster`,
      `Could not stop k3s on the worker ${W1} (ssh ${IP1}: Connection timed out), so scale ` +
        'stopped before deleting any server. The workers it had cordoned are uncordoned again.',
    ]);
    expect(said.info.at(-1)).toContain(`run the same scale again:\n  ${RERUN}`);
  });

  it('a new worker that never joins stops the scale, with the types already recorded', async () => {
    vi.mocked(waitForWorkersReady).mockRejectedValueOnce(
      new Error(`${W1} (203.0.113.31, worker) never joined the cluster`),
    );
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit');
    }) as never);
    await expect(runPlan(planScale('k8s'), k8sCtx(), SCALE_EFFECTS)).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(events).toContain('record');
    expect(events).not.toContain('kubelets');
    expect(said.error).toEqual([
      'A new worker did not join (ewr)',
      `${W1} (203.0.113.31, worker) never joined the cluster`,
    ]);
    expect(said.info.at(-1)).toBe(
      'the new types are recorded. restart the worker from the Vultr console, then run the same ' +
        `scale again, which waits for it again:\n  ${RERUN}`,
    );
  });
});

describe('k8s-ha: only the primary has static workers to replace', () => {
  it("the standby keeps none, and the primary's are retired through its own master", async () => {
    const STANDBY_MASTER = '192.0.2.20';
    const haEnv = {
      region: 'ewr',
      secondaryRegion: 'ord',
      workerServerType: 'vc2-2c-4gb',
      ha: {
        enabled: true,
        primary: { stack: 'prod-primary', region: 'ewr', masterIp: MASTER },
        standby: { stack: 'prod-standby', region: 'ord', masterIp: STANDBY_MASTER },
      },
    };
    store.config = { projectName: 'proj', environments: { prod: structuredClone(haEnv) } };
    for (const stack of ['prod-primary', 'prod-standby']) {
      writeFileSync(join(dir, '.vibecarbon', `kubeconfig-${stack}`), '');
    }
    const { convergeClusterInfra } = await import('../../../src/lib/iac/converge-cluster.js');
    vi.mocked(convergeClusterInfra).mockClear();
    vi.mocked(waitForWorkersReady).mockClear();
    const ctx = {
      ...k8sCtx(),
      envConfig: structuredClone(haEnv),
      isHA: true,
      secondaryRegion: 'ord',
      standbyValues: { workerType: 'vc2-4c-8gb' },
    };

    // The standby's program declares no static worker, so its preview
    // replaces none, and it waits for no join.
    await SCALE_EFFECTS.scaleApplyK8sChanges(ctx, { side: 'standby' });
    const standby = vi.mocked(convergeClusterInfra).mock.calls[0][0] as {
      overrides: Record<string, unknown>;
    };
    expect(standby.overrides).toMatchObject({ minWorkers: 0, maxWorkers: 0 });
    await SCALE_EFFECTS.scaleVerifyK8sReady(ctx, { side: 'standby' });
    expect(waitForWorkersReady).not.toHaveBeenCalled();

    up.replaces = [W1];
    up.workerIps = ['203.0.113.31'];
    await SCALE_EFFECTS.scaleApplyK8sChanges(ctx, { side: 'primary' });
    expect(cluster.calls).toContain(`delete ${W1}`);
    expect([...cluster.kubectlHosts]).toEqual([MASTER]);
    await SCALE_EFFECTS.scaleVerifyK8sReady(ctx, { side: 'primary' });
    expect(waitForWorkersReady).toHaveBeenCalledWith(
      MASTER,
      keyPath(),
      1,
      expect.objectContaining({ workerIps: ['203.0.113.31'] }),
    );
  });
});

describe('the notice before anything changes', () => {
  it('says the workers are replaced, why, and where their pods go', () => {
    const notice = workerReplacementNotice('Vultr', 'vc2-4c-8gb');
    expect(notice).toBe(
      'On Vultr, scale replaces each worker with a new server on vc2-4c-8gb instead of resizing ' +
        'it: Vultr cannot resize a server whose host has no room for the new size, and a new ' +
        "server lands on a host that has room. A worker holds no data. Each one is drained first, so its pods move to the cluster's other servers (with one worker, the master), and any that do not fit there wait until the new worker has joined.",
    );
  });
});
