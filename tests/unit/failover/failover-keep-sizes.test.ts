/**
 * Failover never resizes a server (lib/deploy/failover-sizes.js), on every
 * converge it runs: the drain of workers on another size, the up, the
 * revert (to 0 workers, or on a resume to the ones it found), and a rerun or
 * resumed failover that finds workers an earlier run made.
 *
 * Behavioral, end to end below the cloud: provisionStandbyCapacity runs the
 * REAL convergeClusterInfra (as makeDefaultConverge binds it), the real
 * buildProgramConfig and the real state reader (resize-stall.js
 * serverSizesInState) over a fake standby stack. Only Pulumi is faked: its
 * preview and up diff the program config the converge built against that
 * state, server by server, the way the k8s programs size each role (one
 * size per role, `workerServerType` for every worker), and the up applies
 * the plan to it. So a converge that asked for another size than a server
 * runs shows as an `update` with its old and new size, exactly what the
 * engine would preview, and the tests assert none ever reaches the up.
 *
 * Each standby below is a way a failover used to resize:
 *   (1) an env with no ha.standby types, which fell back to the primary's;
 *   (2) workers already on another size (a rerun, `-server-type`, drift):
 *       removed by a converge to 0 workers, then all brought up on one size;
 *   (3) a record behind the servers (a scale that stalled or failed before
 *       its save, or a resize the provider finished late);
 *   and the backstop: a regression that hands the converge a size the
 *   server does not run is refused at the preview, before the up.
 *
 * The drain and the up plan from the state the size read refreshed: the up
 * skips its own refresh (stateRefreshed), so the preview and the up see the
 * same state. The revert never does.
 *
 * Sentinels only: no passphrase, token or key here is real.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DB_LABELS, getNodesOutput, MASTER_LABELS } from '../../_shared/fake-nodes.js';

const KEY_DIR = join(tmpdir(), `vc-failover-keep-sizes-${process.pid}`);

vi.mock('../../../src/lib/state-passphrase.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/state-passphrase.js')>()),
  ensureStatePassphrase: async () => 'SENTINEL-passphrase-keep-sizes-0000000000000000',
}));

// The HA converge reads the shared deploy key: one in a tmp dir.
vi.mock('../../../src/lib/ssh.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/lib/ssh.js')>();
  const { tmpdir: dir } = await import('node:os');
  const { join: at } = await import('node:path');
  return {
    ...actual,
    sshKeyPathFor: (environment: string) =>
      at(dir(), `vc-failover-keep-sizes-${process.pid}`, `deploy_key_${environment}`),
  };
});

vi.mock('../../../src/lib/deploy/k8s/retired-reserved-ip.js', () => ({
  recordRetiredReservedIps: () => {},
}));

// --- the fake standby stack and the fake engine over it ---------------------

const HCLOUD = 'hcloud:index/server:Server';
type Role = 'master' | 'db' | 'worker';
type Server = { name: string; role: Role; size: string };

/** The standby stack: what its state holds, which is what the cloud runs. */
let standby: Server[] = [];
/** Every program config the converges built, in order. */
let programs: Array<Record<string, unknown>> = [];
/** Every preview event, by converge (one array per preview). */
let previews: Array<Array<Record<string, unknown>>> = [];
/** Every op an up applied. */
let applied: Array<{ op: string; name: string; from?: string; to?: string }> = [];
/** The next up rejects after applying this many creates (the revert path). */
let upFailsAfterCreates: number | null = null;
/** The options each up ran with (stateRefreshed), in order. */
let upOptions: Array<Record<string, unknown>> = [];
/** Runs once after the next up, failed or not: a change the provider makes behind the stack. */
let afterUp: (() => void) | null = null;
/** The same, after the next up that fails only. */
let afterFailedUp: (() => void) | null = null;
/** The next up rejects once it has applied its whole plan. */
let upFailsAfterApply = false;
/** The next up rejects with this before it applies anything. */
let upThrows: Error | null = null;
/** The worker Nodes registered with the cluster: a deleted machine's Node stays until kubectl deletes it. */
let workerNodes: string[] = [];
/** Workers whose machine comes up and never registers a Node: the provider calls it running. */
let neverJoins: string[] = [];
/** Date.now while clockOnSleeps holds it: each sleep the step takes moves it on. */
let clock = 0;
/** Every `kubectl delete node` the step ran, by the names it deleted. */
let nodeDeletes: string[][] = [];

const urnOf = (name: string) => `urn:pulumi:e4-standby::proj::${HCLOUD}::${name}`;
const inputsOf = (s: Server) => ({ name: s.name, serverType: s.size, labels: { role: s.role } });

/** The stack's state as exportStack returns its resources. */
function exported() {
  return standby.map((s) => ({
    type: HCLOUD,
    urn: urnOf(s.name),
    inputs: inputsOf(s),
    outputs: inputsOf(s),
  }));
}

/**
 * What Pulumi would plan for a program config against the state: the
 * program declares workers 1..minWorkers, so a worker past that is a delete
 * whatever it runs, and any declared server on another size is an update.
 */
function planFor(cfg: Record<string, unknown>) {
  const sizeOf: Record<Role, unknown> = {
    master: cfg.masterServerType,
    db: cfg.dbServerType,
    worker: cfg.workerServerType,
  };
  const events: Array<Record<string, unknown>> = [];
  const want = Number(cfg.minWorkers);
  const workers = standby.filter((s) => s.role === 'worker');
  for (const s of standby) {
    if (s.role === 'worker' && workers.indexOf(s) >= want) continue;
    const to = String(sizeOf[s.role]);
    if (to !== s.size) {
      events.push({
        op: 'update',
        type: HCLOUD,
        urn: urnOf(s.name),
        old: { inputs: inputsOf(s), outputs: inputsOf(s) },
        new: { inputs: { ...inputsOf(s), serverType: to } },
      });
    }
  }
  for (let i = workers.length; i < want; i += 1) {
    const name = `proj-e4-standby-worker-${i + 1}`;
    events.push({
      op: 'create',
      type: HCLOUD,
      urn: urnOf(name),
      new: { inputs: { name, serverType: String(sizeOf.worker), labels: { role: 'worker' } } },
    });
  }
  for (const w of workers.slice(want)) {
    events.push({ op: 'delete', type: HCLOUD, urn: urnOf(w.name), old: { inputs: inputsOf(w) } });
  }
  return events;
}

const upStackMock = vi.fn(async (...a: unknown[]) => {
  upOptions.push((a[2] ?? {}) as Record<string, unknown>);
  if (upThrows) {
    const err = upThrows;
    upThrows = null;
    throw err;
  }
  const cfg = programs[programs.length - 1];
  let creates = 0;
  for (const e of planFor(cfg)) {
    const name = String(e.urn).split('::').pop() as string;
    const to = (e.new as { inputs?: { serverType?: string } } | undefined)?.inputs?.serverType;
    if (e.op === 'update') {
      const s = standby.find((x) => x.name === name) as Server;
      applied.push({ op: 'update', name, from: s.size, to });
      s.size = String(to);
    } else if (e.op === 'create') {
      if (upFailsAfterCreates !== null && creates >= upFailsAfterCreates) {
        upFailsAfterCreates = null;
        afterUp?.();
        afterUp = null;
        afterFailedUp?.();
        afterFailedUp = null;
        throw new Error('error: resource_unavailable');
      }
      creates += 1;
      applied.push({ op: 'create', name, to });
      standby.push({ name, role: 'worker', size: String(to) });
      if (!workerNodes.includes(name) && !neverJoins.includes(name)) workerNodes.push(name);
    } else if (e.op === 'delete') {
      applied.push({ op: 'delete', name });
      standby = standby.filter((x) => x.name !== name);
    }
  }
  afterUp?.();
  afterUp = null;
  if (upFailsAfterApply) {
    upFailsAfterApply = false;
    afterFailedUp?.();
    afterFailedUp = null;
    throw new Error('error: resource_unavailable');
  }
  return {
    outputs: { masterIp: '10.0.0.9', k3sToken: 'SENTINEL-k3s-token' },
    summary: {},
  };
});

vi.mock('../../../src/lib/iac/index.js', () => ({
  upStack: (...a: unknown[]) => upStackMock(...a),
  getStackOutputs: async () => ({ k3sToken: 'SENTINEL-k3s-token' }),
  getOrCreateStack: async () => ({
    preview: async ({ onEvent }: { onEvent: (e: unknown) => void }) => {
      const events = planFor(programs[programs.length - 1]);
      previews.push(events);
      for (const metadata of events) onEvent({ resourcePreEvent: { metadata } });
    },
  }),
  dropRetiredStackResources: async () => ({ removed: [], addresses: [], deployment: null }),
  classifyK3sTokenProbe: () => ({
    status: 'recovered',
    priorK3sToken: 'SENTINEL-k3s-token',
    reason: 'k3sToken present',
  }),
  summarizePulumiError: (err: unknown) =>
    (err instanceof Error ? err.message : String(err)).split('\n')[0],
}));

const { AbortProvisioningError, provisionStandbyCapacity } = await import(
  '../../../src/failover.js'
);
const { convergeClusterInfra } = await import('../../../src/lib/iac/converge-cluster.js');
const { serverSizesInState } = await import('../../../src/lib/iac/resize-stall.js');
const { HetznerProvider } = await import('../../../src/lib/providers/hetzner.js');

/** The provider the converge builds with: records each program config. */
class FakeProvider {
  static NAME = 'Hetzner';
  static DEFAULT_COMPOSE_TYPE = 'cx23';
  static assertAmd64ServerType(type: string, source: string) {
    HetznerProvider.assertAmd64ServerType(type, source);
  }
  static async getK8sProgram(cfg: Record<string, unknown>) {
    programs.push(cfg);
    return async () => ({});
  }
  static async promptObjectStorageCredentials() {
    return { accessKey: 'AK', secretKey: 'SK' };
  }
  async createSSHKey() {
    return 4242;
  }
}

/** Every converge provisionStandbyCapacity runs, and the args it ran with. */
let convergeCalls: Array<Record<string, unknown>> = [];
async function converge(args: Record<string, unknown>) {
  convergeCalls.push(args);
  return convergeClusterInfra({
    ...(args as Parameters<typeof convergeClusterInfra>[0]),
    Provider: FakeProvider,
    apiToken: 'SENTINEL-token',
    s3Creds: { accessKey: 'AK', secretKey: 'SK' },
  });
}

/**
 * The cluster's nodes: every registered worker Node, Ready while its machine
 * is in the stack and NotReady once it is gone. `kubectl delete node`
 * removes them.
 */
function kubectl() {
  return vi.fn(async (argv: string[]) => {
    if (argv[0] === 'delete' && argv[1] === 'node') {
      const names = argv.slice(2).filter((a) => !a.startsWith('-'));
      nodeDeletes.push(names);
      workerNodes = workerNodes.filter((n) => !names.includes(n));
      return '';
    }
    return getNodesOutput(
      [
        { name: 'proj-e4-standby-master', labels: MASTER_LABELS },
        { name: 'proj-e4-standby-db', labels: DB_LABELS },
        ...workerNodes.map((name) => ({
          name,
          status: standby.some((s) => s.name === name) ? 'Ready' : 'NotReady',
        })),
      ],
      argv,
    );
  });
}

/** The primary's record, at the top level and on ha.primary: bigger than the standby. */
function envConfig(standbyRecord: Record<string, unknown> = {}) {
  return {
    provider: 'hetzner',
    region: 'nbg1',
    secondaryRegion: 'ash',
    masterServerType: 'cx43',
    dbServerType: 'cx43',
    workerServerType: 'cx43',
    minWorkers: 2,
    maxWorkers: 5,
    s3: { bucket: 'b', region: 'nbg1', endpoint: 'https://x', stateBucket: 'sb' },
    ha: {
      primary: { stack: 'e4-primary', region: 'nbg1', masterIp: '10.0.0.1' },
      standby: { stack: 'e4-standby', region: 'ash', masterIp: '10.0.0.9', ...standbyRecord },
      standbyWorkerSpec: { count: 2, serverType: 'cx23' },
    },
  };
}

/** Run the failover's provisioning step over the fake standby. */
function provision(
  over: {
    envConfig?: ReturnType<typeof envConfig>;
    serverTypeOverride?: string;
    resuming?: boolean;
    readStandbySizes?: () => Promise<unknown>;
    deps?: Record<string, unknown>;
  } = {},
) {
  const env = over.envConfig ?? envConfig();
  return provisionStandbyCapacity({
    envName: 'e4',
    envConfig: env,
    projectConfig: { projectName: 'proj', operatorCidrs: [{ cidr: '1.2.3.4/32' }] },
    servers: { primary: { ip: '10.0.0.1' }, standby: { ip: '10.0.0.9', dbIp: '10.0.0.10' } },
    workerSpec: env.ha.standbyWorkerSpec,
    ...(over.serverTypeOverride && { serverTypeOverride: over.serverTypeOverride }),
    ...(over.resuming && { resuming: true }),
    deps: {
      converge,
      kubectl: kubectl(),
      sleep: async (ms: number) => {
        clock += ms ?? 0;
      },
      // As readStackServerSizes reads it: after a refresh that finished.
      readStandbySizes:
        over.readStandbySizes ??
        (async () => ({ servers: serverSizesInState(exported() as never), refreshed: true })),
      ...over.deps,
    },
  } as never);
}

/** The minWorkers each converge ran with, in order. */
const minWorkersRun = () =>
  convergeCalls.map((a) => (a.overrides as { minWorkers: number }).minWorkers);

/** No converge planned, and no up applied, a size change of a server that exists. */
function expectNoResize() {
  for (const events of previews) expect(events.filter((e) => e.op === 'update')).toEqual([]);
  expect(applied.filter((a) => a.op === 'update')).toEqual([]);
  // Every converge ran with the backstop on.
  for (const args of convergeCalls) expect(args.keepServerTypes).toBe(true);
}

/** What the step said, through p.log. */
let said: string[] = [];

beforeAll(() => {
  mkdirSync(KEY_DIR, { recursive: true });
  writeFileSync(join(KEY_DIR, 'deploy_key_e4.pub'), 'ssh-ed25519 AAAASENTINEL e4\n');
});
afterAll(() => {
  rmSync(KEY_DIR, { recursive: true, force: true });
});
beforeEach(() => {
  vi.restoreAllMocks();
  standby = [
    { name: 'proj-e4-standby-master', role: 'master', size: 'cx23' },
    { name: 'proj-e4-standby-db', role: 'db', size: 'cx23' },
  ];
  programs = [];
  previews = [];
  applied = [];
  convergeCalls = [];
  upFailsAfterCreates = null;
  upFailsAfterApply = false;
  upThrows = null;
  neverJoins = [];
  upOptions = [];
  afterUp = null;
  afterFailedUp = null;
  workerNodes = [];
  nodeDeletes = [];
  upStackMock.mockClear();
  said = [];
  for (const level of ['info', 'message', 'warn', 'error', 'success', 'step'] as const) {
    vi.spyOn(p.log, level).mockImplementation((m: string) => {
      said.push(m);
    });
  }
});

/** A worker an earlier run made: its machine in the stack, its Node registered. */
function addWorker(n: number, size: string) {
  const name = `proj-e4-standby-worker-${n}`;
  standby.push({ name, role: 'worker', size });
  workerNodes.push(name);
}

const WHY =
  'failover never resizes a server, since a resize that stalls would hold up the failover.';

/** Date.now on a clock only the step's sleeps move: a join wait reaches its deadline at once. */
function clockOnSleeps() {
  clock = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
}

describe('failover never resizes a standby server', () => {
  it('(1) no ha.standby types recorded: master and db keep what they run, not the primary types', async () => {
    const result = await provision();

    expectNoResize();
    expect(applied).toEqual([
      { op: 'create', name: 'proj-e4-standby-worker-1', to: 'cx23' },
      { op: 'create', name: 'proj-e4-standby-worker-2', to: 'cx23' },
    ]);
    expect(standby.map((s) => s.size)).toEqual(['cx23', 'cx23', 'cx23', 'cx23']);
    expect(result).toEqual({
      provisioned: true,
      sizes: { master: 'cx23', db: 'cx23', worker: 'cx23' },
    });
  });

  it('(3) a record behind the servers: the live size wins, and one line says so', async () => {
    // A scale that stopped before its save (a stalled resize Vultr finished
    // late) left the record on cx23 while the db runs cx33.
    standby[1].size = 'cx33';
    const result = await provision({
      envConfig: envConfig({ masterServerType: 'cx23', dbServerType: 'cx23' }),
    });

    expectNoResize();
    expect(standby.find((s) => s.role === 'db')?.size).toBe('cx33');
    expect(result).toMatchObject({ sizes: { master: 'cx23', db: 'cx33', worker: 'cx23' } });
    expect(said).toContain(
      "the standby's database server runs cx33, not cx23 as .vibecarbon/state.json records, so it " +
        `stays on cx33: ${WHY}`,
    );
  });

  it('(2) a rerun that finds a worker on another size: removed first, then every worker comes up on the spec', async () => {
    addWorker(1, 'cpx31');
    const result = await provision();

    expectNoResize();
    // The drain to 0 workers, then the up: a delete and two creates, never an update.
    expect(minWorkersRun()).toEqual([0, 2]);
    expect(applied).toEqual([
      { op: 'delete', name: 'proj-e4-standby-worker-1' },
      { op: 'create', name: 'proj-e4-standby-worker-1', to: 'cx23' },
      { op: 'create', name: 'proj-e4-standby-worker-2', to: 'cx23' },
    ]);
    // Its Node went with it, or the new worker-1 could not join.
    expect(nodeDeletes).toEqual([['proj-e4-standby-worker-1']]);
    expect(result).toMatchObject({ sizes: { worker: 'cx23' } });
    expect(said).toContain(
      "the standby's 1 worker runs cpx31, not the cx23 this failover brings up, so it removes " +
        "it first and starts every worker on cx23: a cluster's workers all take one size, and " +
        WHY,
    );
  });

  it('(2) -server-type with workers already up: it applies, by removing them first, never by a resize', async () => {
    addWorker(1, 'cx23');
    const result = await provision({ serverTypeOverride: 'cpx41' });

    expectNoResize();
    expect(minWorkersRun()).toEqual([0, 2]);
    expect(applied).toEqual([
      { op: 'delete', name: 'proj-e4-standby-worker-1' },
      { op: 'create', name: 'proj-e4-standby-worker-1', to: 'cpx41' },
      { op: 'create', name: 'proj-e4-standby-worker-2', to: 'cpx41' },
    ]);
    expect(result).toEqual({
      provisioned: true,
      sizes: { master: 'cx23', db: 'cx23', worker: 'cpx41' },
    });
    expect(said).toContain(
      "the standby's 1 worker runs cx23, not the cpx41 this failover brings up, so it removes " +
        "it first and starts every worker on cpx41: a cluster's workers all take one size, and " +
        WHY,
    );
  });

  it('workers already on the size it asks for stay, and no drain runs', async () => {
    addWorker(1, 'cx23');
    const result = await provision();

    expectNoResize();
    expect(minWorkersRun()).toEqual([2]);
    expect(applied).toEqual([{ op: 'create', name: 'proj-e4-standby-worker-2', to: 'cx23' }]);
    expect(nodeDeletes).toEqual([]);
    expect(result).toMatchObject({ sizes: { worker: 'cx23' } });
  });

  it('workers on more than one size: all removed first, then brought up on one, with no refusal', async () => {
    addWorker(1, 'cx23');
    addWorker(2, 'cpx31');
    const result = await provision();

    expectNoResize();
    expect(minWorkersRun()).toEqual([0, 2]);
    expect(applied).toEqual([
      { op: 'delete', name: 'proj-e4-standby-worker-1' },
      { op: 'delete', name: 'proj-e4-standby-worker-2' },
      { op: 'create', name: 'proj-e4-standby-worker-1', to: 'cx23' },
      { op: 'create', name: 'proj-e4-standby-worker-2', to: 'cx23' },
    ]);
    expect(nodeDeletes).toEqual([['proj-e4-standby-worker-1', 'proj-e4-standby-worker-2']]);
    expect(result).toMatchObject({ provisioned: true, sizes: { worker: 'cx23' } });
    expect(said).toContain(
      "1 of the standby's 2 workers runs cpx31, not the cx23 this failover brings up, so it " +
        "removes both first and starts every worker on cx23: a cluster's workers all take one " +
        `size, and ${WHY}`,
    );
    expect(said.join('\n')).not.toMatch(/vibecarbon scale/);
  });

  it('a resumed failover keeps the workers its unfinished run brought up: they may carry the promoted app', async () => {
    addWorker(1, 'cpx31');
    const result = await provision({ resuming: true });

    expectNoResize();
    expect(minWorkersRun()).toEqual([2]);
    expect(applied).toEqual([{ op: 'create', name: 'proj-e4-standby-worker-2', to: 'cpx31' }]);
    expect(nodeDeletes).toEqual([]);
    expect(result).toEqual({
      provisioned: true,
      sizes: { master: 'cx23', db: 'cx23', worker: 'cpx31' },
    });
    expect(said).toContain(
      "the standby's 1 worker runs cpx31, as the unfinished run of this failover brought it up, " +
        'so it stays: the promoted app may run on it. to change its size once the failover has ' +
        'finished, run this after `vibecarbon deploy e4` has rebuilt the old primary, since ' +
        'scale waits for that. it sizes every role on both clusters to <id>, so leave off -type ' +
        "and -y to pick each role's size:\n  vibecarbon scale e4 -type <id> -y",
    );
  });

  it('a resumed failover with -server-type keeps them too, and carries the type to the end', async () => {
    addWorker(1, 'cpx31');
    const result = await provision({ resuming: true, serverTypeOverride: 'cpx41' });

    expectNoResize();
    // No drain: the up only adds the second worker, on the size they run.
    expect(minWorkersRun()).toEqual([2]);
    expect(applied).toEqual([{ op: 'create', name: 'proj-e4-standby-worker-2', to: 'cpx31' }]);
    expect(nodeDeletes).toEqual([]);
    expect(result).toEqual({
      provisioned: true,
      sizes: { master: 'cx23', db: 'cx23', worker: 'cpx31' },
      askedWorker: 'cpx41',
    });
    expect(said).toContain(
      "-server-type cpx41 doesn't apply on a resume: the standby's 1 worker runs cpx31, and " +
        'replacing it would take the promoted app down, so it stays. the scale line at the end ' +
        'of this failover sizes it.',
    );
  });

  it('a resumed failover over workers on more than one size drains them, and says the app is down until the new ones are Ready', async () => {
    addWorker(1, 'cx23');
    addWorker(2, 'cpx31');
    const result = await provision({ resuming: true });

    expectNoResize();
    expect(minWorkersRun()).toEqual([0, 2]);
    expect(applied.map((a) => `${a.op} ${a.to ?? ''}`.trim())).toEqual([
      'delete',
      'delete',
      'create cx23',
      'create cx23',
    ]);
    expect(result).toMatchObject({ sizes: { worker: 'cx23' } });
    expect(result).not.toHaveProperty('askedWorker');
    expect(said).toContain(
      "1 of the standby's 2 workers runs cpx31, not the cx23 this failover brings up, so it " +
        "removes both first and starts every worker on cx23: a cluster's workers all take one " +
        `size, and ${WHY} the promoted app may run on them, so it is down until the new workers ` +
        'are Ready.',
    );
  });

  // Vultr, 2026-12-01, and four before it: a fresh server the provider calls
  // running that never answers. Kept, every rerun would wait on it again.
  it('a resume that adds a worker which never joins goes back to the workers it found, never to 0 and never keeping the new one', async () => {
    addWorker(1, 'cpx31');
    neverJoins = ['proj-e4-standby-worker-2'];
    clockOnSleeps();
    const err = (await provision({ resuming: true }).catch((e: unknown) => e)) as InstanceType<
      typeof AbortProvisioningError
    >;

    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(err.cause).toMatchObject({ name: 'NodesNeverJoinedError' });
    // The up, then back to the 1 worker the standby had before this run.
    expect(minWorkersRun()).toEqual([2, 1]);
    expect(applied).toEqual([
      { op: 'create', name: 'proj-e4-standby-worker-2', to: 'cpx31' },
      { op: 'delete', name: 'proj-e4-standby-worker-2' },
    ]);
    expect(standby.filter((s) => s.role === 'worker').map((s) => s.name)).toEqual([
      'proj-e4-standby-worker-1',
    ]);
    // The kept worker's Node stays: the promoted app may run on it.
    expect(nodeDeletes).toEqual([]);
    expectNoResize();
    expect(err.logLines).toEqual([
      expect.stringMatching(
        /^Provisioning failed \(a worker never joined the cluster: .*\)\. Converging the standby back to the 1 worker it had before this run\.$/,
      ),
      'Standby back to its 1 worker: the converge removed only workers this run added, since one ' +
        'that never joins would hold up every rerun, and kept the ones the promoted app may run ' +
        'on. The rerun that finishes this failover uses them.',
    ]);
  });

  it('that converge back carries the pins and keepServerTypes, and refreshes for itself', async () => {
    addWorker(1, 'cpx31');
    neverJoins = ['proj-e4-standby-worker-2'];
    clockOnSleeps();
    await provision({ resuming: true }).catch(() => {});

    expect(minWorkersRun()).toEqual([2, 1]);
    const back = convergeCalls[1];
    expect(back.keepServerTypes).toBe(true);
    expect(back.overrides).toEqual({
      masterServerType: 'cx23',
      dbServerType: 'cx23',
      workerServerType: 'cpx31',
      minWorkers: 1,
    });
    // Its up follows one that went wrong, so it plans from a fresh refresh.
    expect(back).not.toHaveProperty('stateRefreshed');
    expect(upOptions.map((o) => o.stateRefreshed)).toEqual([true, undefined]);
  });

  it('a resume whose up fails before adding any still goes back to the workers it found', async () => {
    addWorker(1, 'cpx31');
    upFailsAfterCreates = 0;
    const err = (await provision({ resuming: true }).catch((e: unknown) => e)) as InstanceType<
      typeof AbortProvisioningError
    >;

    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(minWorkersRun()).toEqual([2, 1]);
    expect(applied).toEqual([]);
    expect(standby.filter((s) => s.role === 'worker').map((s) => s.name)).toEqual([
      'proj-e4-standby-worker-1',
    ]);
    expect(nodeDeletes).toEqual([]);
  });

  it('a resume that adds no workers and fails keeps the ones it found, with no converge at all', async () => {
    addWorker(1, 'cpx31');
    addWorker(2, 'cpx31');
    upFailsAfterApply = true;
    const err = (await provision({ resuming: true }).catch((e: unknown) => e)) as InstanceType<
      typeof AbortProvisioningError
    >;

    expect(err).toBeInstanceOf(AbortProvisioningError);
    // The up only: no revert.
    expect(minWorkersRun()).toEqual([2]);
    expect(applied).toEqual([]);
    expect(standby.filter((s) => s.role === 'worker')).toHaveLength(2);
    expect(nodeDeletes).toEqual([]);
    expect(err.logLines).toEqual([
      'Provisioning failed (error: resource_unavailable). The standby keeps its workers rather ' +
        'than going back to 0, since the promoted app may run on them, and the rerun that ' +
        'finishes this failover uses them.',
    ]);
  });

  it('a resume whose converge back fails says to finish the failover, never -server-type or destroy', async () => {
    addWorker(1, 'cpx31');
    neverJoins = ['proj-e4-standby-worker-2'];
    clockOnSleeps();
    // The provider finishes a db resize behind the stack after the up.
    afterUp = () => {
      standby[1].size = 'cx33';
    };
    const err = (await provision({ resuming: true }).catch((e: unknown) => e)) as InstanceType<
      typeof AbortProvisioningError
    >;

    expect(minWorkersRun()).toEqual([2, 1]);
    // Its preview refused; its up never ran, so the new worker is still there.
    expect(upStackMock).toHaveBeenCalledTimes(1);
    expect(standby.filter((s) => s.role === 'worker')).toHaveLength(2);
    expect(err.logLines?.slice(1)).toEqual([
      `Revert to 1 worker FAILED (its preview would have resized a server, and ${WHY.slice(0, -1)}; ` +
        'this is a bug in vibecarbon, please report it with this log).',
      'proj-e4-standby-db (db) would have gone from cx33 to cx23',
      'Leftover workers may exist in stack e4-standby; re-run `vibecarbon failover e4` to ' +
        'finish the failover.',
    ]);
  });

  it('a resume never ups below the workers it found: 3 kept, a spec of 2, it ups with 3', async () => {
    addWorker(1, 'cpx31');
    addWorker(2, 'cpx31');
    addWorker(3, 'cpx31');
    const result = await provision({ resuming: true });

    expectNoResize();
    expect(minWorkersRun()).toEqual([3]);
    expect(applied).toEqual([]);
    expect(standby.filter((s) => s.role === 'worker')).toHaveLength(3);
    expect(nodeDeletes).toEqual([]);
    expect(result).toMatchObject({ provisioned: true, sizes: { worker: 'cpx31' } });
    expect(said).toContain(
      "the standby keeps its 3 workers rather than the spec's 2, since the promoted app may run " +
        'on any of them.',
    );
  });

  it('a first run with the same 3 workers and a spec of 2 still ups with 2, and says nothing of keeping them', async () => {
    addWorker(1, 'cx23');
    addWorker(2, 'cx23');
    addWorker(3, 'cx23');
    await provision();

    expectNoResize();
    expect(minWorkersRun()).toEqual([2]);
    expect(applied).toEqual([{ op: 'delete', name: 'proj-e4-standby-worker-3' }]);
    expect(said.join('\n')).not.toMatch(/rather than the spec's/);
  });

  it("a resume over 3 workers on two sizes drains them and ups with the spec's 2", async () => {
    addWorker(1, 'cx23');
    addWorker(2, 'cpx31');
    addWorker(3, 'cx23');
    await provision({ resuming: true });

    expect(minWorkersRun()).toEqual([0, 2]);
    expect(said.join('\n')).not.toMatch(/rather than the spec's/);
  });

  it('a resume over more workers than the spec counts them in its stall lines too', async () => {
    addWorker(1, 'cpx31');
    addWorker(2, 'cpx31');
    addWorker(3, 'cpx31');
    upThrows = Object.assign(new Error('the provider stalled a resize'), {
      name: 'ResizeStallError',
      logLines: ['the provider stalled a resize'],
      hint: 'rerun',
    });
    const err = (await provision({
      resuming: true,
      deps: { countStandbyWorkers: async () => null, standbyLedger: { invalidateStep: () => {} } },
    }).catch((e: unknown) => e)) as InstanceType<typeof AbortProvisioningError>;

    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(err.logLines?.[1]).toMatch(/^This failover asked for 3 workers on the standby,/);
  });

  it('a first run whose up fails still goes back to 0 workers', async () => {
    addWorker(1, 'cx23');
    upFailsAfterCreates = 0;
    await provision().catch(() => {});
    expect(minWorkersRun()).toEqual([2, 0]);
    expect(standby.filter((s) => s.role === 'worker')).toEqual([]);
  });

  it('a resume whose revert fails says to finish the failover, never -server-type or destroy', async () => {
    // Workers on two sizes: drained (the app is down anyway), so a failed
    // up reverts, and the revert's preview refuses a late db resize.
    addWorker(1, 'cx23');
    addWorker(2, 'cpx31');
    upFailsAfterCreates = 0;
    afterFailedUp = () => {
      standby[1].size = 'cx33';
    };
    const err = (await provision({ resuming: true }).catch((e: unknown) => e)) as InstanceType<
      typeof AbortProvisioningError
    >;

    expect(minWorkersRun()).toEqual([0, 2, 0]);
    expect(err.logLines?.at(-1)).toBe(
      'Leftover workers may exist in stack e4-standby; re-run `vibecarbon failover e4` to ' +
        'finish the failover.',
    );
  });

  it('-server-type with no workers yet: they are created on it, nothing existing is resized', async () => {
    const result = await provision({ serverTypeOverride: 'cpx41' });

    expectNoResize();
    expect(applied.map((a) => a.to)).toEqual(['cpx41', 'cpx41']);
    expect(result).toEqual({
      provisioned: true,
      sizes: { master: 'cx23', db: 'cx23', worker: 'cpx41' },
    });
  });

  it('the 0-worker revert after a failed up resizes nothing either', async () => {
    upFailsAfterCreates = 1;
    const err = await provision({
      envConfig: envConfig({ masterServerType: 'cx43', dbServerType: 'cx43' }),
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AbortProvisioningError);
    // The up and the revert, both converged on what runs.
    expect(minWorkersRun()).toEqual([2, 0]);
    expectNoResize();
    expect(applied).toEqual([
      { op: 'create', name: 'proj-e4-standby-worker-1', to: 'cx23' },
      { op: 'delete', name: 'proj-e4-standby-worker-1' },
    ]);
    expect(standby.map((s) => s.size)).toEqual(['cx23', 'cx23']);
  });

  it('a revert whose preview would resize is refused too, and its lines name the server and call it a bug', async () => {
    upFailsAfterCreates = 1;
    // The provider finishes a db resize behind the stack while the up fails.
    afterUp = () => {
      standby[1].size = 'cx33';
    };
    const err = (await provision().catch((e: unknown) => e)) as InstanceType<
      typeof AbortProvisioningError
    >;

    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(minWorkersRun()).toEqual([2, 0]);
    // The revert's preview planned the db's resize; its up never ran.
    expect(previews[1].filter((e) => e.op === 'update')).toHaveLength(1);
    expect(upStackMock).toHaveBeenCalledTimes(1);
    expect(applied).toEqual([{ op: 'create', name: 'proj-e4-standby-worker-1', to: 'cx23' }]);
    expect(standby.find((s) => s.role === 'db')?.size).toBe('cx33');
    expect(err.logLines?.slice(1)).toEqual([
      `Revert to 0 workers FAILED (its preview would have resized a server, and ${WHY.slice(0, -1)}; ` +
        'this is a bug in vibecarbon, please report it with this log).',
      'proj-e4-standby-db (db) would have gone from cx33 to cx23',
      'Leftover workers may exist in stack e4-standby; re-run `vibecarbon failover e4` ' +
        '(optionally with `-server-type <id>`) or `vibecarbon destroy e4` to clean up.',
    ]);
  });

  it("the standby's state can't be read: refused before any converge", async () => {
    const err = (await provision({
      readStandbySizes: async () => {
        throw new Error('NoSuchBucket: the state bucket is gone\nmore');
      },
    }).catch((e: unknown) => e)) as InstanceType<typeof AbortProvisioningError>;

    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(convergeCalls).toEqual([]);
    expect(err.logLines).toEqual([
      "could not read the standby's servers from its state (NoSuchBucket: the state bucket is " +
        "gone), so failover can't tell what size each one runs. nothing was changed.",
    ]);
  });
});

describe('the drain and the up plan from the state the size read refreshed', () => {
  it('both skip their own refresh after a read that refreshed', async () => {
    addWorker(1, 'cpx31');
    await provision();

    expect(convergeCalls.map((a) => a.stateRefreshed)).toEqual([true, true]);
    // What reaches upStack, and so prepareStackForUp (iac/stack-refresh-skip.test.ts).
    expect(upOptions.map((o) => o.stateRefreshed)).toEqual([true, true]);
  });

  it('the revert refreshes for itself: its up follows a failed one', async () => {
    upFailsAfterCreates = 1;
    await provision().catch(() => {});

    expect(minWorkersRun()).toEqual([2, 0]);
    expect(convergeCalls.map((a) => a.stateRefreshed)).toEqual([true, undefined]);
    expect(upOptions.map((o) => o.stateRefreshed)).toEqual([true, undefined]);
  });

  it('a read whose refresh failed: the up refreshes for itself', async () => {
    await provision({
      readStandbySizes: async () => ({
        servers: serverSizesInState(exported() as never),
        refreshed: false,
      }),
    });

    expect(convergeCalls.map((a) => a.stateRefreshed)).toEqual([undefined]);
    expect(upOptions.map((o) => o.stateRefreshed)).toEqual([undefined]);
  });
});

describe('the backstop: a converge that would still resize is refused at its preview', () => {
  const HINT_HEAD =
    'this check should never fire, so it is a bug in vibecarbon: please report it at ' +
    'https://github.com/hyperformant/vibecarbon/issues with this log so it gets fixed.';
  const HINT_TAIL =
    'a newer vibecarbon may already fix it, so update with npm i -g vibecarbon and run the ' +
    'same failover again:\n  vibecarbon failover e4';

  // A regression stand-in: nothing read from the state, so the converge
  // takes the record, which is behind the servers. The preview plans the
  // db's resize; the converge refuses it before the up, and failover does
  // not revert (nothing changed).
  it('refuses before the up, names the server, and calls itself a bug, never pointing at scale', async () => {
    standby[1].size = 'cx33';
    const err = (await provision({
      envConfig: envConfig({ masterServerType: 'cx23', dbServerType: 'cx23' }),
      readStandbySizes: async () => null,
    }).catch((e: unknown) => e)) as InstanceType<typeof AbortProvisioningError>;

    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(previews).toHaveLength(1);
    expect(previews[0].filter((e) => e.op === 'update')).toHaveLength(1);
    expect(upStackMock).not.toHaveBeenCalled();
    expect(convergeCalls).toHaveLength(1);
    expect(applied).toEqual([]);
    expect(err.logLines).toEqual([
      'failover stopped before changing anything: bringing up the standby would have resized a ' +
        `server, and ${WHY}`,
      'proj-e4-standby-db (db) would have gone from cx33 to cx23',
    ]);
    expect(err.hint).toBe(`${HINT_HEAD} nothing was changed. ${HINT_TAIL}`);
    expect(err.hint).not.toMatch(/vibecarbon scale/);
  });

  it('a resize that lands between the drain and the up is caught by the up preview, and says what changed', async () => {
    addWorker(1, 'cpx31');
    // The provider finishes a db resize behind the stack right after the drain.
    afterUp = () => {
      standby[1].size = 'cx33';
    };
    const err = (await provision().catch((e: unknown) => e)) as InstanceType<
      typeof AbortProvisioningError
    >;

    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(minWorkersRun()).toEqual([0, 2]);
    expect(upStackMock).toHaveBeenCalledTimes(1);
    expect(applied).toEqual([{ op: 'delete', name: 'proj-e4-standby-worker-1' }]);
    expect(err.logLines?.[0]).toBe(
      "failover stopped after removing the standby's workers and before resizing anything: " +
        `bringing up the standby would have resized a server, and ${WHY}`,
    );
    expect(err.hint).toBe(
      `${HINT_HEAD} the primary is untouched, and the standby lost only the workers failover ` +
        `removed first, which the next run brings up again. ${HINT_TAIL}`,
    );
  });
});
