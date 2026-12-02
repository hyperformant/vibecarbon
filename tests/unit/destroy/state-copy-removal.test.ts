/**
 * `destroy -purge` of a project's last environment leaves nothing behind, so
 * the copy of the state file in the state bucket goes too, and `stateStore`
 * with it (lib/state-copy.js). Left in place, the pointer would send the
 * command's own end sync, and every later command, back to a copy that says
 * nothing exists.
 *
 * - A derived bucket this purge deletes takes the copy with it.
 * - A pinned bucket is kept (it may serve other projects), so the one object
 *   is deleted. Every e2e scenario's final destroy is this case.
 * - Any other destroy keeps both: a plain destroy, a -purge while another
 *   environment is live, and a -purge that keeps the environment's entry.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createLeakLedger } from '../../../src/lib/destroy/leak-ledger.js';
import { projectConfigStore } from '../helpers/project-config-store.js';

const DERIVED = 'myapp-cd9ecc-storage-pulumi-state-aaaaaa';
const PINNED = 'vc-e2e-state-shared';
const KEY = 'vibecarbon/myapp/state.json';

const store = projectConfigStore();
const promptCreds = vi.fn(async () => ({ accessKey: 'ak', secretKey: 'sk' }) as object | null);
const built = vi.hoisted(() => [] as unknown[][]);
const s3 = {
  endpoint: 'https://fsn1.your-objectstorage.com',
  emptyAndDeleteBucket: vi.fn(async (_b: string) => ({ deleted: true, objectsRemoved: 3 })),
  deleteObjectKeys: vi.fn(async (_b: string, _keys: string[], _opts?: unknown) => {}),
};

vi.mock('../../../src/lib/config.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  updateProjectConfig: (fn: (c: Record<string, unknown>) => unknown) =>
    store.updateProjectConfig(fn),
}));
vi.mock('../../../src/lib/providers/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  providerFor: () => ({ NAME: 'Hetzner Cloud', promptObjectStorageCredentials: promptCreds }),
  getObjectStorageProvider: async (...args: unknown[]) => {
    built.push(args);
    return s3;
  },
}));

const { DESTROY_EFFECTS } = await import('../../../src/destroy.js');

function project(names: string[], stateBucket: string, extra: object = {}) {
  return {
    projectName: 'myapp',
    bucketSalt: 'cd9ecc',
    stateBucketGeneration: 'aaaaaa',
    stateStore: { provider: 'hetzner', bucket: stateBucket, region: 'fsn1' },
    ...extra,
    environments: Object.fromEntries(
      names.map((name) => [
        name,
        {
          provider: 'hetzner',
          envName: name,
          deployMode: 'compose',
          status: 'deployed',
          s3: { bucket: `myapp-cd9ecc-${name}-storage`, stateBucket, region: 'fsn1' },
        },
      ]),
    ),
  };
}
const pinned = (names: string[]) => project(names, PINNED, { stateBucket: PINNED });

async function destroy(
  projectConfig: ReturnType<typeof project>,
  environment: string,
  { purge = true, results = {} }: { purge?: boolean; results?: object } = {},
) {
  store.reset(structuredClone(projectConfig));
  const ctx = {
    envConfig: projectConfig.environments[environment],
    projectConfig,
    environment,
    args: { purgeBackups: purge },
    results: { leaks: createLeakLedger(), ...results },
    spinner: { start: () => {}, stop: () => {}, message: () => {} },
    isK8s: false,
  };
  await DESTROY_EFFECTS.retainStateBucket(ctx);
  await DESTROY_EFFECTS.updateProjectConfig(ctx);
  return { ctx, saved: store.state.disk as Record<string, unknown> };
}

beforeEach(() => {
  store.reset();
  built.length = 0;
  promptCreds.mockClear();
  s3.emptyAndDeleteBucket.mockClear();
  s3.deleteObjectKeys.mockReset();
});

describe('-purge of the last environment', () => {
  it('a pinned bucket is kept: the one object is deleted, in one bounded attempt, and stateStore goes', async () => {
    const { ctx, saved } = await destroy(pinned(['prod']), 'prod');

    expect(s3.emptyAndDeleteBucket).not.toHaveBeenCalled();
    expect(built).toEqual([['hetzner', 'ak', 'sk', 'fsn1']]);
    expect(s3.deleteObjectKeys).toHaveBeenCalledTimes(1);
    const [bucket, keys, opts] = s3.deleteObjectKeys.mock.calls[0];
    expect([bucket, keys]).toEqual([PINNED, [KEY]]);
    expect(opts).toMatchObject({ maxAttempts: 1 });
    expect((opts as { abortSignal: unknown }).abortSignal).toBeInstanceOf(AbortSignal);
    expect(saved.stateStore).toBeUndefined();
    // The pin itself is the operator's, and stays.
    expect(saved.stateBucket).toBe(PINNED);
    expect(ctx.results.leaks.counts()).toMatchObject({ leak: 0, unverified: 0 });
  });

  it('a derived bucket goes whole, the copy in it: no second delete, no stateStore, a new generation', async () => {
    const { saved } = await destroy(project(['prod'], DERIVED), 'prod');

    expect(s3.emptyAndDeleteBucket).toHaveBeenCalledWith(DERIVED);
    expect(s3.deleteObjectKeys).not.toHaveBeenCalled();
    expect(saved.stateStore).toBeUndefined();
    expect(saved.stateBucketGeneration).not.toBe('aaaaaa');
  });

  it('a derived bucket left for you to delete by hand: no stateStore, and one leak line (the bucket)', async () => {
    s3.emptyAndDeleteBucket.mockRejectedValueOnce(new Error('AccessDenied'));
    const { ctx, saved } = await destroy(project(['prod'], DERIVED), 'prod');

    expect(s3.deleteObjectKeys).not.toHaveBeenCalled();
    expect(saved.stateStore).toBeUndefined();
    expect(ctx.results.leaks.entries.map((e) => e.reason)).toEqual(['purge failed: AccessDenied']);
  });

  it("the copy is in another bucket than this environment's state: it is deleted where stateStore says", async () => {
    const config = project(['prod'], DERIVED);
    config.stateStore = { provider: 'hetzner', bucket: 'myapp-first-state', region: 'nbg1' };
    const { saved } = await destroy(config, 'prod');

    expect(s3.emptyAndDeleteBucket).toHaveBeenCalledWith(DERIVED);
    expect(s3.deleteObjectKeys.mock.calls.map(([b, k]) => [b, k])).toEqual([
      ['myapp-first-state', [KEY]],
    ]);
    expect(built.at(-1)).toEqual(['hetzner', 'ak', 'sk', 'nbg1']);
    expect(saved.stateStore).toBeUndefined();
  });

  it('a delete that fails is a leak line that names the object, and stateStore still goes', async () => {
    s3.deleteObjectKeys.mockRejectedValueOnce(
      Object.assign(new Error('Access Denied'), {
        name: 'AccessDenied',
        $metadata: { httpStatusCode: 403 },
      }),
    );
    const { ctx, saved } = await destroy(pinned(['prod']), 'prod');

    expect(ctx.results.leaks.entries).toEqual([
      expect.objectContaining({
        severity: 'leak',
        resourceClass: 'bucket',
        resource: `${PINNED}/${KEY} (fsn1)`,
        reason:
          `could not delete ${KEY} from ${PINNED}: these keys aren't allowed to do this, so ` +
          'check that they have full Object Storage access (AccessDenied)',
        hint: 'delete that object in the Hetzner Cloud console',
      }),
    ]);
    expect(saved.stateStore).toBeUndefined();
  });

  it('no storage keys: the same leak line, and stateStore still goes', async () => {
    promptCreds.mockResolvedValueOnce(null);
    const { ctx, saved } = await destroy(pinned(['prod']), 'prod');

    expect(s3.deleteObjectKeys).not.toHaveBeenCalled();
    expect(ctx.results.leaks.entries.map((e) => e.reason)).toEqual([
      `could not delete ${KEY} from ${PINNED}: no object-storage credentials were available`,
    ]);
    expect(saved.stateStore).toBeUndefined();
  });

  it('a bucket or object that is already gone is not a leak', async () => {
    s3.deleteObjectKeys.mockRejectedValueOnce(
      Object.assign(new Error('NoSuchBucket'), {
        name: 'NoSuchBucket',
        $metadata: { httpStatusCode: 404 },
      }),
    );
    const { ctx, saved } = await destroy(pinned(['prod']), 'prod');

    expect(ctx.results.leaks.entries).toEqual([]);
    expect(saved.stateStore).toBeUndefined();
  });
});

describe('every other destroy keeps the copy and stateStore', () => {
  const POINTER = { provider: 'hetzner', bucket: PINNED, region: 'fsn1' };

  it('a plain destroy', async () => {
    const { saved } = await destroy(pinned(['prod']), 'prod', { purge: false });
    expect(s3.deleteObjectKeys).not.toHaveBeenCalled();
    expect(saved.stateStore).toEqual(POINTER);
  });

  it('-purge while another environment is live', async () => {
    const { saved } = await destroy(pinned(['prod', 'staging']), 'staging');
    expect(s3.deleteObjectKeys).not.toHaveBeenCalled();
    expect(saved.stateStore).toEqual(POINTER);
  });

  it('-purge that keeps the entry for a retry', async () => {
    const { saved } = await destroy(pinned(['prod']), 'prod', {
      results: { pulumiDestroyFailed: true },
    });
    expect(s3.deleteObjectKeys).not.toHaveBeenCalled();
    expect(saved.stateStore).toEqual(POINTER);
    expect((saved.environments as Record<string, unknown>).prod).toBeDefined();
  });

  it('a project with no stateStore: nothing to delete, on any destroy', async () => {
    const config = pinned(['prod']);
    delete (config as { stateStore?: unknown }).stateStore;
    const { saved } = await destroy(config, 'prod');
    expect(s3.deleteObjectKeys).not.toHaveBeenCalled();
    expect(promptCreds).not.toHaveBeenCalled();
    expect(saved.stateStore).toBeUndefined();
  });
});
