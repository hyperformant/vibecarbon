/**
 * A deploy records where the project's state copy lives and sends the first
 * copy, once its own bucket step has returned (orchestrator.js, right after
 * the second skeleton save).
 *
 * Drives the real executeDeployment in a real project directory, through the
 * real storage step, over real HetznerS3Provider instances and the fake
 * regional object store (helpers/fake-regional-s3.ts), up to the step after:
 * the app's storage key, which stops it.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempDir } from '../../_shared/temp-dir.js';

const s3 = await vi.hoisted(async () =>
  (await import('../helpers/fake-regional-s3.js')).createRegionalS3World(),
);
vi.mock('@aws-sdk/client-s3', () => s3.module);

const clackMock = await vi.hoisted(async () => {
  const { clackFake } = await import('../../_shared/clack-fake.js');
  return clackFake({
    fns: ['select', 'cancel', 'text', 'password', 'note', 'intro', 'outro'],
    log: ['step', 'info', 'warn', 'error', 'success', 'message'],
    spinner: true,
    with: { isCancel: vi.fn(() => false), confirm: vi.fn(async () => true) },
  });
});
vi.mock('@clack/prompts', () => clackMock);

// The real config.js on the scratch project's two files; only the entry in
// the operator's home is left out.
vi.mock('../../../src/lib/config.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  registerProject: () => {},
}));
vi.mock('../../../src/lib/telemetry/update-check.js', () => ({ printUpdateNotice: vi.fn() }));
vi.mock('../../../src/lib/deploy/delta.js', async (orig) =>
  (await import('../helpers/deploy-to-plan.js')).noDeployDelta(await orig()),
);
vi.mock('../../../src/lib/deploy/preflight.js', async () =>
  (await import('../helpers/deploy-to-plan.js')).preflightPasses(),
);
vi.mock('../../../src/lib/ci-setup.js', async (orig) =>
  (await import('../helpers/deploy-to-plan.js')).localBuildNoCi(await orig()),
);
vi.mock('../../../src/lib/cli/progress.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  spinner: () => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() }),
}));
vi.mock('../../../src/lib/operator-ip.js', () => ({
  ensureOperatorIpAccess: vi.fn(async () => ({ added: false })),
}));
// The storage step always runs, and keeps its result for the lines after it.
vi.mock('../../../src/lib/deploy/state.js', () => ({
  StateTracker: class {
    results = new Map<string, unknown>();
    clear() {}
    async shouldSkipWithVerify() {
      return false;
    }
    startStep() {}
    completeStep(step: string, result: unknown) {
      this.results.set(step, result);
    }
    getStepResult(step: string) {
      return this.results.get(step) ?? null;
    }
  },
}));
// The step after the state copy: reaching it is "the deploy went on".
const appKey = vi.hoisted(() => ({
  resolve: vi.fn(async () => {
    throw new Error('STOP_AFTER_STORAGE');
  }),
}));
vi.mock('../../../src/lib/deploy/app-storage-credential.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  resolveAppStorageCredential: appKey.resolve,
}));

const { executeDeployment } = await import('../../../src/lib/deploy/orchestrator.js');
const { loadProjectConfig, readStateFileBytes } = await import('../../../src/lib/config.js');
const { HetznerS3Provider } = await import('../../../src/lib/providers/hetzner-s3.js');

const ENDPOINT = HetznerS3Provider.ENDPOINTS as Record<string, string>;
const STATE = 'myapp-abc123-storage-pulumi-state';
const KEY = 'vibecarbon/myapp/state.json';
const KEYS = { accessKey: 'ABCDEFGHIJ0123456789', secretKey: 'x'.repeat(40) };
const POINTER = { provider: 'hetzner', bucket: STATE, region: 'fsn1' };
const NOW_SAVED =
  `this project's environments are now saved to the bucket ${STATE}. Commit .vibecarbon.json ` +
  '(it records where, under stateStore) so another machine can find them.';

let dir = '';
const configFile = () => JSON.parse(readFileSync(join(dir, '.vibecarbon.json'), 'utf-8'));
const seedProject = (extra: object = {}) =>
  writeFileSync(
    join(dir, '.vibecarbon.json'),
    `${JSON.stringify({ projectName: 'myapp', bucketSalt: 'abc123', ...extra }, null, 2)}\n`,
  );
const lines = (level: 'info' | 'warn') =>
  clackMock.log[level].mock.calls.map((call) => String(call[0]));
const copyIn = (bucket: string) => s3.buckets.get(bucket)?.objects.get(KEY);

/** A compose deploy of `prod` in fsn1, up to the app's storage key. */
async function deploy() {
  const projectConfig = loadProjectConfig();
  await expect(
    executeDeployment({ yes: true }, {
      projectConfig,
      envConfig: projectConfig.environments?.prod ?? {},
      environment: 'prod',
      resuming: false,
      config: {
        environment: 'prod',
        provider: 'hetzner',
        ha: false,
        observability: false,
        deployMode: 'compose',
      },
      apiToken: 'a'.repeat(64),
      region: 'fsn1',
      secondaryRegion: null,
      serverType: 'cpx22',
      minWorkers: 1,
      maxWorkers: 3,
      domain: null,
      dnsProvider: 'manual',
      dnsZoneId: null,
      dnsToken: null,
      s3Config: {
        ...KEYS,
        bucket: 'myapp-abc123-prod-storage',
        walgPrefix: 'backups/myapp/prod/walg',
        region: 'fsn1',
        endpoint: ENDPOINT.fsn1,
      },
      backupConfig: {},
      services: {},
      branchName: 'main',
    } as never),
  ).rejects.toThrow('exit 1');
  expect(lines('info').length + lines('warn').length).toBeGreaterThan(0);
  // It stopped where this file stops it, and nowhere earlier.
  expect(clackMock.log.error.mock.calls.map((call) => String(call[0]))).toEqual([
    'App storage key: STOP_AFTER_STORAGE',
  ]);
}

describe('the deploy records the state copy and sends the first one', () => {
  let quiet: number;
  beforeAll(() => {
    quiet = HetznerS3Provider.bucketQuietMs;
    HetznerS3Provider.bucketQuietMs = 0;
  });
  afterAll(() => {
    HetznerS3Provider.bucketQuietMs = quiet;
  });
  beforeEach(() => {
    dir = createTempDir('vc-state-copy-deploy-');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    s3.reset();
    appKey.resolve.mockClear();
    for (const fn of Object.values(clackMock.log)) fn.mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a first deploy writes stateStore, sends the state file, and says so once', async () => {
    seedProject();
    await deploy();

    expect(configFile().stateStore).toEqual(POINTER);
    expect(copyIn(STATE)).toBe(readStateFileBytes(dir)?.toString('utf8'));
    expect(JSON.parse(copyIn(STATE) as string).environments.prod.status).toBe('deploying');
    expect(lines('info').filter((l) => l.includes('are now saved to the bucket'))).toEqual([
      NOW_SAVED,
    ]);
    // Only after the deploy's own bucket step: the copy is never the first
    // call on a bucket this run created.
    const calls = s3.calls.filter((c) => c.bucket === STATE).map((c) => c.command);
    expect(calls.indexOf('GetObject')).toBeGreaterThan(calls.indexOf('CreateBucket'));
    expect(calls.slice(-2)).toEqual(['GetObject', 'PutObject']);
  });

  it('a redeploy keeps its pointer, says nothing about it, and sends its changes', async () => {
    seedProject({ stateStore: POINTER });
    s3.seed(STATE, 'fsn1');
    const before = readFileSync(join(dir, '.vibecarbon.json'), 'utf-8');
    await deploy();

    expect(readFileSync(join(dir, '.vibecarbon.json'), 'utf-8')).toBe(before);
    expect(lines('info').filter((l) => l.includes('are now saved to the bucket'))).toEqual([]);
    expect(copyIn(STATE)).toBe(readStateFileBytes(dir)?.toString('utf8'));
  });

  it("a deploy whose state bucket is another one leaves the pointer, and the copy stays in the pointer's bucket", async () => {
    const elsewhere = { provider: 'hetzner', bucket: 'myapp-first-state', region: 'nbg1' };
    seedProject({ stateStore: elsewhere });
    s3.seed(elsewhere.bucket, 'nbg1');
    await deploy();

    expect(configFile().stateStore).toEqual(elsewhere);
    expect(copyIn(elsewhere.bucket)).toBe(readStateFileBytes(dir)?.toString('utf8'));
    expect(copyIn(STATE)).toBeUndefined();
    expect(lines('info').filter((l) => l.includes('are now saved to the bucket'))).toEqual([]);
  });

  it('a copy that cannot be written: the deploy goes on and says the next command sends it', async () => {
    seedProject();
    const send = s3.module.S3Client.prototype.send;
    vi.spyOn(s3.module.S3Client.prototype, 'send').mockImplementation(async function (
      this: InstanceType<typeof s3.module.S3Client>,
      command: { commandName: string; input: Record<string, unknown> },
    ) {
      if (command.commandName === 'PutObjectCommand' && command.input.Key === KEY) {
        throw Object.assign(new Error('Access Denied'), {
          name: 'AccessDenied',
          $metadata: { httpStatusCode: 403 },
        });
      }
      return send.call(this, command);
    });
    await deploy();

    expect(appKey.resolve).toHaveBeenCalledTimes(1);
    expect(copyIn(STATE)).toBeUndefined();
    expect(configFile().stateStore).toEqual(POINTER);
    expect(lines('warn').filter((l) => l.includes("could not save this run's changes"))).toEqual([
      `could not save this run's changes to the state bucket ${STATE} (these keys aren't ` +
        'allowed to do this, so check that they have full Object Storage access (AccessDenied)). ' +
        'They are safe in .vibecarbon/state.json on this machine, and the next vibecarbon ' +
        'command sends them.',
    ]);
  });
});
