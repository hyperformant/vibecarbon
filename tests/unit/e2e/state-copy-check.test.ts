/**
 * The e2e check that the state file has an equal copy in the state bucket
 * (tests/e2e/checks/state-copy.ts). Real project files, a stand-in reader.
 * The check's hollow shapes (no pointer, no keys, no object, an unread
 * object) are also registered in hollow-pass-census.test.ts.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { readStateFileBytes, updateProjectConfig } from '../../../src/lib/config.js';
import { createTempDir } from '../../_shared/temp-dir.js';
import { checkStateCopy } from '../../e2e/checks/state-copy.js';

const POINTER = { provider: 'hetzner', bucket: 'vc-e2e-state-local', region: 'fsn1' };
const KEY = 'vibecarbon/e2e-app/state.json';

let projectDir: string;
function seed({ pointer = true, state = true } = {}) {
  writeFileSync(
    join(projectDir, '.vibecarbon.json'),
    `${JSON.stringify({ projectName: 'e2e-app', ...(pointer ? { stateStore: POINTER } : {}) })}\n`,
  );
  if (state) {
    updateProjectConfig((c: Record<string, unknown>) => {
      c.environments = { e1: { region: 'fsn1' } };
    }, projectDir);
  }
}
const local = () => readStateFileBytes(projectDir) as Buffer;
/** A reader whose bucket holds `bytes` at every key, or answers with the error. */
const holding = (bytes: Buffer | Error) => ({
  reader: async () => ({
    getObjectBytes: async () => {
      if (bytes instanceof Error) throw bytes;
      return bytes;
    },
  }),
});
const notFound = Object.assign(new Error('The specified key does not exist.'), {
  name: 'NoSuchKey',
  $metadata: { httpStatusCode: 404 },
});

beforeEach(() => {
  projectDir = createTempDir('vc-state-copy-check-');
});

describe('checkStateCopy', () => {
  it('reads the object the pointer names, once, in one bounded attempt', async () => {
    seed();
    const calls: unknown[][] = [];
    const r = await checkStateCopy(
      { projectDir },
      {
        reader: async (pointer) => {
          calls.push([pointer]);
          return {
            getObjectBytes: async (...args) => {
              calls.push(args);
              return local();
            },
          };
        },
      },
    );
    expect(r.status).toBe('pass');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual([POINTER]);
    expect(calls[1].slice(0, 2)).toEqual([POINTER.bucket, KEY]);
    const opts = calls[1][2] as { maxAttempts: number; abortSignal: AbortSignal };
    expect(opts.maxAttempts).toBe(1);
    expect(opts.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('equal bytes pass, and the result names the bucket, the key and the revision', async () => {
    seed();
    const r = await checkStateCopy({ projectDir }, holding(local()));
    expect(r).toMatchObject({
      checkName: 'state_copy_in_bucket',
      status: 'pass',
      details: { bucket: POINTER.bucket, region: 'fsn1', key: KEY, rev: '1' },
    });
  });

  it('no stateStore fails: it is never skipped', async () => {
    seed({ pointer: false });
    const r = await checkStateCopy({ projectDir }, holding(local()));
    expect(r.status).toBe('fail');
    expect(r.errorMessage).toContain('no stateStore');
  });

  it('a bucket with no copy fails and names the object', async () => {
    seed();
    const r = await checkStateCopy({ projectDir }, holding(notFound));
    expect(r.status).toBe('fail');
    expect(r.errorMessage).toBe(`the bucket ${POINTER.bucket} holds no ${KEY}`);
  });

  it('a copy that differs fails and gives both revisions', async () => {
    seed();
    const sent = local();
    // A change the last command did not send.
    updateProjectConfig((c: { environments: Record<string, { region: string }> }) => {
      c.environments.e1.region = 'nbg1';
    }, projectDir);
    const r = await checkStateCopy({ projectDir }, holding(sent));
    expect(r.status).toBe('fail');
    expect(r.errorMessage).toContain("the bucket's copy (revision 1)");
    expect(r.errorMessage).toContain("this machine's state file (revision 2)");
  });

  it('an object that cannot be read fails with the reason', async () => {
    seed();
    const r = await checkStateCopy({ projectDir }, holding(new Error('connect ECONNREFUSED')));
    expect(r.status).toBe('fail');
    expect(r.errorMessage).toBe(
      `could not read ${KEY} from ${POINTER.bucket}: connect ECONNREFUSED`,
    );
  });

  it('no storage keys fail', async () => {
    seed();
    const r = await checkStateCopy({ projectDir }, { reader: async () => null });
    expect(r.status).toBe('fail');
    expect(r.errorMessage).toBe('no storage keys for hetzner in the environment');
  });

  it('no state file on this machine fails', async () => {
    seed({ state: false });
    const r = await checkStateCopy({ projectDir }, holding(Buffer.from('{"rev":1}\n')));
    expect(r.status).toBe('fail');
    expect(r.errorMessage).toBe('this machine has no state file to compare');
  });
});
