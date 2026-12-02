import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePrimary } from '../../../src/lib/cli/resolve-primary.js';
import { readProjectConfigFile } from '../../../src/lib/config.js';
import { assertFailoverPreconditions } from '../../../src/lib/deploy/failover-guard.js';
import { RestoredDatabaseError, runComposeRestore } from '../../../src/restore.js';
import { createTempDir } from '../../_shared/temp-dir.js';

// The real config writers (journal, proof, fence marker) run in these tests
// against no project: point them at an empty dir, never the repo root, where
// they would take the real config lock.
const noProjectDir = createTempDir('vc-no-project-');
beforeEach(() => {
  vi.spyOn(process, 'cwd').mockReturnValue(noProjectDir);
});

// ---------------------------------------------------------------------------
// runComposeRestore() — compose-ha standby re-seed after a wal-g restore.
//
// A wal-g restore rewinds the primary to an earlier LSN. For a compose-ha
// deployment the standby is then AHEAD of the primary and cannot resume
// streaming, so runComposeRestore must re-seed it via configureStandbyReplication
// (a fresh pg_basebackup from the restored primary). For single-region compose
// there is no standby, so it must NOT be called.
//
// The SSH/side-effecting calls (restoreCompose, configureStandbyReplication)
// are injected via opts so the logic is unit-testable without a real server.
// ---------------------------------------------------------------------------

function makeSpinner() {
  return { start: vi.fn(), stop: vi.fn(), message: vi.fn() };
}

// The base run() resolved from the bucket's stop sentinels.
const BASE = {
  name: 'base_000000010000000000000002',
  timeline: 1,
  finishTime: new Date('2026-10-20T01:00:00Z'),
  sizeBytes: 4_290_228,
  uncompressedBytes: 23_439_374,
};

/** restoreCompose's 4th argument for BASE restored to `latest`. */
const restorePoint = () =>
  expect.objectContaining({
    backup: BASE.name,
    lineage: '7699032860122738725',
    target: 'latest',
    // Pinned to the lineage run() resolved (I1); the timeline line follows it.
    recoveryConf: expect.stringMatching(
      /export RESTORE_LINEAGE=7699032860122738725;[\s\S]*recovery_target_timeline = 'current'/,
    ),
    requiredBytes: BASE.uncompressedBytes,
    assertWritable: expect.any(Function),
  });

const baseArgs = {
  chosenSource: { kind: 's3' as const, name: 'latest' },
  base: BASE,
  // The lineage run() resolved (its archive folder holds BASE).
  lineage: '7699032860122738725',
  envName: 'prod',
  projectName: 'myapp',
  serverIp: '10.0.0.1', // primary (servers[0])
  sshKeyPath: '/tmp/key',
  // The post-reseed proof and the config writes (I2), inert by default.
  readStandbyState: async (ip: string) => ({
    inRecovery: ip !== '10.0.0.1',
    systemIdentifier: '7412345678901234567',
    receiverStatus: ip !== '10.0.0.1' ? 'streaming' : null,
  }),
  verifySleep: async () => {},
  markStandbyUnproven: () => {},
  markStandbyProven: () => {},
  assertWritable: async () => 'writable',
  pushBaseBackup: vi.fn(async () => ({ name: 'base_000000020000000000000004' })),
  // Every db container binds the live wal-g role directory.
  probeRoleBind: async () => true,
};

/** The pair's two stacks: 10.0.0.1 was born primary, 10.0.0.2 standby. */
const PAIR_SERVERS = [
  { name: 'myapp-prod-primary', stack: 'prod-primary', ip: '10.0.0.1' },
  { name: 'myapp-prod-standby', stack: 'prod-standby', ip: '10.0.0.2' },
];
/** The saved roles (resolvePair): the stack serving each, swapped after a failover. */
const pairHa = ({ swapped = false } = {}) =>
  swapped
    ? { primary: { stack: 'prod-standby' }, standby: { stack: 'prod-primary' } }
    : { primary: { stack: 'prod-primary' }, standby: { stack: 'prod-standby' } };
/** A compose-ha pair as a deploy saves it. */
const pairRecord = (opts: { swapped?: boolean } = {}) => ({
  servers: PAIR_SERVERS,
  ha: pairHa(opts),
});

// The restore target (serverIp) is the role primary resolvePrimary reads. A
// failover exchanges ha.primary and ha.standby and keeps servers[] order, so
// servers[0] is the retired node then, and an index-0 pick would target the
// wrong node and re-seed basebackup-from-self.
describe('restore target selection (role-aware)', () => {
  it('picks the role primary even when it is not servers[0] (post-failover)', () => {
    const envConfig = { deployMode: 'compose-ha', ...pairRecord({ swapped: true }) };
    expect(resolvePrimary(envConfig)?.ip).toBe('10.0.0.2');
  });

  it('is the only server on non-HA compose', () => {
    expect(resolvePrimary({ deployMode: 'compose', servers: [{ ip: '10.0.0.9' }] })?.ip).toBe(
      '10.0.0.9',
    );
  });
});

describe('runComposeRestore — compose-ha standby re-seed', () => {
  it('re-seeds the standby from the restored primary for deployMode compose-ha', async () => {
    const restoreCompose = vi.fn().mockResolvedValue(undefined);
    const configureStandbyReplication = vi.fn().mockResolvedValue(true);
    const s = makeSpinner();

    await runComposeRestore({
      ...baseArgs,
      s,
      envConfig: {
        deployMode: 'compose-ha',
        ...pairRecord(),
      },
      restoreCompose,
      configureStandbyReplication,
    });

    // Primary restored first.
    expect(restoreCompose).toHaveBeenCalledWith('10.0.0.1', '/tmp/key', 'myapp', restorePoint());
    // Standby re-seeded FROM the restored primary: (standbyIp, primaryIp, key,
    // name), dialing the primary's own tunnel address (its stack's, wgIpOf).
    expect(configureStandbyReplication).toHaveBeenCalledWith(
      '10.0.0.2',
      '10.0.0.1',
      '/tmp/key',
      'myapp',
      { primaryHost: '10.99.0.1' },
    );
  });

  it('does NOT re-seed for single-region compose (no standby)', async () => {
    const restoreCompose = vi.fn().mockResolvedValue(undefined);
    const configureStandbyReplication = vi.fn().mockResolvedValue(true);
    const s = makeSpinner();

    await runComposeRestore({
      ...baseArgs,
      s,
      envConfig: {
        deployMode: 'compose',
        servers: [{ ip: '10.0.0.1', role: 'primary' }],
      },
      restoreCompose,
      configureStandbyReplication,
    });

    expect(restoreCompose).toHaveBeenCalledOnce();
    expect(configureStandbyReplication).not.toHaveBeenCalled();
  });

  it('skips re-seed (and does not throw) when compose-ha config has no standby entry', async () => {
    const restoreCompose = vi.fn().mockResolvedValue(undefined);
    const configureStandbyReplication = vi.fn().mockResolvedValue(true);
    const s = makeSpinner();

    await runComposeRestore({
      ...baseArgs,
      s,
      envConfig: {
        deployMode: 'compose-ha',
        servers: [PAIR_SERVERS[0]],
        ha: { primary: { stack: 'prod-primary' } },
      },
      restoreCompose,
      configureStandbyReplication,
    });

    expect(restoreCompose).toHaveBeenCalledOnce();
    expect(configureStandbyReplication).not.toHaveBeenCalled();
  });

  // As on k8s-ha: the primary is restored and serving, but the standby holds
  // the old timeline, so the command fails. RestoredDatabaseError is what
  // run() takes as "restored, a step after it failed": it records the
  // lineage, names the cause and exits 1, never "Restore failed".
  it('fails the restore with RestoredDatabaseError when the standby re-seed throws (primary restored and serving)', async () => {
    const restoreCompose = vi.fn().mockResolvedValue(undefined);
    const configureStandbyReplication = vi
      .fn()
      .mockRejectedValue(new Error('pg_basebackup connection refused'));
    const success = vi.spyOn(p.log, 'success');

    const err = await runComposeRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: {
        deployMode: 'compose-ha',
        ...pairRecord(),
      },
      restoreCompose,
      configureStandbyReplication,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(RestoredDatabaseError);
    expect(err.causes).toHaveLength(1);
    expect(err.causes[0].message).toMatch(
      /^HA restore: the primary was restored and is serving, but re-seeding the standby FAILED: pg_basebackup connection refused\n/,
    );
    expect(err.causes[0].message).toContain('Run `vibecarbon deploy prod` to resync the standby.');
    expect(restoreCompose).toHaveBeenCalledOnce();
    expect(configureStandbyReplication).toHaveBeenCalledOnce();
    expect(success).not.toHaveBeenCalledWith('Restore completed successfully');
    success.mockRestore();
  });

  it('a failed push AND a failed re-seed: one error carries both, the push first', async () => {
    const pushFail = new Error(
      'promoted, but the first base backup on the new timeline failed: boom; run vibecarbon backup prod now',
    );
    const err = await runComposeRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: { deployMode: 'compose-ha', ...pairRecord() },
      restoreCompose: vi.fn().mockResolvedValue(undefined),
      configureStandbyReplication: vi.fn().mockRejectedValue(new Error('pg_basebackup: no route')),
      pushBaseBackup: vi.fn().mockRejectedValue(pushFail),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(RestoredDatabaseError);
    expect(err.causes).toHaveLength(2);
    expect(err.causes[0]).toBe(pushFail);
    expect(err.message).toContain('but 2 steps after it failed');
    expect(err.message).toContain('pg_basebackup: no route');
  });

  it('rejects a local-file source before touching the server', async () => {
    const restoreCompose = vi.fn().mockResolvedValue(undefined);
    const configureStandbyReplication = vi.fn().mockResolvedValue(true);
    const s = makeSpinner();

    await expect(
      runComposeRestore({
        ...baseArgs,
        chosenSource: { kind: 'local', path: './b.tar.gz', name: 'b.tar.gz' },
        s,
        envConfig: { deployMode: 'compose-ha', servers: [] },
        restoreCompose,
        configureStandbyReplication,
      }),
    ).rejects.toThrow(/wal-g-based/);

    expect(restoreCompose).not.toHaveBeenCalled();
    expect(configureStandbyReplication).not.toHaveBeenCalled();
  });

  it('never re-seeds a role-swapped env: it names the role-aware deploy instead', async () => {
    // After a compose failover the retired node carries role standby and is
    // frozen at the failover; rebuilding it by role is the deploy's reconverge
    // (compose/ha-role-swap.js), so restore leaves it to that.
    const restoreCompose = vi.fn().mockResolvedValue(undefined);
    const configureStandbyReplication = vi.fn().mockResolvedValue(true);
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    const s = makeSpinner();

    await runComposeRestore({
      ...baseArgs,
      serverIp: '10.0.0.2',
      s,
      envConfig: {
        deployMode: 'compose-ha',
        lastFailover: '2026-10-05T00:00:00.000Z',
        ...pairRecord({ swapped: true }),
      },
      restoreCompose,
      configureStandbyReplication,
    });

    expect(restoreCompose).toHaveBeenCalledWith('10.0.0.2', '/tmp/key', 'myapp', restorePoint());
    expect(configureStandbyReplication).not.toHaveBeenCalled();
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toMatch(/failed over/);
    expect(text).toContain('vibecarbon deploy prod');
    expect(text).toMatch(/rebuilds the standby/);
    expect(text).not.toContain('vibecarbon destroy');
    warn.mockRestore();
  });

  it('skips the re-seed when a failover came after the last deploy, even with the stacks back on their roles', async () => {
    // A reconverged pair failed over again: its stacks serve their birth
    // roles once more, so only lastFailover/deployedAt says it is swapped.
    const restoreCompose = vi.fn().mockResolvedValue(undefined);
    const configureStandbyReplication = vi.fn().mockResolvedValue(true);
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    const s = makeSpinner();

    await runComposeRestore({
      ...baseArgs,
      s,
      envConfig: {
        deployMode: 'compose-ha',
        deployedAt: '2026-10-01T00:00:00.000Z',
        lastFailover: '2026-10-05T00:00:00.000Z',
        ...pairRecord(),
      },
      restoreCompose,
      configureStandbyReplication,
    });

    expect(configureStandbyReplication).not.toHaveBeenCalled();
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toMatch(/failed over/);
    expect(text).toContain('vibecarbon deploy prod');
    expect(text).not.toContain('vibecarbon destroy');
    warn.mockRestore();
  });

  it('with a failover still in flight, refuses before touching the old primary (C2)', async () => {
    const restoreCompose = vi.fn().mockResolvedValue(undefined);
    const configureStandbyReplication = vi.fn().mockResolvedValue(true);
    await expect(
      runComposeRestore({
        ...baseArgs,
        s: makeSpinner(),
        envConfig: {
          deployMode: 'compose-ha',
          servers: PAIR_SERVERS,
          ha: { ...pairHa(), failoverInFlight: { id: 'j', target: 'standby' } },
        },
        restoreCompose,
        configureStandbyReplication,
      }),
    ).rejects.toThrow(
      /Refusing to restore "prod": a failover is still in flight.*vibecarbon failover prod -abort/,
    );
    // The fenced old primary is never rewound or restarted next to a standby
    // that may already be promoted.
    expect(restoreCompose).not.toHaveBeenCalled();
    expect(configureStandbyReplication).not.toHaveBeenCalled();
  });

  it('still re-seeds when the last deploy came after the last failover (reconverged)', async () => {
    const restoreCompose = vi.fn().mockResolvedValue(undefined);
    const configureStandbyReplication = vi.fn().mockResolvedValue(true);
    await runComposeRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: {
        deployMode: 'compose-ha',
        deployedAt: '2026-10-06T00:00:00.000Z',
        lastFailover: '2026-10-05T00:00:00.000Z',
        ...pairRecord(),
      },
      restoreCompose,
      configureStandbyReplication,
    });
    expect(configureStandbyReplication).toHaveBeenCalledOnce();
  });
});

describe('runComposeRestore: a standby not re-seeded and verified is marked unproven (I2)', () => {
  const pair = {
    deployMode: 'compose-ha',
    ...pairRecord(),
  };
  // Every reseed that is not proven fails the restore (RestoredDatabaseError);
  // `error` is what it threw, undefined when it resolved.
  const run = async (over: Record<string, unknown>) => {
    const markStandbyUnproven = vi.fn();
    const markStandbyProven = vi.fn();
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    const error = await runComposeRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: pair,
      restoreCompose: vi.fn().mockResolvedValue(undefined),
      configureStandbyReplication: vi.fn().mockResolvedValue(true),
      markStandbyUnproven,
      markStandbyProven,
      ...over,
    }).then(
      () => undefined,
      (e) => e,
    );
    warn.mockRestore();
    return { markStandbyUnproven, markStandbyProven, error };
  };

  it('a verified reseed records the identifier and stays proven', async () => {
    const { markStandbyUnproven, markStandbyProven, error } = await run({});
    expect(error).toBeUndefined();
    expect(markStandbyUnproven).not.toHaveBeenCalled();
    expect(markStandbyProven).toHaveBeenCalledWith({ environment: 'prod' }, '7412345678901234567');
  });

  it('a failed reseed marks it unproven and fails the restore', async () => {
    const { markStandbyUnproven, error } = await run({
      configureStandbyReplication: vi.fn().mockRejectedValue(new Error('basebackup failed')),
    });
    expect(markStandbyUnproven).toHaveBeenCalledWith({ environment: 'prod' });
    expect(error).toBeInstanceOf(RestoredDatabaseError);
  });

  it('a reseed that does not read back as a replica marks it unproven and fails the restore', async () => {
    const { markStandbyUnproven, markStandbyProven, error } = await run({
      readStandbyState: async () => ({ inRecovery: false, systemIdentifier: '1' }),
    });
    expect(markStandbyUnproven).toHaveBeenCalledOnce();
    expect(markStandbyProven).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(RestoredDatabaseError);
  });

  it('a standby in recovery but not streaming (startup, catchup) is not proven', async () => {
    for (const receiverStatus of ['startup', 'catchup']) {
      const { markStandbyUnproven, markStandbyProven } = await run({
        readStandbyState: async (ip: string) => ({
          inRecovery: ip !== '10.0.0.1',
          systemIdentifier: '7412345678901234567',
          receiverStatus: ip !== '10.0.0.1' ? receiverStatus : null,
        }),
      });
      expect(markStandbyProven).not.toHaveBeenCalled();
      expect(markStandbyUnproven).toHaveBeenCalledOnce();
    }
  });

  it('a standby holding a different database than the primary is not proven', async () => {
    const { markStandbyUnproven, markStandbyProven } = await run({
      readStandbyState: async (ip: string) => ({
        inRecovery: ip !== '10.0.0.1',
        systemIdentifier: ip === '10.0.0.1' ? '1' : '2',
        receiverStatus: ip !== '10.0.0.1' ? 'streaming' : null,
      }),
    });
    expect(markStandbyProven).not.toHaveBeenCalled();
    expect(markStandbyUnproven).toHaveBeenCalledOnce();
  });

  // Not a failure: a failed-over pair's standby is rebuilt by role, which is
  // the deploy's reconverge, and the restore says so.
  it('a skipped reseed (failed-over pair) marks it unproven, and the restore still succeeds', async () => {
    const { markStandbyUnproven, error } = await run({
      envConfig: {
        ...pair,
        deployedAt: '2026-10-01T00:00:00.000Z',
        lastFailover: '2026-10-05T00:00:00.000Z',
      },
    });
    expect(markStandbyUnproven).toHaveBeenCalledOnce();
    expect(error).toBeUndefined();
  });
});

// Final review M4: a backup taken under a stranded write fence carries
// default_transaction_read_only=on, so the restored primary must be proven
// writable (or lifted) before anything else.
// restoreCompose runs the proof (before it drops the previous cluster), so the
// injected restoreCompose calls the assertWritable it is handed.
describe('runComposeRestore: the restored primary is proven writable first (M4)', () => {
  it('right after the restore, before the standby reseed', async () => {
    const order: string[] = [];
    await runComposeRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: {
        deployMode: 'compose-ha',
        ...pairRecord(),
      },
      restoreCompose: vi.fn(async (_ip, _key, _project, point) => {
        order.push('restore');
        await point.assertWritable();
      }),
      configureStandbyReplication: vi.fn(async () => {
        order.push('reseed');
        return true;
      }),
      assertWritable: async () => {
        order.push('writable');
      },
    });
    expect(order).toEqual(['restore', 'writable', 'reseed']);
  });
});

describe('assertRestoredPrimaryWritable', () => {
  it('lifts a fence the backup carried, proving it off', async () => {
    const { assertRestoredPrimaryWritable } = await import('../../../src/restore.js');
    let setting = 'on';
    const sqls: string[] = [];
    const exec = vi.fn(async (sql: string) => {
      sqls.push(sql);
      if (sql.startsWith('ALTER SYSTEM RESET')) setting = 'off';
      if (sql.includes('current_setting')) return setting;
      return '';
    });
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    await assertRestoredPrimaryWritable({ environment: 'prod', envConfig: {}, exec });
    expect(sqls).toContain('ALTER SYSTEM RESET default_transaction_read_only');
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /restored database: the primary was write-fenced/,
    );
    warn.mockRestore();
  });

  it('a lift that fails throws with the manual fix', async () => {
    const { assertRestoredPrimaryWritable } = await import('../../../src/restore.js');
    const exec = vi.fn(async (sql: string) => {
      if (sql.startsWith('ALTER')) throw new Error('permission denied');
      return 'on';
    });
    await expect(
      assertRestoredPrimaryWritable({ environment: 'prod', envConfig: {}, exec }),
    ).rejects.toThrow(/write-fenced and could not be lifted/);
  });
});

describe('runComposeRestore: the first base on the restored timeline (H2b)', () => {
  const haEnv = {
    deployMode: 'compose-ha',
    backup: { retentionDays: 14 },
    ...pairRecord(),
  };

  it('pushes on the restored primary after restoreCompose (which retired .vc-prev), before the re-seed', async () => {
    const restoreCompose = vi.fn().mockResolvedValue(undefined);
    const configureStandbyReplication = vi.fn().mockResolvedValue(true);
    const pushBaseBackup = vi.fn(async () => ({ name: 'base_000000020000000000000004' }));
    await runComposeRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: haEnv,
      restoreCompose,
      configureStandbyReplication,
      pushBaseBackup,
    });
    expect(pushBaseBackup).toHaveBeenCalledWith({
      tier: 'compose',
      ip: '10.0.0.1',
      sshKeyPath: '/tmp/key',
      projectName: 'myapp',
      envName: 'prod',
      retain: 14,
    });
    expect(restoreCompose.mock.invocationCallOrder[0]).toBeLessThan(
      pushBaseBackup.mock.invocationCallOrder[0],
    );
    expect(pushBaseBackup.mock.invocationCallOrder[0]).toBeLessThan(
      configureStandbyReplication.mock.invocationCallOrder[0],
    );
  });

  it('a failed push still re-seeds the standby, then fails the restore with its message', async () => {
    const fail = new Error(
      'promoted, but the first base backup on the new timeline failed: boom; run vibecarbon backup prod now',
    );
    const configureStandbyReplication = vi.fn().mockResolvedValue(true);
    const success = vi.spyOn(p.log, 'success');
    await expect(
      runComposeRestore({
        ...baseArgs,
        s: makeSpinner(),
        envConfig: haEnv,
        restoreCompose: vi.fn().mockResolvedValue(undefined),
        configureStandbyReplication,
        pushBaseBackup: vi.fn().mockRejectedValue(fail),
      }),
    ).rejects.toBe(fail);
    expect(configureStandbyReplication).toHaveBeenCalled();
    expect(success).not.toHaveBeenCalledWith('Restore completed successfully');
    success.mockRestore();
  });

  it('a restore that fails never pushes', async () => {
    const pushBaseBackup = vi.fn();
    await expect(
      runComposeRestore({
        ...baseArgs,
        s: makeSpinner(),
        envConfig: haEnv,
        restoreCompose: vi.fn().mockRejectedValue(new Error('fetch failed')),
        configureStandbyReplication: vi.fn(),
        pushBaseBackup,
      }),
    ).rejects.toThrow('fetch failed');
    expect(pushBaseBackup).not.toHaveBeenCalled();
  });
});

describe('runComposeRestore: a db that predates the live wal-g role is refused before anything changes', () => {
  const haEnv = {
    deployMode: 'compose-ha',
    ...pairRecord(),
  };

  it('probes the primary and the standby bind; a missing one refuses before restoreCompose', async () => {
    for (const missing of ['10.0.0.1', '10.0.0.2']) {
      const probed: string[] = [];
      const restoreCompose = vi.fn();
      const configureStandbyReplication = vi.fn();
      await expect(
        runComposeRestore({
          ...baseArgs,
          s: makeSpinner(),
          envConfig: haEnv,
          restoreCompose,
          configureStandbyReplication,
          probeRoleBind: async ({ ip }: { ip: string }) => {
            probed.push(ip);
            return ip !== missing;
          },
        }),
      ).rejects.toThrow(
        new RegExp(
          `on ${missing.replaceAll('.', '\\.')} predates the live wal-g role[\\s\\S]*vibecarbon deploy prod`,
        ),
      );
      expect(restoreCompose).not.toHaveBeenCalled();
      expect(configureStandbyReplication).not.toHaveBeenCalled();
      expect(probed[0]).toBe('10.0.0.1');
    }
  });

  it('a container that cannot be inspected (null) is not refused', async () => {
    const restoreCompose = vi.fn().mockResolvedValue(undefined);
    await runComposeRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: haEnv,
      restoreCompose,
      configureStandbyReplication: vi.fn().mockResolvedValue(true),
      probeRoleBind: async () => null,
    });
    expect(restoreCompose).toHaveBeenCalledOnce();
  });

  it('single-region compose probes its one node', async () => {
    const probed: string[] = [];
    await runComposeRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: { deployMode: 'compose', servers: [{ ip: '10.0.0.1' }] },
      restoreCompose: vi.fn().mockResolvedValue(undefined),
      probeRoleBind: async ({ ip, projectName }: { ip: string; projectName: string }) => {
        probed.push(`${ip} ${projectName}`);
        return true;
      },
    });
    expect(probed).toEqual(['10.0.0.1 myapp']);
  });
});

// A verified restore clears the degraded flag an earlier unproven reseed set,
// through the real config writers against a real project file, and failover
// then allows the promote. A restore whose verify fails stays degraded.
describe('runComposeRestore: a verified HA restore clears the degraded flag', () => {
  let dir: string;
  const readEnv = () => readProjectConfigFile(dir).environments.prod;
  beforeEach(() => {
    dir = createTempDir('vc-proven-');
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({
        projectName: 'myapp',
        environments: {
          prod: {
            ...{ deployMode: 'compose-ha' },
            replication: 'degraded',
            degraded: true,
            ha: { ...{}, systemIdentifier: '7412345678901234567' },
          },
        },
      }),
    );
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const canFailOver = () =>
    assertFailoverPreconditions({
      envConfig: readEnv(),
      environment: 'prod',
      standbyState: { inRecovery: true, systemIdentifier: '7412345678901234567' },
      tier: 'compose-ha',
    });

  it('a restore whose reseed and streaming verify pass leaves the env proven; failover allows', async () => {
    expect(() => canFailOver()).toThrow(/replication is degraded/);
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    await runComposeRestore({
      ...baseArgs,
      markStandbyProven: undefined,
      markStandbyUnproven: undefined,
      recordSystemIdentifier: undefined,
      s: makeSpinner(),
      envConfig: {
        deployMode: 'compose-ha',
        ...pairRecord(),
      },
      restoreCompose: vi.fn().mockResolvedValue(undefined),
      configureStandbyReplication: vi.fn().mockResolvedValue(true),
    });
    warn.mockRestore();
    const env = readEnv();
    expect(env.degraded).toBe(false);
    expect(env.replication).toBe('streaming');
    expect(canFailOver()).toEqual({ mode: 'promote' });
  });

  it('a restore whose verify fails stays degraded, and fails', async () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    const restored = runComposeRestore({
      ...baseArgs,
      markStandbyProven: undefined,
      markStandbyUnproven: undefined,
      recordSystemIdentifier: undefined,
      s: makeSpinner(),
      envConfig: {
        deployMode: 'compose-ha',
        ...pairRecord(),
      },
      restoreCompose: vi.fn().mockResolvedValue(undefined),
      configureStandbyReplication: vi.fn().mockResolvedValue(true),
      readStandbyState: async (ip: string) => ({
        inRecovery: ip !== '10.0.0.1',
        systemIdentifier: '7412345678901234567',
        receiverStatus: ip !== '10.0.0.1' ? 'startup' : null,
      }),
    });
    await expect(restored).rejects.toBeInstanceOf(RestoredDatabaseError);
    warn.mockRestore();
    const env = readEnv();
    expect(env.degraded).toBe(true);
    expect(env.replication).toBe('degraded');
    expect(() => canFailOver()).toThrow(
      /replication is degraded|different database|nothing proves/,
    );
  });
});
