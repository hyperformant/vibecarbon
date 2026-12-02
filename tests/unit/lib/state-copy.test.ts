/**
 * The project's state file has a copy in its state bucket (lib/state-copy.js).
 * These run the real sync against a real project directory and an in-memory
 * store: what is read, what is sent, what is refused, and the exact words.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATE_COPY_TIMEOUT_MS } from '../../../src/lib/s3-timeouts.js';
import {
  decideSync,
  openJournals,
  stateCopyKey,
  syncProjectState,
} from '../../../src/lib/state-copy.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const built = vi.hoisted(() => ({ store: null as unknown, args: [] as unknown[][] }));
vi.mock('../../../src/lib/providers/index.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/providers/index.js')>()),
  getObjectStorageProvider: async (...args: unknown[]) => {
    built.args.push(args);
    return built.store;
  },
}));

const BUCKET = 'myapp-ab12cd-storage-pulumi-state-9f8e7d';
const POINTER = { provider: 'hetzner', bucket: BUCKET, region: 'fsn1' };
const KEY = 'vibecarbon/myapp/state.json';
const ENDPOINT = 'https://fsn1.your-objectstorage.com';

let dir: string;
const statePath = () => join(dir, '.vibecarbon', 'state.json');
const markerPath = () => join(dir, '.vibecarbon', 'state.synced');
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const bytesOf = (doc: unknown) => Buffer.from(`${JSON.stringify(doc, null, 2)}\n`);

function seedProject({ pointer = POINTER as object | null } = {}) {
  writeFileSync(
    join(dir, '.vibecarbon.json'),
    `${JSON.stringify({ projectName: 'myapp', ...(pointer ? { stateStore: pointer } : {}) }, null, 2)}\n`,
  );
}
function seedState(doc: unknown) {
  mkdirSync(join(dir, '.vibecarbon'), { recursive: true });
  writeFileSync(statePath(), bytesOf(doc));
}
function seedMarker(doc: unknown, bucket = BUCKET) {
  mkdirSync(join(dir, '.vibecarbon'), { recursive: true });
  const bytes = bytesOf(doc);
  writeFileSync(
    markerPath(),
    JSON.stringify({ bucket, rev: (doc as { rev: number }).rev, sha: sha(bytes) }),
  );
}
const localBytes = () => (existsSync(statePath()) ? readFileSync(statePath()) : null);
const marker = () => JSON.parse(readFileSync(markerPath(), 'utf-8'));

function s3Error(name: string, status: number, message = name) {
  return Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });
}

type SendOpts = { maxAttempts?: number; abortSignal?: AbortSignal };

/** An in-memory store with the three calls the copy makes. A missing key answers 404. */
function fakeStore() {
  const objects = new Map<string, Buffer>();
  const calls: string[] = [];
  const opts: SendOpts[] = [];
  const store = {
    endpoint: ENDPOINT,
    objects,
    calls,
    opts,
    getError: null as Error | null,
    putError: null as Error | null,
    onPut: null as (() => void) | null,
    async getObjectBytes(bucket: string, key: string, sendOpts: SendOpts) {
      calls.push(`GET ${bucket}/${key}`);
      opts.push(sendOpts);
      if (store.getError) throw store.getError;
      const found = objects.get(`${bucket}/${key}`);
      if (!found) throw s3Error('NoSuchKey', 404, 'The specified key does not exist.');
      return found;
    },
    async putObjectBytes(bucket: string, key: string, body: Buffer, sendOpts: SendOpts) {
      calls.push(`PUT ${bucket}/${key}`);
      opts.push(sendOpts);
      if (store.putError) throw store.putError;
      objects.set(`${bucket}/${key}`, Buffer.from(body));
      store.onPut?.();
    },
    async deleteObjectKeys(bucket: string, keys: string[]) {
      for (const key of keys) objects.delete(`${bucket}/${key}`);
    },
  };
  return store;
}
const remote = (store: ReturnType<typeof fakeStore>) => store.objects.get(`${BUCKET}/${KEY}`);
const putRemote = (store: ReturnType<typeof fakeStore>, doc: unknown) =>
  store.objects.set(`${BUCKET}/${KEY}`, bytesOf(doc));

function recorder() {
  const lines: string[] = [];
  return {
    lines,
    log: {
      info: (m: string) => void lines.push(`info: ${m}`),
      warn: (m: string) => void lines.push(`warn: ${m}`),
    },
  };
}

const NO_ANSWER = `no answer from ${ENDPOINT}, so check your network and that the region is right (Error)`;
const refused = () =>
  Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' });

const PROD = { environments: { prod: { region: 'fsn1' } } };
const JOURNAL = {
  environments: {
    prod: { region: 'fsn1', ha: { failoverInFlight: { id: 'j1', target: 'standby' } } },
  },
};

beforeEach(() => {
  dir = createTempDir('vc-state-copy-');
  built.store = null;
  built.args = [];
  vi.stubEnv('HETZNER_ACCESS_KEY', '');
  vi.stubEnv('HETZNER_SECRET_KEY', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('where the copy lives', () => {
  it('one key per project, outside .pulumi/', () => {
    expect(stateCopyKey('myapp')).toBe(KEY);
  });
});

describe('decideSync', () => {
  const doc = (rev: number, tag: string) => ({ rev, sha: tag });
  const cases: Array<
    [
      string,
      { local: unknown; synced: unknown; remote: unknown },
      'none' | 'push' | 'adopt' | 'in-sync' | 'conflict',
    ]
  > = [
    [
      '1: no copy in the bucket, a local file',
      { local: doc(3, 'a'), synced: null, remote: null },
      'push',
    ],
    [
      '1: no copy in the bucket, no local file',
      { local: null, synced: null, remote: null },
      'none',
    ],
    ['2: no local file', { local: null, synced: null, remote: doc(3, 'a') }, 'adopt'],
    ['3: the same bytes', { local: doc(3, 'a'), synced: null, remote: doc(3, 'a') }, 'in-sync'],
    [
      '4: the bucket is as last synced',
      { local: doc(4, 'b'), synced: doc(3, 'a'), remote: doc(3, 'a') },
      'push',
    ],
    [
      '4: the read returned an older revision than the one last synced',
      { local: doc(5, 'c'), synced: doc(4, 'b'), remote: doc(3, 'a') },
      'push',
    ],
    [
      '5: this machine is clean and the bucket moved on',
      { local: doc(3, 'a'), synced: doc(3, 'a'), remote: doc(4, 'b') },
      'adopt',
    ],
    [
      '6: both changed',
      { local: doc(4, 'b'), synced: doc(3, 'a'), remote: doc(4, 'c') },
      'conflict',
    ],
    [
      '6: they differ and were never synced',
      { local: doc(3, 'a'), synced: null, remote: doc(3, 'b') },
      'conflict',
    ],
    [
      '6: one revision number, two contents',
      { local: doc(3, 'a'), synced: doc(3, 'a'), remote: doc(3, 'b') },
      'conflict',
    ],
    [
      '6: this machine is clean but the bucket holds an older, different document',
      { local: doc(5, 'a'), synced: doc(5, 'a'), remote: doc(5, 'z') },
      'conflict',
    ],
  ];
  it.each(cases)('rule %s', (_name, input, outcome) => {
    expect(decideSync(input as never)).toBe(outcome);
  });
});

describe('openJournals', () => {
  it('names each unfinished journal by environment', () => {
    expect(
      openJournals({
        environments: {
          prod: {
            ha: {
              failoverInFlight: { id: 'j' },
              writeFence: { ip: '10.0.0.1', cutover: { oldIp: '10.0.0.1' } },
            },
            pendingServerState: [{ stack: 's' }],
          },
          staging: { region: 'fsn1' },
        },
      }),
    ).toEqual([
      'prod failover in flight',
      'prod write fence',
      'prod scale cutover',
      'prod server replacement',
    ]);
    expect(openJournals({})).toEqual([]);
    expect(openJournals(null)).toEqual([]);
  });
});

describe('a project with no pointer is local only', () => {
  it.each(['start', 'end'] as const)('%s: no call on the store', async (when) => {
    seedProject({ pointer: null });
    seedState({ rev: 1, ...PROD });
    const store = fakeStore();
    const { lines, log } = recorder();
    await syncProjectState(dir, { when, store, log });
    expect(store.calls).toEqual([]);
    expect(lines).toEqual([]);
    expect(existsSync(markerPath())).toBe(false);
  });

  it('builds no store either, with the credentials set', async () => {
    seedProject({ pointer: null });
    seedState({ rev: 1, ...PROD });
    vi.stubEnv('HETZNER_ACCESS_KEY', 'ak');
    vi.stubEnv('HETZNER_SECRET_KEY', 'sk');
    await syncProjectState(dir, { when: 'start' });
    expect(built.args).toEqual([]);
  });

  it('a directory that is not a project: nothing', async () => {
    const store = fakeStore();
    await syncProjectState(dir, { when: 'start', store });
    expect(store.calls).toEqual([]);
  });

  it('a project config that cannot be read is left for the command to report', async () => {
    writeFileSync(join(dir, '.vibecarbon.json'), '{ not json');
    const store = fakeStore();
    await expect(syncProjectState(dir, { when: 'start', store })).resolves.toBeUndefined();
    expect(store.calls).toEqual([]);
  });
});

describe('push', () => {
  it('sends the local bytes and records them as synced, each call bounded', async () => {
    seedProject();
    seedState({ rev: 1, ...PROD });
    const store = fakeStore();
    const { lines, log } = recorder();
    await syncProjectState(dir, { when: 'start', store, log });
    expect(store.calls).toEqual([`GET ${BUCKET}/${KEY}`, `PUT ${BUCKET}/${KEY}`]);
    expect(remote(store)?.equals(localBytes() as Buffer)).toBe(true);
    expect(marker()).toEqual({ bucket: BUCKET, rev: 1, sha: sha(localBytes() as Buffer) });
    for (const sendOpts of store.opts) {
      expect(sendOpts.maxAttempts).toBe(1);
      expect(sendOpts.abortSignal).toBeInstanceOf(AbortSignal);
    }
    expect(lines).toEqual([]);
  });

  it('end, with nothing changed since the last sync: no call on the store', async () => {
    seedProject();
    seedState({ rev: 1, ...PROD });
    seedMarker({ rev: 1, ...PROD });
    const store = fakeStore();
    await syncProjectState(dir, { when: 'end', store });
    expect(store.calls).toEqual([]);
  });

  it('end, with a change: one read and one write', async () => {
    seedProject();
    seedMarker({ rev: 1, ...PROD });
    seedState({ rev: 2, environments: { prod: { region: 'nbg1' } } });
    const store = fakeStore();
    putRemote(store, { rev: 1, ...PROD });
    await syncProjectState(dir, { when: 'end', store });
    expect(store.calls).toEqual([`GET ${BUCKET}/${KEY}`, `PUT ${BUCKET}/${KEY}`]);
    expect(remote(store)?.equals(localBytes() as Buffer)).toBe(true);
  });

  it('a hand edit (new bytes, same rev) is sent one revision above the last synced', async () => {
    seedProject();
    seedMarker({ rev: 4, ...PROD });
    seedState({ rev: 4, environments: { prod: { region: 'hel1' } } });
    const store = fakeStore();
    putRemote(store, { rev: 4, ...PROD });
    await syncProjectState(dir, { when: 'start', store });
    const sent = JSON.parse((remote(store) as Buffer).toString());
    expect(sent).toEqual({ rev: 5, environments: { prod: { region: 'hel1' } } });
    expect(JSON.parse((localBytes() as Buffer).toString())).toEqual(sent);
    expect(marker().rev).toBe(5);
  });

  it('a copy that vanished from the bucket is sent again, at the same revision', async () => {
    seedProject();
    seedState({ rev: 4, ...PROD });
    seedMarker({ rev: 4, ...PROD });
    const store = fakeStore();
    await syncProjectState(dir, { when: 'start', store });
    expect(JSON.parse((remote(store) as Buffer).toString()).rev).toBe(4);
  });

  it('the same bytes on both sides: nothing is sent, and the marker is written', async () => {
    seedProject();
    seedState({ rev: 2, ...PROD });
    const store = fakeStore();
    putRemote(store, { rev: 2, ...PROD });
    await syncProjectState(dir, { when: 'start', store });
    expect(store.calls).toEqual([`GET ${BUCKET}/${KEY}`]);
    expect(marker()).toEqual({ bucket: BUCKET, rev: 2, sha: sha(localBytes() as Buffer) });
  });

  it('a newer marker another command wrote meanwhile is kept', async () => {
    seedProject();
    seedState({ rev: 2, ...PROD });
    const store = fakeStore();
    const newer = { rev: 3, environments: { prod: { region: 'nbg1' } } };
    store.onPut = () => seedMarker(newer);
    await syncProjectState(dir, { when: 'start', store });
    expect(marker()).toEqual({ bucket: BUCKET, rev: 3, sha: sha(bytesOf(newer)) });
  });

  it('builds the store from the pointer and the provider key pair when none is passed', async () => {
    seedProject();
    seedState({ rev: 1, ...PROD });
    vi.stubEnv('HETZNER_ACCESS_KEY', 'ak-1');
    vi.stubEnv('HETZNER_SECRET_KEY', 'sk-1');
    const store = fakeStore();
    built.store = store;
    await syncProjectState(dir, { when: 'start' });
    expect(built.args).toEqual([['hetzner', 'ak-1', 'sk-1', 'fsn1']]);
    expect(store.calls).toEqual([`GET ${BUCKET}/${KEY}`, `PUT ${BUCKET}/${KEY}`]);
  });
});

describe('adopt', () => {
  it('no local file: the bucket copy becomes the local file, byte for byte', async () => {
    seedProject();
    const store = fakeStore();
    putRemote(store, { rev: 7, ...PROD });
    const { lines, log } = recorder();
    await syncProjectState(dir, { when: 'start', store, log });
    expect(store.calls).toEqual([`GET ${BUCKET}/${KEY}`]);
    expect(localBytes()?.equals(remote(store) as Buffer)).toBe(true);
    expect(marker()).toEqual({ bucket: BUCKET, rev: 7, sha: sha(remote(store) as Buffer) });
    expect(lines).toEqual([
      `info: took this project's newer state from the bucket ${BUCKET}, revision 7.`,
    ]);
  });

  it('this machine is clean and the bucket moved on: the newer copy is taken', async () => {
    seedProject();
    seedState({ rev: 3, ...PROD });
    seedMarker({ rev: 3, ...PROD });
    const store = fakeStore();
    putRemote(store, { rev: 4, ...JOURNAL });
    const { lines, log } = recorder();
    await syncProjectState(dir, { when: 'start', store, log });
    expect(JSON.parse((localBytes() as Buffer).toString())).toEqual({ rev: 4, ...JOURNAL });
    expect(lines).toEqual([
      `info: took this project's newer state from the bucket ${BUCKET}, revision 4.`,
    ]);
  });
});

describe('a pointer, and neither side has a copy', () => {
  it('start refuses: nothing says whether servers exist', async () => {
    seedProject();
    const store = fakeStore();
    await expect(syncProjectState(dir, { when: 'start', store })).rejects.toThrow(
      [
        `the state bucket ${BUCKET} holds no copy of this project's environments, and this machine has none either, so vibecarbon cannot tell whether servers already exist. Nothing was changed. If another machine deployed this project, run this there to send its copy, then run this again here:`,
        '  vibecarbon status',
        'If this project has no environments left, remove "stateStore" from .vibecarbon.json, then run this again.',
      ].join('\n'),
    );
    expect(localBytes()).toBeNull();
    expect(store.calls).toEqual([`GET ${BUCKET}/${KEY}`]);
  });
});

describe('no credentials', () => {
  const VARS = 'HETZNER_ACCESS_KEY and HETZNER_SECRET_KEY';

  it('start, with a local copy: warns and goes on', async () => {
    seedProject();
    seedState({ rev: 2, ...PROD });
    const { lines, log } = recorder();
    await syncProjectState(dir, { when: 'start', log });
    expect(lines).toEqual([
      `warn: ${VARS} are not set, so vibecarbon could not check the state bucket ${BUCKET}. This run uses the copy on this machine.`,
    ]);
    expect(built.args).toEqual([]);
  });

  it('start, with no local copy: refuses', async () => {
    seedProject();
    await expect(syncProjectState(dir, { when: 'start' })).rejects.toThrow(
      `this project keeps its environments in the bucket ${BUCKET}, and reading it needs ${VARS}. Add them to .env.local, then run this again.`,
    );
    expect(localBytes()).toBeNull();
    expect(existsSync(markerPath())).toBe(false);
  });

  it('one of the two is not enough', async () => {
    seedProject();
    vi.stubEnv('HETZNER_ACCESS_KEY', 'ak');
    await expect(syncProjectState(dir, { when: 'start' })).rejects.toThrow(/reading it needs/);
  });

  it('end: warns', async () => {
    seedProject();
    seedState({ rev: 2, ...PROD });
    const { lines, log } = recorder();
    await syncProjectState(dir, { when: 'end', log });
    expect(lines).toEqual([
      `warn: could not save this run's changes to the state bucket ${BUCKET} (${VARS} are not set). They are safe in .vibecarbon/state.json on this machine, and the next vibecarbon command sends them.`,
    ]);
  });
});

describe('the bucket cannot be reached', () => {
  it('start, with a local copy: warns with the revision in use, and goes on', async () => {
    seedProject();
    seedState({ rev: 6, ...PROD });
    const store = fakeStore();
    store.getError = refused();
    const { lines, log } = recorder();
    await syncProjectState(dir, { when: 'start', store, log });
    expect(lines).toEqual([
      `warn: could not reach the state bucket ${BUCKET} (${NO_ANSWER}), so this run uses the copy on this machine, revision 6. vibecarbon syncs the two the next time the bucket answers.`,
    ]);
    expect(existsSync(markerPath())).toBe(false);
  });

  it('start, with no local copy: refuses, and writes nothing', async () => {
    seedProject();
    const store = fakeStore();
    store.getError = refused();
    await expect(syncProjectState(dir, { when: 'start', store })).rejects.toThrow(
      `could not reach the state bucket ${BUCKET} (${NO_ANSWER}), and this machine has no copy of this project's environments yet. Nothing was changed. Check your connection, then run this again.`,
    );
    expect(localBytes()).toBeNull();
    expect(existsSync(markerPath())).toBe(false);
  });

  it('any answer that is not a 404 counts: a 403 with no local copy refuses', async () => {
    seedProject();
    const store = fakeStore();
    store.getError = s3Error('AccessDenied', 403, 'Access Denied');
    await expect(syncProjectState(dir, { when: 'start', store })).rejects.toThrow(
      /could not reach the state bucket .* \(these keys aren't allowed to do this.*\(AccessDenied\)\), and this machine has no copy/,
    );
  });

  it('a copy in the bucket that is not a state document counts too, and is never taken', async () => {
    seedProject();
    const store = fakeStore();
    store.objects.set(`${BUCKET}/${KEY}`, Buffer.from('<html>not json</html>'));
    await expect(syncProjectState(dir, { when: 'start', store })).rejects.toThrow(
      `could not reach the state bucket ${BUCKET} (${KEY} in the bucket is not a state document), and this machine has no copy`,
    );
    expect(localBytes()).toBeNull();
  });

  it('a pointer naming a provider vibecarbon does not know counts too', async () => {
    seedProject({ pointer: { provider: 'nope', bucket: BUCKET, region: 'fsn1' } });
    await expect(syncProjectState(dir, { when: 'start' })).rejects.toThrow(
      /could not reach the state bucket .* \(Unknown provider: nope/,
    );
  });

  it('a write that fails after a good read warns the same way at the start', async () => {
    seedProject();
    seedState({ rev: 6, ...PROD });
    const store = fakeStore();
    store.putError = s3Error('InternalError', 500, 'We encountered an internal error.');
    const { lines, log } = recorder();
    await syncProjectState(dir, { when: 'start', store, log });
    expect(lines).toEqual([
      `warn: could not reach the state bucket ${BUCKET} (InternalError: We encountered an internal error.), so this run uses the copy on this machine, revision 6. vibecarbon syncs the two the next time the bucket answers.`,
    ]);
    // Noted as sent, never as shared: only the bucket holding these bytes makes them shared.
    expect(marker()).toEqual({
      bucket: BUCKET,
      sending: { rev: 6, sha: sha(localBytes() as Buffer) },
    });
  });

  it('end: warns, and the changes stay local', async () => {
    seedProject();
    seedState({ rev: 6, ...PROD });
    const store = fakeStore();
    store.putError = refused();
    const { lines, log } = recorder();
    await syncProjectState(dir, { when: 'end', store, log });
    expect(lines).toEqual([
      `warn: could not save this run's changes to the state bucket ${BUCKET} (${NO_ANSWER}). They are safe in .vibecarbon/state.json on this machine, and the next vibecarbon command sends them.`,
    ]);
    expect(marker()).toEqual({
      bucket: BUCKET,
      sending: { rev: 6, sha: sha(localBytes() as Buffer) },
    });
  });

  it('a call ended by its 10 s signal reads as no answer, not as "Request aborted"', async () => {
    seedProject();
    seedState({ rev: 6, ...PROD });
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(
        AbortSignal.abort(
          new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
        ),
      );
    const store = fakeStore();
    store.getError = Object.assign(new Error('Request aborted'), { name: 'AbortError' });
    const { lines, log } = recorder();
    await syncProjectState(dir, { when: 'start', store, log });
    expect(timeout).toHaveBeenCalledWith(STATE_COPY_TIMEOUT_MS);
    expect(lines[0]).toContain(
      `(no answer from ${ENDPOINT}, so check your network and that the region is right (TimeoutError))`,
    );
  });
});

describe('both sides changed', () => {
  /** Local at rev 4 with a journal, last synced at rev 3, and the bucket at another rev 4. */
  function diverge() {
    seedProject();
    seedMarker({ rev: 3, ...PROD });
    seedState({ rev: 4, ...JOURNAL });
    const store = fakeStore();
    putRemote(store, {
      rev: 5,
      environments: { prod: { region: 'fsn1', pendingServerState: [{ stack: 's' }] } },
    });
    return store;
  }

  it("start, off a terminal: refuses, names each side's journals, and changes neither side", async () => {
    const store = diverge();
    const before = { local: localBytes(), remote: remote(store), marker: marker() };
    await expect(syncProjectState(dir, { when: 'start', store })).rejects.toThrow(
      [
        `this project's state changed on this machine (revision 4) and in the bucket ${BUCKET} (revision 5) since they last matched. To choose which copy to keep, run this in a terminal:`,
        '  vibecarbon status',
        "this machine's copy holds: prod failover in flight",
        "the bucket's copy holds: prod server replacement",
      ].join('\n'),
    );
    expect(localBytes()?.equals(before.local as Buffer)).toBe(true);
    expect(remote(store)?.equals(before.remote as Buffer)).toBe(true);
    expect(marker()).toEqual(before.marker);
    expect(store.calls).toEqual([`GET ${BUCKET}/${KEY}`]);
  });

  it('a marker for another bucket counts as none: an unchanged bucket is still a conflict', async () => {
    seedProject();
    seedState({ rev: 4, ...JOURNAL });
    seedMarker({ rev: 3, ...PROD }, 'some-other-bucket');
    const store = fakeStore();
    putRemote(store, { rev: 3, ...PROD });
    await expect(syncProjectState(dir, { when: 'start', store })).rejects.toThrow(
      /since they last matched/,
    );
  });

  it("start, in a terminal: asks, and the bucket's copy replaces the local one when chosen", async () => {
    const store = diverge();
    const prompt = vi.fn(async () => 'bucket');
    const { lines, log } = recorder();
    await syncProjectState(dir, { when: 'start', store, prompt, log });
    expect(prompt).toHaveBeenCalledWith({
      message:
        "this project's state changed in two places since they last matched. which copy do you keep?",
      options: [
        {
          value: 'bucket',
          label: "the bucket's copy, revision 5",
          hint: "drops this machine's changes, including prod failover in flight",
        },
        {
          value: 'machine',
          label: "this machine's copy, revision 4",
          hint: "replaces the bucket's, including prod server replacement",
        },
      ],
    });
    expect(localBytes()?.equals(remote(store) as Buffer)).toBe(true);
    expect(marker().rev).toBe(5);
    expect(lines).toEqual([
      `info: took this project's newer state from the bucket ${BUCKET}, revision 5.`,
    ]);
  });

  it("start, in a terminal: this machine's copy is sent above the bucket's revision when chosen", async () => {
    const store = diverge();
    await syncProjectState(dir, { when: 'start', store, prompt: async () => 'machine' });
    const sent = JSON.parse((remote(store) as Buffer).toString());
    expect(sent).toEqual({ rev: 6, ...JOURNAL });
    expect(localBytes()?.equals(remote(store) as Buffer)).toBe(true);
    expect(marker().rev).toBe(6);
  });

  it('the hints name no journal when the dropped side holds none', async () => {
    seedProject();
    seedState({ rev: 2, ...PROD });
    const store = fakeStore();
    putRemote(store, { rev: 2, environments: { prod: { region: 'nbg1' } } });
    const prompt = vi.fn(async () => 'bucket');
    await syncProjectState(dir, { when: 'start', store, prompt, log: recorder().log });
    const asked = prompt.mock.calls[0] as unknown as [{ options: Array<{ hint: string }> }];
    expect(asked[0].options.map((o) => o.hint)).toEqual([
      "drops this machine's changes",
      "replaces the bucket's",
    ]);
  });

  it('end: warns, and sends nothing', async () => {
    const store = diverge();
    const before = remote(store);
    const { lines, log } = recorder();
    await syncProjectState(dir, { when: 'end', store, log, prompt: async () => 'machine' });
    expect(lines).toEqual([
      `warn: the state bucket ${BUCKET} changed while this command ran, so this run's changes were not sent. They are in .vibecarbon/state.json on this machine. Run vibecarbon status in a terminal to choose which copy to keep.`,
    ]);
    expect(remote(store)?.equals(before as Buffer)).toBe(true);
  });
});

describe('a send whose answer was lost', () => {
  /** The PUT lands in the bucket, then the call fails here (the 10 s signal, a dropped connection). */
  function landsThenFails(store: ReturnType<typeof fakeStore>) {
    store.onPut = () => {
      store.onPut = null;
      throw refused();
    };
  }

  it("cold: the next sync finds what was sent and pushes this machine's later changes", async () => {
    seedProject();
    seedState({ rev: 2, ...PROD });
    const store = fakeStore();
    landsThenFails(store);
    await syncProjectState(dir, { when: 'end', store, log: recorder().log });
    // The deploy keeps writing after its mid-deploy send.
    seedState({ rev: 5, environments: { prod: { region: 'nbg1' } } });
    await syncProjectState(dir, { when: 'start', store, log: recorder().log });
    expect(remote(store)?.equals(localBytes() as Buffer)).toBe(true);
    expect(marker()).toEqual({ bucket: BUCKET, rev: 5, sha: sha(localBytes() as Buffer) });
  });

  it('warm: the same, with an earlier synced revision on the marker', async () => {
    seedProject();
    seedMarker({ rev: 1, ...PROD });
    seedState({ rev: 2, environments: { prod: { region: 'hel1' } } });
    const store = fakeStore();
    putRemote(store, { rev: 1, ...PROD });
    landsThenFails(store);
    await syncProjectState(dir, { when: 'end', store, log: recorder().log });
    seedState({ rev: 3, environments: { prod: { region: 'nbg1' } } });
    await syncProjectState(dir, { when: 'start', store, log: recorder().log });
    expect(JSON.parse((remote(store) as Buffer).toString()).rev).toBe(3);
    expect(marker()).toEqual({ bucket: BUCKET, rev: 3, sha: sha(localBytes() as Buffer) });
  });

  it('a send that never landed, and another machine wrote: still a conflict', async () => {
    seedProject();
    seedMarker({ rev: 1, ...PROD });
    seedState({ rev: 2, environments: { prod: { region: 'hel1' } } });
    const store = fakeStore();
    putRemote(store, { rev: 1, ...PROD });
    store.putError = refused();
    await syncProjectState(dir, { when: 'end', store, log: recorder().log });
    store.putError = null;
    putRemote(store, { rev: 2, environments: { prod: { region: 'fsn1' }, staging: {} } });
    seedState({ rev: 3, environments: { prod: { region: 'nbg1' } } });
    await expect(syncProjectState(dir, { when: 'start', store })).rejects.toThrow(
      /since they last matched/,
    );
  });
});
