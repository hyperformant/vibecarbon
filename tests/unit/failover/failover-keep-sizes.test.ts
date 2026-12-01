/**
 * Failover never resizes a server (lib/deploy/failover-sizes.js), on every
 * converge it runs: the up, the 0-worker revert, and a rerun or resumed
 * failover that finds workers an earlier run made.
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
 *   (2) workers already on another size (a rerun, `-server-type`, drift);
 *   (3) a record behind the servers (a scale that stalled or failed before
 *       its save, or a resize the provider finished late);
 *   and the backstop: a regression that hands the converge a size the
 *   server does not run is refused at the preview, before the up.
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

/** What Pulumi would plan for a program config against the state. */
function planFor(cfg: Record<string, unknown>) {
  const sizeOf: Record<Role, unknown> = {
    master: cfg.masterServerType,
    db: cfg.dbServerType,
    worker: cfg.workerServerType,
  };
  const events: Array<Record<string, unknown>> = [];
  for (const s of standby) {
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
  const workers = standby.filter((s) => s.role === 'worker');
  const want = Number(cfg.minWorkers);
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

const upStackMock = vi.fn(async () => {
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
        throw new Error('error: resource_unavailable');
      }
      creates += 1;
      applied.push({ op: 'create', name, to });
      standby.push({ name, role: 'worker', size: String(to) });
    } else if (e.op === 'delete') {
      applied.push({ op: 'delete', name });
      standby = standby.filter((x) => x.name !== name);
    }
  }
  return {
    outputs: { masterIp: '10.0.0.9', k3sToken: 'SENTINEL-k3s-token' },
    summary: {},
  };
});

vi.mock('../../../src/lib/iac/index.js', () => ({
  upStack: (...a: unknown[]) => upStackMock(...(a as [])),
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

/** The cluster's nodes once the converge has run: every worker in the stack, Ready. */
function kubectl() {
  return vi.fn(async (argv: string[]) =>
    getNodesOutput(
      [
        { name: 'proj-e4-standby-master', labels: MASTER_LABELS },
        { name: 'proj-e4-standby-db', labels: DB_LABELS },
        ...standby.filter((s) => s.role === 'worker').map((s) => ({ name: s.name })),
      ],
      argv,
    ),
  );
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
    readStandbySizes?: () => Promise<unknown>;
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
    deps: {
      converge,
      kubectl: kubectl(),
      sleep: async () => {},
      readStandbySizes:
        over.readStandbySizes ?? (async () => serverSizesInState(exported() as never)),
    },
  } as never);
}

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
  upStackMock.mockClear();
  said = [];
  for (const level of ['info', 'message', 'warn', 'error', 'success', 'step'] as const) {
    vi.spyOn(p.log, level).mockImplementation((m: string) => {
      said.push(m);
    });
  }
});

describe('failover keeps every standby server at the size it runs', () => {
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
      "the standby's database server runs cx33, not cx23 as .vibecarbon.json records, so it " +
        'stays on cx33: failover never resizes a server, since a resize that stalls would hold up ' +
        'the failover.',
    );
  });

  it('(2) a rerun that finds a worker an earlier run made on another size: every worker takes its size', async () => {
    standby.push({ name: 'proj-e4-standby-worker-1', role: 'worker', size: 'cpx31' });
    const result = await provision();

    expectNoResize();
    expect(applied).toEqual([{ op: 'create', name: 'proj-e4-standby-worker-2', to: 'cpx31' }]);
    expect(result).toMatchObject({ sizes: { worker: 'cpx31' } });
    expect(said).toContain(
      "the standby's 1 worker runs cpx31, not cx23 as .vibecarbon.json records for it, so " +
        "every worker stays on or starts at cpx31: a cluster's workers all take one size, and " +
        'failover never resizes a server, since a resize that stalls would hold up the failover.',
    );
  });

  it('(2) -server-type with workers already up: it waits for the scale line at the end, and says why', async () => {
    standby.push({ name: 'proj-e4-standby-worker-1', role: 'worker', size: 'cx23' });
    const result = await provision({ serverTypeOverride: 'cpx41' });

    expectNoResize();
    expect(applied).toEqual([{ op: 'create', name: 'proj-e4-standby-worker-2', to: 'cx23' }]);
    expect(result).toEqual({
      provisioned: true,
      sizes: { master: 'cx23', db: 'cx23', worker: 'cx23' },
    });
    expect(said).toContain(
      "-server-type cpx41 can't apply to this failover: the standby already runs 1 worker on " +
        "cx23, a cluster's workers all take one size, and failover never resizes a server, since " +
        'a resize that stalls would hold up the failover. it goes into the scale line at the end ' +
        'instead.',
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
    expect(convergeCalls.map((a) => (a.overrides as { minWorkers: number }).minWorkers)).toEqual([
      2, 0,
    ]);
    expectNoResize();
    expect(applied).toEqual([
      { op: 'create', name: 'proj-e4-standby-worker-1', to: 'cx23' },
      { op: 'delete', name: 'proj-e4-standby-worker-1' },
    ]);
    expect(standby.map((s) => s.size)).toEqual(['cx23', 'cx23']);
  });

  it('workers on more than one size: refused before any converge, with the way on', async () => {
    standby.push(
      { name: 'proj-e4-standby-worker-1', role: 'worker', size: 'cx23' },
      { name: 'proj-e4-standby-worker-2', role: 'worker', size: 'cpx31' },
    );
    const err = (await provision().catch((e: unknown) => e)) as InstanceType<
      typeof AbortProvisioningError
    >;

    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(convergeCalls).toEqual([]);
    expect(programs).toEqual([]);
    expect(err.logLines).toEqual([
      "the standby's workers run more than one size (cx23: proj-e4-standby-worker-1; cpx31: " +
        "proj-e4-standby-worker-2), and a cluster's workers all take one size, so this failover " +
        "can't bring them up without resizing one. failover never resizes a server, since a " +
        'resize that stalls would hold up the failover. nothing was changed.',
    ]);
    expect(err.hint?.endsWith('\n  vibecarbon scale e4')).toBe(true);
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

describe('the backstop: a converge that would still resize is refused at its preview', () => {
  // A regression stand-in: nothing read from the state, so the converge
  // takes the record, which is behind the servers. The preview plans the
  // db's resize; the converge refuses it before the up, and failover does
  // not revert (nothing changed).
  it('refuses before the up, names the server, and says to size the standby first', async () => {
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
        'server, and failover never resizes a server, since a resize that stalls would hold up ' +
        'the failover.',
      'proj-e4-standby-db (db) would have gone from cx33 to cx23',
    ]);
    expect(err.hint).toBe(
      'to go on, size the standby first, then run this failover again. scale sizes both ' +
        'clusters and takes the standby back to no workers, so the failover finds nothing to ' +
        'resize:\n  vibecarbon scale e4',
    );
  });
});
