/**
 * `removeStackState` — remove a stack's state record WITHOUT running
 * `pulumi destroy`.
 *
 * Evidence (e2e run 32309395314, vultr compose restore, 2026-08-19): the
 * compose tiers reap their cloud resources via direct provider APIs, so
 * their destroy never ran `pulumi destroy`/`removeStack` — and since the
 * state bucket is retained (717d49e7), the stack file survived a verified
 * teardown still describing the deleted resources. The next deploy of the
 * same environment (the e2e restore re-deploy) selected that stale stack,
 * and on providers whose refresh cannot prune a deleted resource
 * (terraform-provider-vultr v2.27.1 returns an ERROR, not not-found, when
 * reading a deleted firewall rule) `pulumi up` tried to delete the stale
 * rules against the live API and died on 404.
 *
 * removeStackState is the compose-side twin of the removal destroyStack
 * already performs for the k8s tiers: state must be reconciled by the thing
 * that deleted the resources, not left for the next deploy's refresh to
 * repair.
 *
 * Mocks `@pulumi/pulumi/automation/index.js`'s LocalWorkspace directly (the
 * destroy-stack-partial-detection pattern) so the real getOrCreateStack /
 * removeStackState code paths run against the automation API's shapes.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempDir } from '../../_shared/temp-dir.js';

const selectStackMock = vi.fn();
const createStackMock = vi.fn(() => {
  throw new Error('createStack must not be called: removal must never conjure a stack');
});

vi.mock('../../../src/lib/state-passphrase.js', async (orig) =>
  (await import('../../_shared/state-passphrase-stub.js')).fixedStatePassphrase(await orig()),
);

vi.mock('@pulumi/pulumi/automation/index.js', () => ({
  LocalWorkspace: {
    selectStack: (...args: unknown[]) => selectStackMock(...args),
    createStack: (...args: unknown[]) => createStackMock(...args),
    create: async () => ({ listStacks: async () => [] }),
  },
}));

// The store's answer to "which region holds this bucket?", swapped per test.
// A plain function, not vi.fn: the only thing under test is what
// removeStackState does with each answer.
let locateBucket: (bucket: string) => Promise<string | null> = async () => null;
// The region whose ListBuckets still shows the bucket, or null: read after the search.
let bucketListedIn: (bucket: string) => Promise<string | null> = async () => null;
const locatedBuckets: string[] = [];
vi.mock('../../../src/lib/providers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/providers/index.js')>()),
  getObjectStorageProvider: async () => ({
    locateBucket: (bucket: string) => {
      locatedBuckets.push(bucket);
      return locateBucket(bucket);
    },
    bucketListedIn: (bucket: string) => bucketListedIn(bucket),
  }),
}));

// The exact `pulumi stack select` failure from the excitingai destroy
// (2026-10-16): the deploy failed before the state bucket existed.
const NO_SUCH_BUCKET =
  'code: -2\n stdout: \n stderr: Command failed with exit code 1: pulumi stack select --stack prod --non-interactive\n' +
  'error: error listing stacks: could not list bucket: blob (code=NotFound): operation error S3: ListObjectsV2, ' +
  'https response error StatusCode: 404, RequestID: N/A, HostID: N/A, NoSuchBucket: The specified bucket does not exist.\n';

const S3 = {
  bucket: 'excitingai-88d16c-storage-2074c7',
  stateBucket: 'excitingai-88d16c-storage-2074c7-pulumi-state',
  region: 'fsn1',
  endpoint: 'https://fsn1.your-objectstorage.com',
  accessKey: 'ABCDEFGHIJ0123456789',
  secretKey: 'x'.repeat(40),
};
const OPTS = { projectName: 'excitingai', provider: 'hetzner', s3Config: S3 };

function makeStack() {
  return {
    workspace: { removeStack: vi.fn().mockResolvedValue(undefined) },
  };
}

describe('removeStackState — state-only stack removal after out-of-band teardown', () => {
  beforeEach(() => {
    selectStackMock.mockReset();
    createStackMock.mockClear();
  });

  // Linode compose-ha, run 42261394446: the primary's `up` failed, the CLI
  // exited with the standby's `up` still running, and the lock it left made
  // destroy report the stack as a leak.
  it('clears the lock a killed deploy left, then removes the stack', async () => {
    let locked = true;
    const holder = `u@${hostname()} (pid ${spawnSync('true').pid})`;
    const stack = {
      cancel: vi.fn(async () => {
        locked = false;
      }),
      workspace: {
        removeStack: vi.fn(async () => {
          if (locked) {
            throw new Error(
              'the stack is currently locked by 1 lock(s).\n' +
                `  s3://b/l.json: created by ${holder} at ${new Date().toISOString()}`,
            );
          }
        }),
      },
    };
    selectStackMock.mockResolvedValue(stack);
    const { removeStackState } = await import('../../../src/lib/iac/index.js');
    await expect(removeStackState('civ1', { projectName: 'testproj' })).resolves.toEqual({
      removed: true,
    });
    expect(stack.cancel).toHaveBeenCalledTimes(1);
  });

  it('removes an existing stack with force (its state still lists the reaped resources) and reports removed', async () => {
    const stack = makeStack();
    selectStackMock.mockResolvedValue(stack);

    const { removeStackState } = await import('../../../src/lib/iac/index.js');
    const out = await removeStackState('civ1', { projectName: 'testproj' });

    expect(out.removed).toBe(true);
    // force: the state record deliberately still lists resources — the whole
    // point is that the caller already deleted them out-of-band and verified
    // it (clean leak ledger). A non-forced remove refuses non-empty stacks.
    expect(stack.workspace.removeStack).toHaveBeenCalledWith('civ1', { force: true });
  });

  // Forced, the stack may still list resources, so its previous copy (.bak)
  // is the last record of what may have leaked: it goes only when the
  // caller says the stack holds nothing.
  it.each([
    [true, false],
    [false, true],
    [undefined, true],
  ])('removeBackup: %s leaves the .bak in place: %s', async (removeBackup, kept) => {
    const root = createTempDir('vc-remove-stack-bak-');
    const dir = join(root, '.pulumi/stacks/testproj');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'civ1.json.bak'), '{}');
    vi.stubEnv('PULUMI_BACKEND_URL', `file://${root}`);
    try {
      selectStackMock.mockResolvedValue(makeStack());
      const { removeStackState } = await import('../../../src/lib/iac/index.js');
      const options = removeBackup === undefined ? {} : { removeBackup };
      await expect(
        removeStackState('civ1', { projectName: 'testproj', ...options }),
      ).resolves.toEqual({ removed: true });
      expect(existsSync(join(dir, 'civ1.json.bak'))).toBe(kept);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('is a no-op (removed: false) when the stack is durably absent', async () => {
    const err = Object.assign(new Error('no stack named "civ1" found'), {});
    selectStackMock.mockRejectedValue(err);

    const { removeStackState } = await import('../../../src/lib/iac/index.js');
    const out = await removeStackState('civ1', { projectName: 'testproj' });

    expect(out.removed).toBe(false);
  });

  it('never creates a stack while removing one', async () => {
    selectStackMock.mockRejectedValue(new Error('no stack named "civ1" found'));

    const { removeStackState } = await import('../../../src/lib/iac/index.js');
    await removeStackState('civ1', { projectName: 'testproj' });

    expect(createStackMock).not.toHaveBeenCalled();
  });

  it('propagates errors that are NOT stack-absence (backend/credential failures must stay loud)', async () => {
    selectStackMock.mockRejectedValue(new Error('403 Forbidden reading s3://state-bucket'));

    const { removeStackState } = await import('../../../src/lib/iac/index.js');
    await expect(removeStackState('civ1', { projectName: 'testproj' })).rejects.toThrow(
      /403 Forbidden/,
    );
  });

  describe('state bucket missing (NoSuchBucket)', () => {
    beforeEach(() => {
      locatedBuckets.length = 0;
      bucketListedIn = async () => null;
    });

    it('counts the stack as absent when the state bucket exists in no region', async () => {
      selectStackMock.mockRejectedValue(new Error(NO_SUCH_BUCKET));
      locateBucket = async () => null;

      const { removeStackState } = await import('../../../src/lib/iac/index.js');
      const out = await removeStackState('prod', OPTS);

      expect(out).toEqual({ removed: false, stateBucketMissing: true });
      expect(locatedBuckets).toEqual([S3.stateBucket]);
      expect(createStackMock).not.toHaveBeenCalled();
    });

    it('stays a failure when the bucket does exist in another region (wrong endpoint, real state)', async () => {
      selectStackMock.mockRejectedValue(new Error(NO_SUCH_BUCKET));
      locateBucket = async () => 'nbg1';

      const { removeStackState } = await import('../../../src/lib/iac/index.js');
      await expect(removeStackState('prod', OPTS)).rejects.toThrow(/NoSuchBucket/);
    });

    it('stays a failure when no region holds the bucket but a listing still shows it (2026-11-16)', async () => {
      // A new Hetzner bucket can answer NoSuchBucket and 404 to every
      // HeadBucket for up to 15 minutes while it exists.
      selectStackMock.mockRejectedValue(new Error(NO_SUCH_BUCKET));
      locateBucket = async () => null;
      bucketListedIn = async () => 'nbg1';

      const { removeStackState } = await import('../../../src/lib/iac/index.js');
      await expect(removeStackState('prod', OPTS)).rejects.toThrow(/NoSuchBucket/);
    });

    it('stays a failure when the listing cannot be read', async () => {
      selectStackMock.mockRejectedValue(new Error(NO_SUCH_BUCKET));
      locateBucket = async () => null;
      bucketListedIn = () => Promise.reject(new Error('nbg1 answered "no answer"'));

      const { removeStackState } = await import('../../../src/lib/iac/index.js');
      await expect(removeStackState('prod', OPTS)).rejects.toThrow(/NoSuchBucket/);
    });

    it('stays a failure when absence cannot be confirmed', async () => {
      selectStackMock.mockRejectedValue(new Error(NO_SUCH_BUCKET));
      locateBucket = () =>
        Promise.reject(Object.assign(new Error('no answer'), { name: 'TimeoutError' }));

      const { removeStackState } = await import('../../../src/lib/iac/index.js');
      await expect(removeStackState('prod', OPTS)).rejects.toThrow(/NoSuchBucket/);
    });

    it('never probes for an unrelated failure', async () => {
      selectStackMock.mockRejectedValue(new Error('403 Forbidden reading s3://state-bucket'));

      const { removeStackState } = await import('../../../src/lib/iac/index.js');
      await expect(removeStackState('prod', OPTS)).rejects.toThrow(/403 Forbidden/);
      expect(locatedBuckets).toEqual([]);
    });
  });
});
