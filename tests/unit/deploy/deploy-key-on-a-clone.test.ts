/**
 * A clone of a deployed project, on a machine that never deployed it:
 * `.vibecarbon.json` from git (with `stateStore`), the storage keys, and no
 * `.vibecarbon/` folder, so no record of the servers and no deploy key.
 *
 * The deploy key check (deploy-key.js) reads the record: without one it took
 * the environment for new, made a key, and on DigitalOcean the up replaced
 * the server and its database with it. The state copy closes that: the CLI
 * reads the bucket's copy before the command runs (src/cli.js), so the record
 * is here when the deploy looks.
 *
 * Everything on that path is the shipped code: syncProjectState with the
 * storage keys from the environment, the Hetzner storage class and the AWS
 * SDK against a local object store, the two project files on disk, and
 * executeDeployment up to its key check. What stands in: the steps after the
 * check, each recorded, none of which may run. The same clone through the
 * spawned CLI, and the two cases where the bucket gives no record, are in
 * tests/integration/cli/_global/state-copy.test.ts.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startFakeS3 } from '../../_shared/fake-s3-server.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const upStackMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/lib/iac/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  upStack: upStackMock,
}));
// executeDeployment's first steps after the key check (as in
// deploy-key-refusal.test.ts): a first deploy stops at the preflight.
const entry = vi.hoisted(() => ({
  lift: vi.fn(async () => {}),
  preflight: vi.fn(() => {
    throw new Error('STOP_AT_PREFLIGHT');
  }),
}));
vi.mock('../../../src/lib/deploy/write-fence.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  liftStrandedWriteFence: entry.lift,
}));
vi.mock('../../../src/lib/deploy/preflight.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  checkDeployPrerequisites: entry.preflight,
  operatorCheckEnvs: () => [],
}));

const { executeDeployment } = await import('../../../src/lib/deploy/orchestrator.js');
// @ts-expect-error: JS module without types
const { DeployKeyMissingError } = await import('../../../src/lib/deploy/deploy-key.js');
const { loadProjectConfig, readStateFileBytes } = await import('../../../src/lib/config.js');
const { resolveEnvSeed } = await import('../../../src/lib/env-identity.js');
const { HetznerS3Provider } = await import('../../../src/lib/providers/hetzner-s3.js');
const { sshKeyPathFor } = await import('../../../src/lib/ssh.js');
const { syncProjectState } = await import('../../../src/lib/state-copy.js');

const PROJECT = 'testapp';
const ENV = 'prod';
const BUCKET = 'testapp-ab12cd-storage-pulumi-state';
const OBJECT = `${BUCKET}/vibecarbon/${PROJECT}/state.json`;

/** What the machine that deployed left in the bucket. */
const DEPLOYED = Buffer.from(
  `${JSON.stringify(
    {
      rev: 7,
      environments: {
        [ENV]: {
          envName: ENV,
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

const ENDPOINTS = HetznerS3Provider.ENDPOINTS as Record<string, string>;
const realEndpoint = ENDPOINTS.fsn1;
let s3: Awaited<ReturnType<typeof startFakeS3>>;
let dir = '';
let cwd: ReturnType<typeof vi.spyOn> | undefined;

beforeAll(async () => {
  s3 = await startFakeS3();
  ENDPOINTS.fsn1 = s3.endpoint;
});
afterAll(async () => {
  ENDPOINTS.fsn1 = realEndpoint;
  await s3.close();
});
beforeEach(() => {
  dir = createTempDir('deploy-key-clone-');
  writeFileSync(
    join(dir, '.vibecarbon.json'),
    `${JSON.stringify(
      {
        projectName: PROJECT,
        stateStore: { provider: 'hetzner', bucket: BUCKET, region: 'fsn1' },
      },
      null,
      2,
    )}\n`,
  );
  cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.stubEnv('HETZNER_ACCESS_KEY', 'ABCDEFGHIJ0123456789');
  vi.stubEnv('HETZNER_SECRET_KEY', 'x'.repeat(40));
  s3.objects.clear();
  s3.objects.set(OBJECT, DEPLOYED);
  s3.requests.length = 0;
  upStackMock.mockClear();
  for (const fn of Object.values(entry)) fn.mockClear();
});
afterEach(() => {
  cwd?.mockRestore();
  vi.unstubAllEnvs();
});

/** The deploy as `vibecarbon deploy prod` starts it, on what this machine's files say. */
function deploy() {
  const projectConfig = loadProjectConfig();
  const { envConfig } = resolveEnvSeed(projectConfig, ENV);
  return executeDeployment({}, {
    projectConfig,
    envConfig,
    environment: ENV,
    domain: 'prod.example.com',
    config: { environment: ENV, provider: 'hetzner', deployMode: 'compose' },
  } as never);
}

const keyMade = () =>
  existsSync(sshKeyPathFor(ENV, dir)) || existsSync(`${sshKeyPathFor(ENV, dir)}.pub`);

describe('a deploy on a clone with no .vibecarbon/ folder', () => {
  it('the record comes down first, and the deploy stops at the key check with nothing made', async () => {
    // What src/cli.js runs before the command.
    await syncProjectState(dir, { when: 'start', log: { info: () => {}, warn: () => {} } });
    expect(s3.requests).toEqual([`GET ${OBJECT}`]);
    expect(readStateFileBytes(dir)?.equals(DEPLOYED)).toBe(true);

    await expect(deploy()).rejects.toBeInstanceOf(DeployKeyMissingError);
    expect(entry.lift).not.toHaveBeenCalled();
    expect(entry.preflight).not.toHaveBeenCalled();
    expect(upStackMock).not.toHaveBeenCalled();
    expect(keyMade()).toBe(false);
  });

  it('without that read the same clone has no record, and the deploy goes on as a first deploy', async () => {
    await expect(deploy()).rejects.toThrow('STOP_AT_PREFLIGHT');
  });
});
