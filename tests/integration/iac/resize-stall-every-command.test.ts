/**
 * The stall watch on every up (lib/iac/index.js runUp), on the real Pulumi
 * engine, in the shapes the commands other than scale give it: a file://
 * backend in a tmp dir and the fake cloud's resource plugin (fakecloud/),
 * whose Server stands in for a Vultr instance, as in
 * resize-stall-cancel.test.ts (which pins #631's scale stop).
 *
 * Pinned, with the watch's minutes shrunk to seconds:
 *   (a) a failover's converge, which creates the standby's workers while it
 *       resizes: the stop never terminates Pulumi while a create is in
 *       flight, even once its fallback passed. The create lands in the
 *       state, the stalled update stays only as a pending `updating`
 *       operation, and the stop names the failover and its rerun line;
 *   (b) the up run again, as convergeClusterInfra runs it (a preview, no
 *       refresh first, then the up), after the cloud put the server back on
 *       its old size: it resizes that server in place and creates, replaces
 *       and deletes nothing. A failover's own rerun no longer asks for the
 *       resize at all ((d)); a scale's does;
 *   (c) a deploy's up, whose server stays on but stops answering on its old
 *       size (run 46515843791): the stop says unreachable and names the
 *       deploy; the deploy run again (its up only) after the cloud finished
 *       the resize late changes nothing;
 *   (d) a failover's read of what the standby runs (readStackServerSizes),
 *       after a resize the cloud finished late: it refreshes first, as the up
 *       does, so it reads the size the server runs, not the one the stopped
 *       up left in the state, and an up built on the size it read, planning
 *       from the state that read refreshed (stateRefreshed), resizes nothing
 *       (lib/deploy/failover-sizes.js).
 *
 * Skipped locally where no pulumi CLI is installed. Under CI the integration
 * job installs it, and a missing CLI fails this test instead of skipping it.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pulumi from '@pulumi/pulumi';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetStateProbesForTests,
  countStackServers,
  getOrCreateStack,
  readStackServerSizes,
  upStack,
} from '../../../src/lib/iac/index.js';
import { ResizeStallError, serverSizesInState } from '../../../src/lib/iac/resize-stall.js';
import {
  __resetStatePassphraseForTests,
  statePassphraseFingerprint,
} from '../../../src/lib/state-passphrase.js';
import { pulumiOnPath } from '../../_shared/pulumi-cli.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';

const hasPulumi = pulumiOnPath();

const PROJECT = 'stalltest';
const PASSPHRASE = 'c3RhbGxzdGFsbHN0YWxsc3RhbGxzdGFsbHN0YWxsc3Rh';
const root = createTempDir('vc-resize-stall-cmd-');
const backend = join(root, 'state');
const cloudFile = join(root, 'cloud.json');
const projectDir = join(root, 'project');
const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fakecloud');

type Server = { size: string; ip: string; power?: string; answers?: boolean };
type Cloud = {
  next: number;
  servers: Record<string, Server>;
  stallResizes?: string[];
  quietResizes?: string[];
  gateCreates?: string[];
  releaseCreates?: string[];
};
const readCloud = (): Cloud => JSON.parse(readFileSync(cloudFile, 'utf8'));
const writeCloud = (c: Cloud) => writeFileSync(cloudFile, JSON.stringify(c));
const editCloud = (edit: (c: Cloud) => void) => {
  const cloud = readCloud();
  edit(cloud);
  writeCloud(cloud);
};

vi.mock('../../../src/lib/iac/create-timeout.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/lib/iac/create-timeout.js')>();
  return {
    ...actual,
    SERVER_RESOURCE_TYPES: Object.freeze({
      ...actual.SERVER_RESOURCE_TYPES,
      'fakecloud:index:Server': {
        noun: 'server',
        sizeInput: 'size',
        nameInput: 'name',
        labelsInput: 'tags',
        locationInput: 'region',
        userDataInput: 'userData',
        imageInput: 'size',
      },
    }),
  };
});

// The provider: watches resizes and reads a server's power, size and whether
// it answers from the cloud file, as VultrProvider.readResizeState reads an
// instance and probes its SSH port.
vi.mock('../../../src/lib/providers/index.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/lib/providers/index.js')>();
  const { readFileSync: read } = await import('node:fs');
  class FakeCloudProvider {
    static NAME = 'FakeCloud';
    static SERVER_RESOURCE_TYPE = 'fakecloud:index:Server';
    static RESIZE_STALL_WATCH = Object.freeze({ planInput: 'size', publicIpOutput: 'ip' });
    static IAC_STACK_CONFIG = {};
    static RETIRED_STACK_RESOURCES = Object.freeze([]);
    async readResizeState(serverId: string) {
      const cloud = JSON.parse(read(process.env.FAKECLOUD_FILE as string, 'utf8'));
      const server = cloud.servers[serverId];
      if (!server) throw new Error(`no server ${serverId}`);
      const poweredOn = server.power !== 'off';
      return {
        poweredOn,
        plan: server.size,
        detail: `power ${server.power ?? 'on'}`,
        ...(poweredOn && { reachable: server.answers !== false }),
      };
    }
  }
  const isFake = (name: string) => name === 'fakecloud';
  return {
    ...actual,
    getProviderClass: (name: string) =>
      isFake(name) ? FakeCloudProvider : actual.getProviderClass(name),
    getProvider: (name: string, token: string) =>
      isFake(name) ? new FakeCloudProvider() : actual.getProvider(name, token),
  };
});

class FakeServer extends pulumi.CustomResource {
  declare readonly ip: pulumi.Output<string>;
  constructor(
    name: string,
    args: { name: string; size: string; region: string; tags: string[]; userData: string },
    opts?: pulumi.CustomResourceOptions,
  ) {
    super('fakecloud:index:Server', name, { ...args, ip: undefined }, opts);
  }
}

/** A cluster's db and `workers` workers, all on `size`, as the k8s programs name them. */
const program = (size: string, workers: number) => async () => {
  const node = (name: string, role: string) =>
    new FakeServer(
      name,
      {
        name: `stalltest-prod-${name}`,
        size,
        region: 'ewr',
        tags: ['project:stalltest', `role:${role}`],
        userData: '#cloud-config\n',
      },
      { ignoreChanges: ['userData'] },
    );
  const db = node('db', 'db');
  const ids: Record<string, pulumi.Output<string>> = { dbId: db.id };
  for (let i = 1; i <= workers; i += 1) ids[`worker${i}Id`] = node(`worker-${i}`, 'worker').id;
  return ids;
};

const opts = { projectName: PROJECT, projectDir, provider: 'fakecloud' };
const FAILOVER = 'vibecarbon failover prod -server-type big -y';
const DEPLOY = 'vibecarbon deploy prod -server-type big -y';
const SAFE = new Set(['same', 'update', 'read']);

/** Every file under `dir`, relative to it. */
const filesUnder = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((d) => d.isFile())
        .map((d) => join(d.parentPath, d.name).slice(dir.length + 1))
    : [];

async function stateOf(stackName: string) {
  const stack = await getOrCreateStack(stackName, program('big', 2), {
    ...opts,
    requireExisting: true,
  });
  return (await stack.exportStack()).deployment;
}

/** A converge's preview, as convergeClusterInfra runs it: no refresh first. */
async function previewOps(stackName: string, prog: () => Promise<unknown>) {
  const stack = await getOrCreateStack(stackName, prog, { ...opts, requireExisting: true });
  const ops: Array<{ op: string; urn: string }> = [];
  await stack.preview({
    color: 'never',
    onEvent: (event) => {
      const meta = event?.resourcePreEvent?.metadata;
      if (meta) ops.push({ op: meta.op, urn: meta.urn });
    },
  });
  return ops;
}

/** The watch's log lines so far (progressLog writes them to stderr with no spinner). */
let logged: () => string[] = () => [];

async function until(what: string, check: () => boolean, ms = 60_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const changesOf = (summary: unknown) =>
  ((summary as { resourceChanges?: Record<string, number> })?.resourceChanges ?? {}) as Record<
    string,
    number
  >;

describe.runIf(hasPulumi || process.env.CI)('the stall watch on every up (real engine)', () => {
  beforeAll(() => {
    mkdirSync(backend);
    mkdirSync(projectDir);
    writeFileSync(
      join(projectDir, '.vibecarbon.json'),
      `${JSON.stringify({ stateEncryption: { fingerprint: statePassphraseFingerprint(PASSPHRASE) } })}\n`,
    );
    writeCloud({ next: 1, servers: {} });
  });
  afterAll(() => {
    cleanupTempDir(root);
  });
  beforeEach(() => {
    expect(hasPulumi, 'CI must install the pulumi CLI (test.yml integration job)').toBe(true);
    process.env.PULUMI_BACKEND_URL = `file://${backend}`;
    process.env.FAKECLOUD_FILE = cloudFile;
    process.env.PATH = `${PLUGIN_DIR}:${process.env.PATH}`;
    process.env.VIBECARBON_STATE_PASSPHRASE = PASSPHRASE;
    delete process.env.PULUMI_CONFIG_PASSPHRASE;
    delete process.env.PULUMI_CONFIG_PASSPHRASE_FILE;
    __resetStatePassphraseForTests();
    __resetStateProbesForTests();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logged = () => spy.mock.calls.map((c) => c.map(String).join(' '));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a failover: never terminates with a create in flight, and an up run again resizes in place and creates nothing', async () => {
    const first = await upStack('fo', program('small', 1), opts);
    const dbId = String(first.outputs.dbId);
    const worker1 = String(first.outputs.worker1Id);
    editCloud((c) => {
      c.stallResizes = [dbId];
      c.gateCreates = ['stalltest-prod-worker-2'];
    });
    const serversBefore = Object.keys(readCloud().servers).length;

    // The failover's converge: the db's resize stalls while worker-2 is
    // being created. The fallback terminate is 0.3 s, so only the in-flight
    // create can be what holds the second interrupt back.
    let settled = false;
    const up = upStack('fo', program('big', 2), {
      ...opts,
      resizeStall: {
        command: 'failover',
        rerunCommand: FAILOVER,
        side: 'standby',
        thresholdMs: 1500,
        pollMs: 200,
        terminateAfterMs: 300,
      },
    }).then(
      () => null,
      (e: unknown) => e,
    );
    void up.then(() => {
      settled = true;
    });

    await until('the stop', () => logged().some((l) => l.includes('stopping the failover')));
    // Stopped, and well past its fallback: the up still waits on the create.
    await new Promise((r) => setTimeout(r, 3000));
    expect(settled).toBe(false);
    expect(Object.keys(readCloud().servers)).toHaveLength(serversBefore);

    editCloud((c) => {
      c.releaseCreates = ['stalltest-prod-worker-2'];
    });
    const err = await up;

    // (a) The stop, in the failover's words.
    expect(err).toBeInstanceOf(ResizeStallError);
    const stall = err as ResizeStallError;
    expect(stall.message).toContain('powered off and still on small for 0 minutes');
    expect(stall.message).toContain(
      'so the failover stopped here rather than wait up to an hour on it.',
    );
    expect(stall.message).toContain(
      'It is on the standby cluster your app is failing over to, so the failover cannot finish until it is back.',
    );
    expect(stall.hint.endsWith(`\n  ${FAILOVER}`)).toBe(true);
    // The create finished and is in the state; only the stalled update is pending.
    const cloud = readCloud();
    expect(Object.keys(cloud.servers)).toHaveLength(serversBefore + 1);
    expect(filesUnder(join(backend, '.pulumi/locks'))).toEqual([]);
    const state = await stateOf('fo');
    const pending = state.pending_operations ?? [];
    expect(pending.map((op: { type: string }) => op.type)).toEqual(['updating']);
    expect(pending[0].resource.urn).toMatch(/::db$/);
    const worker2 = (state.resources ?? []).find((r: { urn: string }) =>
      r.urn.endsWith('::worker-2'),
    );
    expect(worker2?.id).toBeTruthy();
    expect(cloud.servers[worker2.id]).toBeDefined();
    // What the failover's stop says it left (failover.js standbyStallLines):
    // the state holds both workers, the one this up made included, while the
    // stack's outputs are still the last finished up's, with one worker.
    expect(await countStackServers('fo', 'worker', opts)).toBe(2);
    const outputs = await (
      await getOrCreateStack('fo', program('big', 2), { ...opts, requireExisting: true })
    ).outputs();
    expect(Object.keys(outputs).sort()).toEqual(['dbId', 'worker1Id']);

    // (b) The cloud puts the db back on, on its old size; the failover runs again.
    editCloud((c) => {
      c.servers[dbId] = { ...c.servers[dbId], size: 'small', power: 'on' };
      c.stallResizes = [];
      c.gateCreates = [];
    });
    const nextId = readCloud().next;
    const planned = await previewOps('fo', program('big', 2));
    expect(planned.filter((o) => !SAFE.has(o.op))).toEqual([]);

    const rerun = await upStack('fo', program('big', 2), {
      ...opts,
      resizeStall: { command: 'failover', rerunCommand: FAILOVER, side: 'standby' },
    });
    const changes = changesOf(rerun.summary);
    expect(changes.create ?? 0).toBe(0);
    expect(changes.replace ?? 0).toBe(0);
    expect(changes.delete ?? 0).toBe(0);
    expect(changes.update).toBe(1);
    expect(rerun.outputs.dbId).toBe(dbId);
    expect(rerun.outputs.worker1Id).toBe(worker1);
    expect(rerun.outputs.worker2Id).toBe(worker2.id);
    expect(readCloud().next).toBe(nextId);
    expect(readCloud().servers[dbId]).toMatchObject({ size: 'big', power: 'on' });
    expect((await stateOf('fo')).pending_operations ?? []).toEqual([]);
  }, 240_000);

  it('a deploy: a server on, on its old size, and not answering stops it; its rerun after a late finish changes nothing', async () => {
    const first = await upStack('dep', program('small', 1), opts);
    const dbId = String(first.outputs.dbId);
    const worker1 = String(first.outputs.worker1Id);
    editCloud((c) => {
      c.quietResizes = [dbId];
    });

    const started = Date.now();
    const err = await upStack('dep', program('big', 1), {
      ...opts,
      resizeStall: {
        command: 'deploy',
        rerunCommand: DEPLOY,
        thresholdMs: 1500,
        pollMs: 200,
        terminateAfterMs: 90_000,
      },
    }).then(
      () => null,
      (e: unknown) => e,
    );

    // (c) The stop: the server answered, then did not, on its old size.
    expect(err).toBeInstanceOf(ResizeStallError);
    const stall = err as ResizeStallError;
    expect(stall.message).toMatch(
      new RegExp(
        `^FakeCloud has kept the database server stalltest-prod-db \\(instance ${dbId}, 10\\.0\\.0\\.${dbId}, ewr\\) unreachable and still on small for 0 minutes`,
      ),
    );
    expect(stall.message).toContain(
      '(FakeCloud reports power on, but it has not answered on its SSH port from here), so the deploy stopped here',
    );
    expect(stall.hint.endsWith(`\n  ${DEPLOY}`)).toBe(true);
    expect((Date.now() - started) / 1000).toBeLessThan(60);
    expect(readCloud().servers[dbId]).toMatchObject({ size: 'small', answers: false });
    expect(readCloud().servers[dbId].power).toBeUndefined();
    expect(filesUnder(join(backend, '.pulumi/locks'))).toEqual([]);

    // The cloud finishes the resize late; the deploy runs again (its up only:
    // a deploy previews nothing first).
    editCloud((c) => {
      c.servers[dbId] = { ...c.servers[dbId], size: 'big', answers: true };
      c.quietResizes = [];
    });
    const nextId = readCloud().next;
    const rerun = await upStack('dep', program('big', 1), {
      ...opts,
      resizeStall: { command: 'deploy', rerunCommand: DEPLOY },
    });
    const changes = changesOf(rerun.summary);
    expect(changes.create ?? 0).toBe(0);
    expect(changes.replace ?? 0).toBe(0);
    expect(changes.delete ?? 0).toBe(0);
    expect(changes.update ?? 0).toBe(0);
    expect(rerun.outputs.dbId).toBe(dbId);
    expect(rerun.outputs.worker1Id).toBe(worker1);
    expect(readCloud().next).toBe(nextId);
    expect((await stateOf('dep')).pending_operations ?? []).toEqual([]);
  }, 240_000);
  it('a failover reads what a server runs after a late resize, so its converge resizes nothing', async () => {
    const first = await upStack('rd', program('small', 0), opts);
    const dbId = String(first.outputs.dbId);
    editCloud((c) => {
      c.stallResizes = [dbId];
    });
    // A scale's resize of the db stalls and is stopped.
    const err = await upStack('rd', program('big', 0), {
      ...opts,
      resizeStall: {
        command: 'scale',
        rerunCommand: 'vibecarbon scale prod -type big -y',
        thresholdMs: 1500,
        pollMs: 200,
        terminateAfterMs: 300,
      },
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ResizeStallError);

    // The cloud finishes the resize late: the db runs big, the state says small.
    editCloud((c) => {
      c.servers[dbId] = { ...c.servers[dbId], size: 'big', power: 'on' };
      c.stallResizes = [];
    });
    const db = { urn: expect.stringMatching(/::db$/), name: 'stalltest-prod-db', role: 'db' };
    expect(serverSizesInState((await stateOf('rd')).resources)).toEqual([{ ...db, type: 'small' }]);

    // (d) The failover's read refreshes first, and says it did.
    const read = await readStackServerSizes('rd', opts);
    expect(read).toEqual({ servers: [{ ...db, type: 'big' }], refreshed: true });
    const dbSize = String(read.servers.find((s) => s.role === 'db')?.type);

    // Its converge, built on the size it read, with a worker, planning from
    // the state that read refreshed (no second refresh): creates, resizes
    // nothing.
    const nextId = readCloud().next;
    const up = await upStack('rd', program(dbSize, 1), {
      ...opts,
      stateRefreshed: true,
      resizeStall: { command: 'failover', rerunCommand: FAILOVER, side: 'standby' },
    });
    const changes = changesOf(up.summary);
    expect(changes.update ?? 0).toBe(0);
    expect(changes.replace ?? 0).toBe(0);
    expect(changes.delete ?? 0).toBe(0);
    expect(changes.create).toBe(1);
    expect(up.outputs.dbId).toBe(dbId);
    expect(readCloud().next).toBe(nextId + 1);
    expect(readCloud().servers[dbId]).toMatchObject({ size: 'big', power: 'on' });
  }, 240_000);
});
