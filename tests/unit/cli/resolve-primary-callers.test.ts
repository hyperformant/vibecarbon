/**
 * Callers of resolvePrimary that must not guess (backup/restore integrity H4,
 * fix round 1): destroy stays an escape hatch, diagnose follows the roles,
 * compose failover refuses two primaries, status names a failed check.
 */
import { describe, expect, it, vi } from 'vitest';
import { AmbiguousPrimaryError, resolvePrimary } from '../../../src/lib/cli/resolve-primary.js';
import { readRepoFile } from '../../_shared/source-files.js';

const { backupOfferIp, teardownPair } = await import('../../../src/destroy.js');
const { controlplaneIpOf } = await import('../../../src/diagnose.js');
const { rejectedChecks } = await import('../../../src/status.js');
const { composeFailoverAbortBackend, failoverComposeHA } = await import(
  '../../../src/lib/deploy/compose/ha.js'
);

const A = '10.0.0.1';
const B = '10.0.0.9';

const SERVERS = [
  { name: 'app-prod-primary', stack: 'prod-primary', ip: A },
  { name: 'app-prod-standby', stack: 'prod-standby', ip: B },
];

/** Both roles name one stack: no record says which node holds the live database. */
const twoPrimaries = () => ({
  deployMode: 'compose-ha',
  region: 'nbg1',
  secondaryRegion: 'ash',
  ha: { enabled: true, primary: { stack: 'prod-primary' }, standby: { stack: 'prod-primary' } },
  servers: SERVERS.map((sv) => ({ ...sv })),
});

/** A pair with its servers but no roles on record. */
const noRoles = () => ({ ...twoPrimaries(), ha: { enabled: true } });

const errorOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  return undefined;
};

describe('AmbiguousPrimaryError is actionable', () => {
  it('no recorded primary: names the env and the deploy remedy', () => {
    const err = errorOf(() => resolvePrimary(noRoles(), { env: 'prod' }));
    expect(err).toBeInstanceOf(AmbiguousPrimaryError);
    expect(err?.message).toMatch(/^prod: /);
    expect(err?.message).toMatch(/Run `vibecarbon deploy prod` to record the server roles\.$/);
  });

  it('both roles on one stack: names the record to fix, never a deploy', () => {
    const err = errorOf(() => resolvePrimary(twoPrimaries(), { env: 'prod' }));
    expect(err).toBeInstanceOf(AmbiguousPrimaryError);
    expect(err?.message).toMatch(/^prod: ha\.primary and ha\.standby both name stack prod-primary/);
    expect(err?.message).toMatch(/in \.vibecarbon\/state\.json to the stack serving each role/);
    expect(err?.message).not.toMatch(/vibecarbon deploy/);
  });

  it('returns the matched servers[] record as entry', () => {
    const env = { deployMode: 'compose', servers: [{ name: 'master', id: 7, ip: A }] };
    expect(resolvePrimary(env)?.entry).toBe(env.servers[0]);
  });

  it('a config known HA only by ha.failoverRegion is still held to the roles', () => {
    expect(() =>
      resolvePrimary({ ha: { failoverRegion: 'ash' }, servers: [{ ip: A }, { ip: B }] }),
    ).toThrow(AmbiguousPrimaryError);
  });
});

describe('destroy stays the escape hatch', () => {
  it('ambiguous roles skip the backup offer with the reason, and do not throw', () => {
    const warn = vi.fn();
    expect(backupOfferIp(twoPrimaries(), 'prod', warn)).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toMatch(/Skipping the pre-destroy backup offer.*prod/);
  });

  it('teardown reads both recorded sides even when the roles are ambiguous', () => {
    const env = twoPrimaries();
    expect(teardownPair(env)).toEqual({ primary: env.ha.primary, standby: env.ha.standby });
    env.ha.standby.stack = 'prod-standby';
    expect(teardownPair(env).standby).toMatchObject({ ip: B, role: 'standby' });
    expect(teardownPair({ deployMode: 'compose' })).toEqual({});
  });

  it('a resolvable primary is offered', () => {
    const env = twoPrimaries();
    env.ha.standby.stack = 'prod-standby';
    expect(backupOfferIp(env, 'prod', vi.fn())).toBe(A);
  });
});

describe('diagnose probes the role primary', () => {
  it('after a k8s-ha failover it picks the promoted master, not the server named primary', () => {
    const env = {
      deployMode: 'kubernetes',
      secondaryRegion: 'hel1',
      ha: {
        enabled: true,
        primary: { masterIp: B, stack: 'prod-standby' },
        standby: { masterIp: A, stack: 'prod-primary' },
      },
      servers: [
        { name: 'primary', stack: 'prod-primary', ip: A },
        { name: 'standby', stack: 'prod-standby', ip: B },
      ],
    };
    expect(controlplaneIpOf(env, 'prod')).toBe(B);
  });

  it('ambiguous roles skip the host probes instead of throwing', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(controlplaneIpOf(twoPrimaries(), 'prod')).toBeNull();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('compose failover refuses two primaries (not first-wins)', () => {
  it('the abort backend throws AmbiguousPrimaryError', () => {
    expect(() =>
      composeFailoverAbortBackend({
        envName: 'prod',
        envConfig: twoPrimaries(),
        projectName: 'app',
        sshKeyPath: '/nonexistent',
      }),
    ).toThrow(AmbiguousPrimaryError);
  });

  it('failoverComposeHA throws AmbiguousPrimaryError', async () => {
    await expect(
      failoverComposeHA(
        'prod',
        twoPrimaries(),
        { projectName: 'app' },
        { values: {} },
        { start() {}, stop() {} },
        { keyExists: () => true },
      ),
    ).rejects.toThrow(AmbiguousPrimaryError);
  });

  it('no roles on record keeps the names-deploy refusal wording', () => {
    expect(() =>
      composeFailoverAbortBackend({
        envName: 'prod',
        envConfig: noRoles(),
        projectName: 'app',
        sshKeyPath: '/nonexistent',
      }),
    ).toThrow(/Abort refused/);
  });
});

describe('status surfaces a rejected check', () => {
  it('names each failed check with its reason', () => {
    expect(
      rejectedChecks({
        replication: { status: 'rejected', reason: new AmbiguousPrimaryError('x.', 'prod') },
        containers: { status: 'fulfilled', value: null },
      }),
    ).toEqual({ replication: expect.stringMatching(/^prod: x\. Run `vibecarbon deploy prod`/) });
    expect(rejectedChecks({ replication: { status: 'fulfilled', value: null } })).toBeNull();
  });
});

describe('deploy cannot be blocked by the error it recommends', () => {
  it('the write-fence lift resolves the primary inside its try', () => {
    const src = readRepoFile('src/lib/deploy/orchestrator.js');
    const at = src.indexOf('const rolePrimary = rolePrimaryOf(envConfig, environment)');
    const gate = src.lastIndexOf('envConfig?.ha?.writeFence', at);
    const tryAt = src.lastIndexOf('try {', at);
    expect(gate).toBeGreaterThan(-1);
    expect(tryAt).toBeGreaterThan(gate);
  });
});
