/**
 * The CLI reads the project's state copy before a command runs and sends it
 * after (src/cli.js, src/lib/state-copy.js). These spawn the real CLI in a
 * real `vibecarbon create` tree.
 *
 * The cases with a bucket run against a local object store
 * (tests/_shared/fake-s3-server.ts) that the CLI child reaches through the
 * shipped Hetzner storage class and the AWS SDK: the preload only moves that
 * class's fsn1 endpoint.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readStateFileBytes, updateProjectConfig } from '../../../../src/lib/config.js';
import { sshKeyPathFor } from '../../../../src/lib/ssh.js';
import { startFakeS3 } from '../../../_shared/fake-s3-server.js';
import { REPO_ROOT } from '../../../_shared/source-files.js';
import {
  destroyRealProject,
  type RunResult,
  realProject,
  runCli,
  spawnCli,
} from '../../_harness/index.js';

const BUCKET = 'test-app-ab12cd-storage-pulumi-state';
const POINTER = { provider: 'hetzner', bucket: BUCKET, region: 'fsn1' };
const OBJECT = `${BUCKET}/vibecarbon/test-app/state.json`;
const PRELOAD = join(REPO_ROOT, 'tests', 'integration', '_harness', 's3-endpoint-preload.mjs');
const NO_KEYS = { HETZNER_ACCESS_KEY: '', HETZNER_SECRET_KEY: '' };
const KEYS = { HETZNER_ACCESS_KEY: 'ABCDEFGHIJ0123456789', HETZNER_SECRET_KEY: 'x'.repeat(40) };

/** Every line the state copy can print names the state bucket. */
const SAYS_NOTHING = /state bucket|keeps its environments in the bucket/;

/** What another machine's deploy left in the bucket: an environment with a server. */
const DEPLOYED = Buffer.from(
  `${JSON.stringify(
    {
      rev: 7,
      environments: {
        prod: {
          envName: 'prod',
          status: 'deployed',
          provider: 'hetzner',
          deployMode: 'compose',
          region: 'fsn1',
          servers: [{ name: 'master', id: '501', ip: '203.0.113.5', region: 'fsn1' }],
        },
      },
    },
    null,
    2,
  )}\n`,
);

let project: string;
beforeEach(() => {
  project = realProject();
});
afterEach(() => {
  destroyRealProject(project);
});

/** Record where the state copy lives, as a deploy does and as a clone has it from git. */
function addPointer() {
  const file = join(project, '.vibecarbon.json');
  const config = JSON.parse(readFileSync(file, 'utf-8'));
  writeFileSync(file, `${JSON.stringify({ ...config, stateStore: POINTER }, null, 2)}\n`);
}

describe('a project that never deployed (no stateStore)', () => {
  it('status runs as before and says nothing about a state bucket', () => {
    const r = runCli('status', [], { cwd: project, env: KEYS, timeoutMs: 30_000 });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stdout + r.stderr).not.toMatch(SAYS_NOTHING);
  });
});

describe('a project with a stateStore and no storage keys', () => {
  beforeEach(addPointer);

  it('no state file here: status stops and names the two keys to add', () => {
    const r = runCli('status', [], { cwd: project, env: NO_KEYS, timeoutMs: 30_000 });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain(
      `this project keeps its environments in the bucket ${BUCKET}, and reading it needs ` +
        'HETZNER_ACCESS_KEY and HETZNER_SECRET_KEY. Add them to .env.local, then run this again.',
    );
  });

  it('a state file here: status runs on it and says the bucket was not checked', () => {
    addPointerAfterState();
    const r = runCli('status', [], { cwd: project, env: NO_KEYS, timeoutMs: 30_000 });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stderr).toContain(
      'HETZNER_ACCESS_KEY and HETZNER_SECRET_KEY are not set, so vibecarbon could not check ' +
        `the state bucket ${BUCKET}. This run uses the copy on this machine.`,
    );
  });

  /** A state file with no server in it, written the way every command writes it. */
  function addPointerAfterState() {
    const file = join(project, '.vibecarbon.json');
    const withPointer = readFileSync(file, 'utf-8');
    const config = JSON.parse(withPointer);
    delete config.stateStore;
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    updateProjectConfig((c: Record<string, unknown>) => {
      c.operatorCidrs = [{ cidr: '198.51.100.1/32' }];
    }, project);
    addPointer();
  }

  it('status -h prints help and nothing else', () => {
    const r = runCli('status', ['-h'], { cwd: project, env: NO_KEYS });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/USAGE/i);
    expect(r.stdout + r.stderr).not.toMatch(SAYS_NOTHING);
  });

  it('the local dev loop never reads the bucket: up -h and telemetry', () => {
    for (const [verb, flags] of [
      ['up', ['-h']],
      ['telemetry', ['status']],
    ] as const) {
      const r = runCli(verb, [...flags], { cwd: project, env: NO_KEYS });
      expect(r.exitCode, `${verb}: ${r.stderr}`).toBe(0);
      expect(r.stdout + r.stderr, verb).not.toMatch(SAYS_NOTHING);
    }
  });
});

/**
 * A clone of a deployed project: `.vibecarbon.json` from git (the pointer in
 * it), the storage keys, and no `.vibecarbon/` folder. A deploy there must
 * never run as a first deploy: that makes a new deploy key, and on
 * DigitalOcean the up then replaces the server (docs/security.md).
 * tests/unit/deploy/deploy-key-on-a-clone.test.ts takes the same clone
 * through the deploy's own key check.
 */
describe('a clone of a deployed project: deploy prod -y', () => {
  let s3: Awaited<ReturnType<typeof startFakeS3>>;
  beforeAll(async () => {
    s3 = await startFakeS3();
  });
  afterAll(() => s3.close());
  beforeEach(() => {
    s3.objects.clear();
    s3.requests.length = 0;
    addPointer();
    expect(existsSync(join(project, '.vibecarbon'))).toBe(false);
  });

  /** The CLI, not blocking this process: the object store runs in it. */
  const deploy = (endpoint: string) => cli('deploy', ['prod', '-y'], endpoint);
  function cli(verb: string, args: string[], endpoint: string): Promise<RunResult> {
    const child = spawnCli(verb, args, {
      cwd: project,
      env: {
        ...KEYS,
        // No compute token: a deploy that got past the sync stops at its own
        // first check, before any provider call.
        HETZNER_API_TOKEN: '',
        NODE_OPTIONS: `--import ${PRELOAD}`,
        VC_TEST_S3_ENDPOINT: endpoint,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    return new Promise((resolve) =>
      child.on('close', (exitCode) => resolve({ exitCode, stdout, stderr })),
    );
  }

  const noKeyMade = () => {
    const key = sshKeyPathFor('prod', project);
    expect(existsSync(key)).toBe(false);
    expect(existsSync(`${key}.pub`)).toBe(false);
  };

  it('the bucket holds the record: it is on this machine before the deploy looks, and no key is made', async () => {
    s3.objects.set(OBJECT, DEPLOYED);
    const r = await deploy(s3.endpoint);
    expect(s3.requests[0]).toBe(`GET ${OBJECT}`);
    expect(readStateFileBytes(project)?.equals(DEPLOYED), r.stderr).toBe(true);
    expect(r.stderr).toContain(
      `took this project's newer state from the bucket ${BUCKET}, revision 7.`,
    );
    expect(r.exitCode).toBe(1);
    noKeyMade();
  }, 60_000);

  it('a command that changes state sends it when it ends: access add', async () => {
    // Another machine's copy with no environment left: nothing to push to a firewall.
    s3.objects.set(
      OBJECT,
      Buffer.from(`${JSON.stringify({ rev: 3, operatorCidrs: [] }, null, 2)}\n`),
    );
    const r = await cli('access', ['add', '198.51.100.7/32'], s3.endpoint);
    expect(r.exitCode, r.stderr).toBe(0);
    // The start's read, then the end's read and write.
    expect(s3.requests).toEqual([`GET ${OBJECT}`, `GET ${OBJECT}`, `PUT ${OBJECT}`]);
    const sent = s3.objects.get(OBJECT) as Buffer;
    expect(sent.equals(readStateFileBytes(project) as Buffer)).toBe(true);
    const doc = JSON.parse(String(sent));
    expect(doc.operatorCidrs.map((entry: { cidr: string }) => entry.cidr)).toEqual([
      '198.51.100.7/32',
    ]);
    expect(doc.rev).toBeGreaterThan(3);
  }, 60_000);

  it('the bucket cannot be reached: the deploy stops, and never runs as a first deploy', async () => {
    const r = await deploy('http://127.0.0.1:9');
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain(`could not reach the state bucket ${BUCKET} (`);
    expect(r.stderr).toContain(
      "and this machine has no copy of this project's environments yet. Nothing was changed. " +
        'Check your connection, then run this again.',
    );
    expect(existsSync(join(project, '.vibecarbon'))).toBe(false);
  }, 60_000);

  it('the bucket holds no copy: the deploy stops, and never runs as a first deploy', async () => {
    const r = await deploy(s3.endpoint);
    expect(s3.requests).toEqual([`GET ${OBJECT}`]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain(
      `the state bucket ${BUCKET} holds no copy of this project's environments, and this ` +
        'machine has none either, so vibecarbon cannot tell whether servers already exist. ' +
        'Nothing was changed.',
    );
    expect(existsSync(join(project, '.vibecarbon'))).toBe(false);
  }, 60_000);
});
