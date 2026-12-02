/**
 * One primary resolver (backup/restore integrity H4). After a failover the
 * persisted roles say which node is live; array order does not.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readProjectConfigFile } from '../../../src/lib/config.js';
import { createTempDir } from '../../_shared/temp-dir.js';

vi.mock('../../../src/lib/ssh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/ssh.js')>()),
  getPostgresPod: vi.fn(async () => 'db-0'),
  sshKubectl: vi.fn(),
}));

const { AmbiguousPrimaryError, resolvePair, resolvePrimary, serverRole } = await import(
  '../../../src/lib/cli/resolve-primary.js'
);
const { resolveEnvContext } = await import('../../../src/lib/cli/env-context.js');
const { swapHaRoles } = await import('../../../src/lib/deploy/failover-guard.js');

const A = '10.0.0.1';
const B = '10.0.0.9';

/** k8s-ha as its final save records it: the cluster records under ha, by role. */
const k8sHa = () => ({
  deployMode: 'kubernetes',
  region: 'nbg1',
  secondaryRegion: 'ash',
  ha: {
    enabled: true,
    primary: { masterIp: A, stack: 'prod-primary', region: 'nbg1' },
    standby: { masterIp: B, stack: 'prod-standby', region: 'ash' },
  },
  servers: [
    { name: 'primary', stack: 'prod-primary', ip: A, region: 'nbg1' },
    { name: 'standby', stack: 'prod-standby', ip: B, region: 'ash' },
  ],
});

/** compose-ha as its final save records it: each role names its stack. */
const composeHa = () => ({
  deployMode: 'compose-ha',
  region: 'nbg1',
  secondaryRegion: 'ash',
  ha: {
    enabled: true,
    failoverRegion: 'ash',
    primary: { stack: 'prod-primary' },
    standby: { stack: 'prod-standby' },
  },
  servers: [
    { name: 'app-prod-primary', stack: 'prod-primary', ip: A, region: 'nbg1' },
    { name: 'app-prod-standby', stack: 'prod-standby', ip: B, region: 'ash' },
  ],
});

describe('resolvePair', () => {
  it('compose-ha: each side is the servers[] entry of the stack its role names', () => {
    const env = composeHa();
    env.servers.reverse();
    const pair = resolvePair(env);
    expect(pair?.primary).toMatchObject({ role: 'primary', ip: A, name: 'app-prod-primary' });
    expect(pair?.primary?.entry).toBe(env.servers[1]);
    expect(pair?.standby).toMatchObject({ role: 'standby', ip: B, region: 'ash' });
  });

  it('after a swap the stacks serve the other roles; servers[] says nothing', () => {
    const env = composeHa();
    [env.ha.primary, env.ha.standby] = [env.ha.standby, env.ha.primary];
    expect(resolvePair(env)?.primary).toMatchObject({ ip: B, stack: 'prod-standby' });
    expect(resolvePair(env)?.standby).toMatchObject({ ip: A, stack: 'prod-primary' });
  });

  it('k8s-ha: the ip is the cluster master (masterIp), and the ha record wins over the entry', () => {
    const env = k8sHa();
    env.servers[0].ip = '10.9.9.9';
    env.servers[0].region = 'stale';
    const pair = resolvePair(env);
    expect(pair?.primary).toMatchObject({ ip: A, region: 'nbg1', entry: env.servers[0] });
  });

  it('a side saved before its stack (k8s-ha skeleton, early DNS save) reads as recorded, no entry', () => {
    const pair = resolvePair({ deployMode: 'kubernetes', ha: { primary: { masterIp: A } } });
    expect(pair?.primary).toEqual({ masterIp: A, role: 'primary', ip: A });
    expect(pair?.standby).toBeNull();
  });

  it('no side on record is null, not a throw', () => {
    expect(
      resolvePair({ deployMode: 'compose-ha', ha: { enabled: true }, servers: [] }),
    ).toBeNull();
    expect(resolvePair(undefined)).toBeNull();
  });

  it('both roles on one stack throw, naming the record to fix (a deploy cannot fix it)', () => {
    const env = composeHa();
    env.ha.standby.stack = 'prod-primary';
    expect(() => resolvePair(env, { env: 'prod' })).toThrow(AmbiguousPrimaryError);
    expect(() => resolvePair(env, { env: 'prod' })).toThrow(
      /^prod: ha\.primary and ha\.standby both name stack prod-primary.*Set ha\.primary\.stack and ha\.standby\.stack in \.vibecarbon\/state\.json/,
    );
  });
});

describe('serverRole', () => {
  it('an HA entry plays the role whose record names its stack', () => {
    const env = composeHa();
    expect(serverRole(env, env.servers[0])).toBe('primary');
    [env.ha.primary, env.ha.standby] = [env.ha.standby, env.ha.primary];
    expect(serverRole(env, env.servers[0])).toBe('standby');
  });

  it('a k8s single entry keeps its own role; a compose single entry has none', () => {
    expect(serverRole({ deployMode: 'kubernetes' }, { name: 'db', role: 'db' })).toBe('db');
    expect(serverRole({ deployMode: 'compose' }, { name: 'app-prod', ip: A })).toBeUndefined();
  });

  it('an entry whose stack no role names (a scaled replacement, mid-save) has no HA role', () => {
    const env = composeHa();
    expect(serverRole(env, { stack: 'prod-other', ip: A })).toBeUndefined();
  });
});

describe('resolvePrimary', () => {
  it('k8s-ha: ha.primary.masterIp', () => {
    expect(resolvePrimary(k8sHa())).toMatchObject({ ip: A, name: 'primary' });
  });

  it('compose-ha: the role primary, whatever the array order', () => {
    const env = composeHa();
    env.servers.reverse();
    expect(resolvePrimary(env)).toMatchObject({ ip: A, name: 'app-prod-primary' });
  });

  it('single-node modes: the only server, or the k8s master', () => {
    expect(
      resolvePrimary({ deployMode: 'compose', servers: [{ name: 'master', ip: A }] }),
    ).toMatchObject({
      ip: A,
      name: 'master',
    });
    expect(
      resolvePrimary({
        deployMode: 'kubernetes',
        servers: [
          { name: 'db', role: 'db', ip: B },
          { name: 'master', role: 'master', ip: A },
        ],
      }),
    ).toMatchObject({ ip: A, name: 'master' });
  });

  it('nothing deployed yet is null, not a throw', () => {
    expect(resolvePrimary({ deployMode: 'compose-ha', servers: [] })).toBeNull();
    expect(resolvePrimary({ deployMode: 'compose' })).toBeNull();
  });

  it('both roles on one stack throw', () => {
    const env = composeHa();
    env.ha.standby.stack = 'prod-primary';
    expect(() => resolvePrimary(env)).toThrow(AmbiguousPrimaryError);
    const k8s = k8sHa();
    k8s.ha.primary.stack = 'prod-standby';
    expect(() => resolvePrimary(k8s)).toThrow(AmbiguousPrimaryError);
  });

  it('an HA env with servers but no recorded primary throws, never reads servers[0]', () => {
    const env = composeHa();
    const { primary: _p, ...rest } = env.ha;
    expect(() => resolvePrimary({ ...env, ha: rest })).toThrow(AmbiguousPrimaryError);
    // Any sign of a pair holds the record to its roles.
    expect(() =>
      resolvePrimary({ deployMode: 'compose', secondaryRegion: 'ash', servers: env.servers }),
    ).toThrow(/no server is recorded as the primary/);
  });

  it('a recorded primary whose stack has no servers[] entry and no masterIp throws', () => {
    const env = composeHa();
    env.ha.primary.stack = 'prod-gone';
    expect(() => resolvePrimary(env)).toThrow(AmbiguousPrimaryError);
  });
});

describe('after a failover swap', () => {
  let dir: string;
  afterEach(() => {
    vi.restoreAllMocks();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const seed = (env: object) => {
    dir = createTempDir('vc-resolve-primary-');
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({ projectName: 'app', environments: { prod: env } }),
    );
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
  };
  const saved = () => readProjectConfigFile(dir).environments.prod;

  const ctx = (envConfig: object) =>
    resolveEnvContext({
      actionVerb: 'back up',
      envRequirement: 'name an environment',
      values: { env: 'prod' },
      positional: {},
      projectConfig: { projectName: 'app', environments: { prod: envConfig } },
      serverIp: 'primary',
    });

  for (const [tier, env] of [
    ['k8s-ha', k8sHa],
    ['compose-ha', composeHa],
  ] as const) {
    it(`${tier}: swapHaRoles promotes the standby in ha and the env context; servers[] untouched`, async () => {
      seed(env());
      swapHaRoles('prod');
      const after = saved();
      expect(resolvePrimary(after)?.ip).toBe(B);
      expect(resolvePair(after)?.standby?.ip).toBe(A);
      expect((await ctx(after)).serverIp).toBe(B);
      expect(after.servers).toEqual(env().servers);
    });
  }
});
