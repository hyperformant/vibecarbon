/**
 * The first read of a stack on the real Pulumi engine: a file:// backend in a
 * tmp dir and the fake cloud's resource plugin (fakecloud/).
 *
 * getOrCreateStack reads each stack once per process with a full export, and
 * a passphrase Pulumi refuses stops the open with the typed error. Pinned
 * here against the CLI itself:
 *   (a) a stack written with the project's passphrase opens, its secrets
 *       read, with nothing said;
 *   (b) a stack under some other passphrase is the typed error, and its
 *       checkpoint is byte-for-byte what it was;
 *   (c) a stack whose only secret sits in a resource input answers `stack
 *       output` under the wrong passphrase (E7), so only the export finds
 *       it; an up stops at the open and changes nothing.
 *
 * Skipped locally where no pulumi CLI is installed. Under CI the integration
 * job installs it, and a missing CLI fails this test instead of skipping it.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';
import * as pulumi from '@pulumi/pulumi';
import { LocalWorkspace } from '@pulumi/pulumi/automation/index.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetStateProbesForTests,
  getStackOutputs,
  upStack,
} from '../../../src/lib/iac/index.js';
import { StateUndecryptableError } from '../../../src/lib/iac/state-error.js';
import { makeWorkspaceDir } from '../../../src/lib/iac/workspace-dir.js';
import {
  __resetStatePassphraseForTests,
  statePassphraseFingerprint,
} from '../../../src/lib/state-passphrase.js';
import { pulumiOnPath } from '../../_shared/pulumi-cli.js';
import { replaceFile } from '../../_shared/replace-file.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';

const hasPulumi = pulumiOnPath();

const PROJECT = 'probetest';
const PASSPHRASE = 'bWlncmF0aW9ubWlncmF0aW9ubWlncmF0aW9ubWlncmF0';
const OTHER = 'b3RoZXJvdGhlcm90aGVyb3RoZXJvdGhlcm90aGVyb3Ro';
const SENTINEL = 'integration-sentinel';
const USER_DATA = '#cloud-config user-data-sentinel';

const root = createTempDir('vc-passphrase-probe-');
const backend = join(root, 'state');
const cloudFile = join(root, 'cloud.json');
const projectDir = join(root, 'project');
const checkpoint = (stack: string) => join(backend, '.pulumi/stacks', PROJECT, `${stack}.json`);
const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fakecloud');
const opts = { projectName: PROJECT, projectDir };

class FakeServer extends pulumi.CustomResource {
  constructor(name: string, args: { size: string; userData: pulumi.Input<string> }) {
    super('fakecloud:index:Server', name, { ...args, ip: undefined }, {});
  }
}

/**
 * A compose stack's shape where it matters: a server whose user data is a
 * secret (as Linode's rootPass and Vultr's password are in their providers'
 * state), and optionally a secret stack output.
 */
const program =
  ({ secretOutput }: { secretOutput: boolean }) =>
  async () => {
    const server = new FakeServer('server', {
      size: 'small',
      userData: pulumi.secret(USER_DATA),
    });
    return {
      serverId: server.id,
      ...(secretOutput ? { token: pulumi.secret(SENTINEL) } : {}),
    };
  };

/**
 * A raw workspace under `passphrase`, in a directory the test setup removes
 * after this file.
 */
const rawWorkspace = (passphrase: string) => ({
  workDir: makeWorkspaceDir(),
  projectSettings: {
    name: PROJECT,
    runtime: 'nodejs' as const,
    backend: { url: `file://${backend}` },
  },
  envVars: {
    PULUMI_CONFIG_PASSPHRASE: passphrase,
    PULUMI_CONFIG_PASSPHRASE_FILE: undefined as unknown as string,
    PULUMI_SKIP_UPDATE_CHECK: 'true',
    FAKECLOUD_FILE: cloudFile,
    PATH: `${PLUGIN_DIR}:${process.env.PATH}`,
  },
});

/** Deploy `stackName` with `passphrase`. */
async function writeStack(stackName: string, passphrase: string, secretOutput: boolean) {
  const stack = await LocalWorkspace.createOrSelectStack(
    { stackName, projectName: PROJECT, program: program({ secretOutput }) },
    rawWorkspace(passphrase),
  );
  await stack.up();
}

/** A full export of `stackName` with `passphrase`, as the probe reads it. */
async function exportWith(stackName: string, passphrase: string) {
  const stack = await LocalWorkspace.selectStack(
    { stackName, projectName: PROJECT, program: async () => ({}) },
    rawWorkspace(passphrase),
  );
  return stack.exportStack();
}

const servers = () => Object.keys(JSON.parse(readFileSync(cloudFile, 'utf8')).servers);

describe.runIf(hasPulumi || process.env.CI)('the first read of a stack (real engine)', () => {
  let infos: string[];

  beforeAll(() => {
    mkdirSync(backend);
    mkdirSync(projectDir);
    // A project that already records its passphrase's fingerprint: a first
    // open has nothing to say.
    writeFileSync(
      join(projectDir, '.carbon8.json'),
      `${JSON.stringify({ stateEncryption: { fingerprint: statePassphraseFingerprint(PASSPHRASE) } })}\n`,
    );
    replaceFile(cloudFile, JSON.stringify({ next: 1, servers: {} }));
  });
  afterAll(() => {
    cleanupTempDir(root);
  });
  // Each test, not once: tests/setup/global-setup.ts resets process.env after
  // every test. The iac layer hands its workspaces process.env, so the
  // backend, the plugin on PATH and its cloud file reach every Pulumi call.
  beforeEach(() => {
    expect(hasPulumi, 'CI must install the pulumi CLI (test.yml integration job)').toBe(true);
    process.env.PULUMI_BACKEND_URL = `file://${backend}`;
    process.env.FAKECLOUD_FILE = cloudFile;
    process.env.PATH = `${PLUGIN_DIR}:${process.env.PATH}`;
    process.env.CARBON8_STATE_PASSPHRASE = PASSPHRASE;
    delete process.env.PULUMI_CONFIG_PASSPHRASE;
    delete process.env.PULUMI_CONFIG_PASSPHRASE_FILE;
    // A new process, as far as both memos go.
    __resetStatePassphraseForTests();
    __resetStateProbesForTests();
    infos = [];
    vi.spyOn(p.log, 'info').mockImplementation((m: string) => {
      infos.push(m);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("(a) a stack written with the project's passphrase: its secrets read, nothing said", async () => {
    await writeStack('ours', PASSPHRASE, true);

    const outputs = await getStackOutputs('ours', async () => ({}), opts);

    expect(outputs.token).toBe(SENTINEL);
    expect(outputs.serverId).toEqual(expect.any(String));
    expect(infos).toEqual([]);
    // Encrypted at rest: the checkpoint on disk holds neither secret.
    const onDisk = readFileSync(checkpoint('ours'), 'utf8');
    expect(onDisk).not.toContain(SENTINEL);
    expect(onDisk).not.toContain('user-data-sentinel');
  });

  it('(b) a stack under some other passphrase: the typed error, its checkpoint unchanged byte for byte', async () => {
    await writeStack('foreign', OTHER, true);
    const before = readFileSync(checkpoint('foreign'));

    const read = await getStackOutputs('foreign', async () => ({}), opts).catch((e: unknown) => e);
    expect(read).toBeInstanceOf(StateUndecryptableError);
    expect((read as Error).message).toContain("can't decrypt the Pulumi state for foreign");
    // The up path stops at the same open, before its refresh or up.
    const up = await upStack('foreign', program({ secretOutput: true }), opts).catch(
      (e: unknown) => e,
    );
    expect(up).toBeInstanceOf(StateUndecryptableError);

    // Nothing was written.
    expect(readFileSync(checkpoint('foreign')).equals(before)).toBe(true);
    await expect(exportWith('foreign', OTHER)).resolves.toBeDefined();
    expect(infos).toEqual([]);
  });

  it('(c) a secret only in a resource input: `stack output` reads under the wrong passphrase, so the export is the probe; an up stops at the open', async () => {
    await writeStack('foreign-c', OTHER, false);
    // E7: the project's passphrase answers `stack output` on this stack, and
    // only the full export refuses it.
    const raw = await LocalWorkspace.selectStack(
      { stackName: 'foreign-c', projectName: PROJECT, program: async () => ({}) },
      rawWorkspace(PASSPHRASE),
    );
    await expect(raw.outputs()).resolves.toHaveProperty('serverId');
    await expect(raw.exportStack()).rejects.toThrow(/incorrect passphrase/);
    const before = readFileSync(checkpoint('foreign-c'));
    const serversBefore = servers().length;

    const up = await upStack('foreign-c', program({ secretOutput: false }), opts).catch(
      (e: unknown) => e,
    );

    expect(up).toBeInstanceOf(StateUndecryptableError);
    expect(servers().length).toBe(serversBefore);
    expect(readFileSync(checkpoint('foreign-c')).equals(before)).toBe(true);
  });
});
