/**
 * The stall watch's stop, on the real Pulumi engine: a file:// backend in a
 * tmp dir and the fake cloud's resource plugin (fakecloud/), whose Server
 * stands in for a Vultr instance here. Its provider class watches resizes
 * (RESIZE_STALL_WATCH, planInput `size`), and a server whose id is in the
 * cloud's `stallResizes` is one the cloud abandoned mid-resize: it goes off
 * on its old size and its update never returns, as Vultr's did in runs
 * 45994716507 and 46026681963 until the provider's hour ran out.
 *
 * Pinned, with the watch's minutes shrunk to seconds:
 *   (a) the scale's upStack stops with ResizeStallError within seconds,
 *       not the update's hour; the other server's resize, which the cloud
 *       did finish, is in the state. The stop leaves no lock, and the
 *       stopped update stays only as a pending `updating` operation;
 *   (b) the cloud finishes the resize: the next scale's preview (as
 *       convergeClusterInfra runs it, before any refresh) and up go
 *       through, create, replace and delete nothing, and the server keeps
 *       its id. The pending operation is gone;
 *   (c) the cloud reverts it (the server back on, on its old size): the
 *       next scale resizes that server in place, the same server, and
 *       nothing else.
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
  getOrCreateStack,
  upStack,
} from '../../../src/lib/iac/index.js';
import { ResizeStallError } from '../../../src/lib/iac/resize-stall.js';
import {
  __resetStatePassphraseForTests,
  statePassphraseFingerprint,
} from '../../../src/lib/state-passphrase.js';
import { pulumiOnPath } from '../../_shared/pulumi-cli.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';

const hasPulumi = pulumiOnPath();

const PROJECT = 'stalltest';
const PASSPHRASE = 'c3RhbGxzdGFsbHN0YWxsc3RhbGxzdGFsbHN0YWxsc3Rh';
const root = createTempDir('vc-resize-stall-');
const backend = join(root, 'state');
const cloudFile = join(root, 'cloud.json');
const projectDir = join(root, 'project');
const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fakecloud');

type Server = { size: string; ip: string; power?: string };
type Cloud = { next: number; servers: Record<string, Server>; stallResizes?: string[] };
const readCloud = (): Cloud => JSON.parse(readFileSync(cloudFile, 'utf8'));
const writeCloud = (c: Cloud) => writeFileSync(cloudFile, JSON.stringify(c));

// The fake cloud's server is a server class, named, labelled and placed as a
// provider's is, so the stop can name it.
vi.mock('../../../src/lib/iac/create-timeout.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/lib/iac/create-timeout.js')>();
  return {
    ...actual,
    SERVER_RESOURCE_TYPES: Object.freeze({
      ...actual.SERVER_RESOURCE_TYPES,
      'fakecloud:index:Server': {
        noun: 'server',
        nameInput: 'name',
        labelsInput: 'tags',
        locationInput: 'region',
        userDataInput: 'userData',
        imageInput: 'size',
      },
    }),
  };
});

// The provider: watches resizes and reads a server's power and size from
// the cloud file, as VultrProvider.readResizeState reads an instance.
const reads = vi.hoisted(() => ({ count: 0 }));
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
      reads.count += 1;
      const cloud = JSON.parse(read(process.env.FAKECLOUD_FILE as string, 'utf8'));
      const server = cloud.servers[serverId];
      if (!server) throw new Error(`no server ${serverId}`);
      return {
        poweredOn: server.power !== 'off',
        plan: server.size,
        detail: `power ${server.power ?? 'on'}`,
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

/** A cluster's db and worker, both on `size`, as the k8s programs name them. */
const program = (size: string) => async () => {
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
  const worker = node('worker-1', 'worker');
  return { masterIp: db.ip, dbId: db.id, workerId: worker.id };
};

const RERUN = 'vibecarbon scale prod -type big';
const opts = { projectName: PROJECT, projectDir, provider: 'fakecloud' };
// The watch's minutes as seconds: off for 1.5 s is a stall, read every 0.2 s.
// The fallback terminate waits 90 s, past the stop's 60 s budget below, so a
// stop inside it proves the second interrupt followed Pulumi's own
// "cancelling" engine event, not the fallback.
const resizeStall = {
  rerunCommand: RERUN,
  thresholdMs: 1500,
  pollMs: 200,
  terminateAfterMs: 90_000,
};

/** Every file under `dir`, relative to it. */
const filesUnder = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((d) => d.isFile())
        .map((d) => join(d.parentPath, d.name).slice(dir.length + 1))
    : [];

/** The stack's state, as the backend holds it. */
async function stateOf(stackName: string) {
  const stack = await getOrCreateStack(stackName, program('big'), {
    ...opts,
    requireExisting: true,
  });
  return (await stack.exportStack()).deployment;
}

/** The next scale's preview, as convergeClusterInfra runs it: no refresh first. */
async function nextScalePreview(stackName: string) {
  const stack = await getOrCreateStack(stackName, program('big'), {
    ...opts,
    requireExisting: true,
  });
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

/** Deploy the cluster on `small`, then stop a scale to `big` on its stalled db. */
async function stallScale(stackName: string) {
  const first = await upStack(stackName, program('small'), opts);
  const dbId = String(first.outputs.dbId);
  const workerId = String(first.outputs.workerId);
  const cloud = readCloud();
  cloud.stallResizes = [dbId];
  writeCloud(cloud);

  const started = Date.now();
  const err = await upStack(stackName, program('big'), { ...opts, resizeStall }).then(
    () => null,
    (e: unknown) => e,
  );
  return { err, dbId, workerId, seconds: (Date.now() - started) / 1000 };
}

const SAFE = new Set(['same', 'update']);

describe.runIf(hasPulumi || process.env.CI)('a stalled resize stops cleanly (real engine)', () => {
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
  // Each test, not once: tests/setup/global-setup.ts resets process.env after
  // every test, and the iac layer hands its workspaces process.env.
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
    // progressLog's lines when no spinner is running.
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stops in seconds, leaves no lock, and the next scale finishes what the cloud finished', async () => {
    const { err, dbId, workerId, seconds } = await stallScale('prod');

    // (a) The stop: the watch's error, in seconds.
    expect(err).toBeInstanceOf(ResizeStallError);
    const stall = err as ResizeStallError;
    expect(stall.message).toMatch(
      new RegExp(
        `^FakeCloud has kept the database server stalltest-prod-db \\(instance ${dbId}, 10\\.0\\.0\\.${dbId}, ewr\\) powered off and still on small for 0 minutes`,
      ),
    );
    expect(stall.hint.endsWith(`\n  ${RERUN}`)).toBe(true);
    expect(seconds).toBeLessThan(60);
    expect(reads.count).toBeGreaterThan(0);

    // The cloud: the db still off on its old size, the worker resized.
    const cloud = readCloud();
    expect(cloud.servers[dbId]).toMatchObject({ size: 'small', power: 'off' });
    expect(cloud.servers[workerId].size).toBe('big');
    // No lock left behind for the next run to trip on.
    expect(filesUnder(join(backend, '.pulumi/locks'))).toEqual([]);
    // The stopped update is a pending operation and nothing else.
    const state = await stateOf('prod');
    const pending = state.pending_operations ?? [];
    expect(pending.map((op: { type: string }) => op.type)).toEqual(['updating']);
    expect(pending[0].resource.urn).toMatch(/::db$/);

    // (b) The cloud finishes the resize and starts the server.
    cloud.servers[dbId] = { ...cloud.servers[dbId], size: 'big', power: 'on' };
    cloud.stallResizes = [];
    const nextId = cloud.next;
    writeCloud(cloud);

    // The next scale's preview goes through on the stopped stack and plans
    // no create, replace or delete.
    const planned = await nextScalePreview('prod');
    expect(planned.filter((o) => !SAFE.has(o.op) && o.op !== 'read')).toEqual([]);

    // Its up: nothing to change, the same servers, no pending operation.
    const rerun = await upStack('prod', program('big'), { ...opts, resizeStall });
    const changes = (rerun.summary?.resourceChanges ?? {}) as Record<string, number>;
    expect(changes.create ?? 0).toBe(0);
    expect(changes.replace ?? 0).toBe(0);
    expect(changes.delete ?? 0).toBe(0);
    expect(changes.update ?? 0).toBe(0);
    expect(rerun.outputs.dbId).toBe(dbId);
    expect(readCloud().next).toBe(nextId);
    expect(readCloud().servers[dbId]).toMatchObject({ size: 'big', power: 'on' });
    expect((await stateOf('prod')).pending_operations ?? []).toEqual([]);
  }, 240_000);

  it('the next scale resizes in place what the cloud reverted, and nothing else', async () => {
    const { err, dbId, workerId } = await stallScale('prod2');
    expect(err).toBeInstanceOf(ResizeStallError);

    // (c) The cloud reverts: the server is back on, on its old size.
    const cloud = readCloud();
    cloud.servers[dbId] = { ...cloud.servers[dbId], size: 'small', power: 'on' };
    cloud.stallResizes = [];
    const nextId = cloud.next;
    writeCloud(cloud);

    const planned = await nextScalePreview('prod2');
    expect(planned.filter((o) => !SAFE.has(o.op) && o.op !== 'read')).toEqual([]);

    const rerun = await upStack('prod2', program('big'), { ...opts, resizeStall });
    const changes = (rerun.summary?.resourceChanges ?? {}) as Record<string, number>;
    expect(changes.create ?? 0).toBe(0);
    expect(changes.replace ?? 0).toBe(0);
    expect(changes.delete ?? 0).toBe(0);
    expect(changes.update).toBe(1);
    expect(rerun.outputs.dbId).toBe(dbId);
    expect(rerun.outputs.workerId).toBe(workerId);
    expect(readCloud().next).toBe(nextId);
    expect(readCloud().servers[dbId]).toMatchObject({ size: 'big', power: 'on' });
    expect((await stateOf('prod2')).pending_operations ?? []).toEqual([]);
  }, 240_000);
});
