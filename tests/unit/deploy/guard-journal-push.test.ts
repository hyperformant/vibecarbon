/**
 * The four guard journals reach the state bucket before the step they guard:
 * the failover journal (the promotion), the write fence marker (the fence),
 * the scale cutover journal (the cutover) and the server replacement record
 * (the old server's removal). Each setter writes the local file, then sends
 * it; when the journal did not get there it rejects, and the local file is
 * back as it was, so nothing says a step started that did not.
 *
 * The shipped path end to end: the setters, the project's two files on disk,
 * syncProjectState, the Hetzner storage class and the AWS SDK against a local
 * object store (tests/_shared/fake-s3-server.ts).
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startFakeS3 } from '../../_shared/fake-s3-server.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const { readStateFileBytes, updateProjectConfig } = await import('../../../src/lib/config.js');
const { recordPendingServerState } = await import(
  '../../../src/lib/deploy/compose/server-state-sync.js'
);
const { writeFailoverJournal } = await import('../../../src/lib/deploy/failover-guard.js');
const { writeScaleCutoverJournal, writeWriteFenceMarker } = await import(
  '../../../src/lib/deploy/write-fence.js'
);
const { HetznerS3Provider } = await import('../../../src/lib/providers/hetzner-s3.js');
const { syncProjectState } = await import('../../../src/lib/state-copy.js');

const BUCKET = 'testapp-ab12cd-storage-pulumi-state';
const OBJECT = `${BUCKET}/vibecarbon/testapp/state.json`;
const ENV = 'prod';
const DENIED =
  "these keys aren't allowed to do this, so check that they have full Object Storage access " +
  '(AccessDenied)';

interface EnvRecord {
  ha?: { failoverInFlight?: unknown; writeFence?: { cutover?: unknown }; [key: string]: unknown };
  pendingServerState?: unknown[];
  [key: string]: unknown;
}
type State = { environments: Record<string, EnvRecord> };
const CUTOVER = {
  oldId: 501,
  oldIp: '203.0.113.5',
  newServerId: 502,
  newIp: '203.0.113.6',
  stopped: ['testapp-app'],
  cronRemoved: true,
};

/** Each setter, what its refusal names, and where its journal sits in the document. */
const SETTERS = [
  {
    what: 'the failover journal',
    step: 'the promotion',
    write: () =>
      writeFailoverJournal(
        { environment: ENV },
        { target: 'standby', primaryLsn: '0/3000060', systemIdentifier: '7412' },
      ),
    held: (doc: State) => doc.environments[ENV].ha?.failoverInFlight,
  },
  {
    what: 'the write fence',
    step: 'the fence',
    write: () => writeWriteFenceMarker({ environment: ENV }, { node: 'a', ip: '203.0.113.5' }),
    held: (doc: State) => doc.environments[ENV].ha?.writeFence,
  },
  {
    what: 'the scale cutover journal',
    step: 'the cutover',
    // A cutover is journaled on the marker its fence left.
    before: () =>
      writeWriteFenceMarker({ environment: ENV }, { ip: '203.0.113.5', source: 'scale' }),
    write: () => writeScaleCutoverJournal({ environment: ENV }, CUTOVER),
    held: (doc: State) => doc.environments[ENV].ha?.writeFence?.cutover,
  },
  {
    what: 'the server replacement record',
    step: "the old server's removal",
    write: () =>
      recordPendingServerState(ENV, { stack: ENV, old: { id: 501 }, replacement: { id: 502 } }),
    held: (doc: State) => doc.environments[ENV].pendingServerState,
  },
] as const;

const ENDPOINTS = HetznerS3Provider.ENDPOINTS as Record<string, string>;
const realEndpoint = ENDPOINTS.fsn1;
let s3: Awaited<ReturnType<typeof startFakeS3>>;
let dir = '';

const local = () => JSON.parse(String(readStateFileBytes(dir))) as State;
const inBucket = () => JSON.parse(String(s3.objects.get(OBJECT))) as State;
const quiet = { info: () => {}, warn: () => {} };

/** A deployed project whose state file and bucket copy are equal, as a command's start leaves them. */
async function project({ pointer = true, environment = {} as object } = {}) {
  writeFileSync(
    join(dir, '.vibecarbon.json'),
    `${JSON.stringify({
      projectName: 'testapp',
      ...(pointer ? { stateStore: { provider: 'hetzner', bucket: BUCKET, region: 'fsn1' } } : {}),
    })}\n`,
  );
  updateProjectConfig((config: State) => {
    config.environments = {
      [ENV]: { envName: ENV, status: 'deployed', deployMode: 'compose', ...environment },
    };
  }, dir);
  await syncProjectState(dir, { when: 'end', log: quiet });
  s3.requests.length = 0;
}

beforeAll(async () => {
  s3 = await startFakeS3();
  ENDPOINTS.fsn1 = s3.endpoint;
});
afterAll(async () => {
  ENDPOINTS.fsn1 = realEndpoint;
  await s3.close();
});
beforeEach(() => {
  dir = createTempDir('guard-journal-');
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.stubEnv('HETZNER_ACCESS_KEY', 'ABCDEFGHIJ0123456789');
  vi.stubEnv('HETZNER_SECRET_KEY', 'x'.repeat(40));
  s3.objects.clear();
  s3.requests.length = 0;
  s3.switches.refuse = null;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(SETTERS)('$what', (setter) => {
  it('is in the bucket when the setter returns', async () => {
    await project();
    await setter.before?.();
    s3.requests.length = 0;

    await setter.write();

    expect(s3.requests).toEqual([`GET ${OBJECT}`, `PUT ${OBJECT}`]);
    expect(setter.held(inBucket())).toBeTruthy();
    expect(s3.objects.get(OBJECT)?.equals(readStateFileBytes(dir) as Buffer)).toBe(true);
  });

  it(`a write the bucket refuses: the setter rejects, says ${setter.step} did not start, and the file holds no such journal`, async () => {
    await project();
    await setter.before?.();
    const before = local();
    s3.switches.refuse = (request) => request.startsWith('PUT ');

    await expect(setter.write()).rejects.toThrow(
      `could not record ${setter.what} in the state bucket ${BUCKET} (${DENIED}), so ` +
        `${setter.step} did not start. Nothing was changed. Check your connection, then run this again.`,
    );

    expect(setter.held(local())).toBeUndefined();
    expect(local().environments).toEqual(before.environments);
    expect(setter.held(inBucket())).toBeUndefined();
  });

  it('a bucket that does not answer: the same refusal, and the file holds no such journal', async () => {
    await project();
    await setter.before?.();
    ENDPOINTS.fsn1 = 'http://127.0.0.1:9';
    try {
      await expect(setter.write()).rejects.toThrow(
        new RegExp(
          `^could not record ${setter.what} in the state bucket ${BUCKET} \\(.+\\), so ` +
            `${setter.step} did not start\\. Nothing was changed\\.`,
        ),
      );
    } finally {
      ENDPOINTS.fsn1 = s3.endpoint;
    }
    expect(setter.held(local())).toBeUndefined();
  });

  it('a project with no stateStore: written locally, and no request is made', async () => {
    await project({ pointer: false });
    await setter.before?.();

    await setter.write();

    expect(setter.held(local())).toBeTruthy();
    expect(s3.requests).toEqual([]);
  });
});

describe('a refused journal puts back what was there', () => {
  it("the failover journal: an earlier run's journal survives (its promote may still land)", async () => {
    const earlier = { id: 'earlier-run', target: 'standby', startedAt: '2026-12-01T00:00:00.000Z' };
    await project({ environment: { ha: { enabled: true, failoverInFlight: earlier } } });
    s3.switches.refuse = (request) => request.startsWith('PUT ');

    await expect(SETTERS[0].write()).rejects.toThrow('so the promotion did not start');

    expect(local().environments[ENV].ha).toEqual({ enabled: true, failoverInFlight: earlier });
  });

  it('the write fence on a single-server environment: no empty ha is left behind', async () => {
    await project();
    s3.switches.refuse = (request) => request.startsWith('PUT ');

    await expect(SETTERS[1].write()).rejects.toThrow('so the fence did not start');

    expect('ha' in local().environments[ENV]).toBe(false);
  });

  it('the scale cutover journal: the marker it was written on stays', async () => {
    await project();
    await SETTERS[2].before();
    const marker = local().environments[ENV].ha?.writeFence;
    s3.switches.refuse = (request) => request.startsWith('PUT ');

    await expect(SETTERS[2].write()).rejects.toThrow('so the cutover did not start');

    expect(local().environments[ENV].ha?.writeFence).toEqual(marker);
  });

  it('the server replacement record: the record it replaced is back, its server still named', async () => {
    const prior = { stack: ENV, old: { id: 400 }, at: '2026-12-01T00:00:00.000Z' };
    const other = { stack: `${ENV}-standby`, old: { id: 300 }, at: '2026-12-01T00:00:00.000Z' };
    await project({ environment: { pendingServerState: [prior, other] } });
    s3.switches.refuse = (request) => request.startsWith('PUT ');

    await expect(SETTERS[3].write()).rejects.toThrow("so the old server's removal did not start");

    expect(local().environments[ENV].pendingServerState).toEqual(
      expect.arrayContaining([prior, other]),
    );
    expect(local().environments[ENV].pendingServerState).toHaveLength(2);
  });
});

describe('a bucket another machine changed meanwhile', () => {
  it('the setter rejects and names vibecarbon status, the file holds no journal, and the bucket keeps the other copy', async () => {
    await project();
    const theirs = Buffer.from(
      `${JSON.stringify({ rev: 40, environments: { [ENV]: { envName: ENV, status: 'deployed', region: 'nbg1' } } }, null, 2)}\n`,
    );
    s3.objects.set(OBJECT, theirs);

    await expect(SETTERS[0].write()).rejects.toThrow(
      `the state bucket ${BUCKET} holds changes this machine has not seen, so the promotion did ` +
        'not start. Nothing was changed. Run vibecarbon status to bring the two copies together, ' +
        'then run this again.',
    );

    expect(SETTERS[0].held(local())).toBeUndefined();
    expect(s3.objects.get(OBJECT)?.equals(theirs)).toBe(true);
    expect(s3.requests).toEqual([`GET ${OBJECT}`]);
  });
});
