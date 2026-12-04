import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
/**
 * Finding #2: runK8sRestore performs a first-class VERIFIED standby re-seed for
 * k8s-HA envs (replacing the old warn-and-point-to-`deploy` behavior).
 *
 * A wal-g restore rewinds the PRIMARY cluster to an earlier LSN. The standby is
 * a SEPARATE cluster (deployed restore:null) that now has WAL ahead of the
 * primary and cannot resume streaming. runK8sRestore must:
 *   - re-seed the standby from the restored primary via the SHARED reseed
 *     primitive (injected here so no real cluster is needed),
 *   - verify streaming, and
 *   - FAIL LOUDLY (throw) if the re-seed can't complete — never silently leave a
 *     diverged standby.
 *
 * ssh.js is mocked so the S3-restore steps (marker, scale, rollout, verify) are
 * inert no-ops; the reseed + verify closures are injected.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readProjectConfigFile } from '../../../src/lib/config.js';
import { assertFailoverPreconditions } from '../../../src/lib/deploy/failover-guard.js';
import { createTempDir } from '../../_shared/temp-dir.js';

// The real config writers (journal, proof, fence marker) run in these tests
// against no project: point them at an empty dir, never the repo root, where
// they would take the real config lock.
const noProjectDir = createTempDir('vc-no-project-');
beforeEach(() => {
  vi.spyOn(process, 'cwd').mockReturnValue(noProjectDir);
});

// The db pod name (DB_POD in src/lib/deploy/db-workload.js), spelled out:
// vi.mock factories are hoisted above every import.
// The promotion poll reads pg_is_in_recovery(): report promoted.
const promotedKubectl = async (_ip: string, _key: string, argv: string[]) =>
  argv.join(' ').includes('pg_is_in_recovery') ? 'f' : '';
vi.mock('../../../src/lib/ssh.js', async () => {
  // The real argv contract (tests/_shared/ssh-contract.ts).
  const { contractSshRun } = await import('../../_shared/ssh-contract.js');
  return {
    getPostgresPod: vi.fn().mockResolvedValue('db-0'),
    sshKubectl: vi.fn(promotedKubectl),
    sshRun: vi.fn(contractSshRun()),
    sshKeyPathFor: vi.fn(),
  };
});

const { runK8sRestore, RestoredDatabaseError } = await import('../../../src/restore.js');
const { DbGuardMissingError, ReseedStageBusyError } = await import(
  '../../../src/lib/deploy/replication.js'
);
const ssh = await import('../../../src/lib/ssh.js');

function makeSpinner() {
  return { start: vi.fn(), stop: vi.fn(), message: vi.fn() };
}

// k8s-HA env: identifyServers reads ha.primary/ha.standby (masterIp + dbIp
// + the persisted dbPrivateIp — the local WireGuard-relay endpoint).
const haEnvConfig = {
  deployMode: 'kubernetes',
  region: 'hel1',
  secondaryRegion: 'nbg1',
  ha: {
    enabled: true,
    primary: {
      masterIp: '10.0.1.1',
      dbIp: '10.0.1.9',
      dbPrivateIp: '10.0.1.2',
      region: 'hel1',
    },
    standby: {
      masterIp: '10.0.2.1',
      dbIp: '10.0.2.9',
      dbPrivateIp: '10.0.1.2',
      region: 'nbg1',
    },
  },
};

const baseArgs = {
  chosenSource: { kind: 's3' as const, name: 'latest' },
  // The base run() resolved from the bucket's stop sentinels.
  base: {
    name: 'base_000000010000000000000002',
    timeline: 1,
    finishTime: new Date('2026-10-20T01:00:00Z'),
    sizeBytes: 4_290_228,
    uncompressedBytes: 23_439_374,
  },
  lineage: '7699032860122738725',
  readFreeBytes: async () => 100 * 1024 ** 3,
  assertWritable: async () => 'writable' as const,
  envName: 'prod',
  serverIp: '10.0.1.1', // restored primary master
  sshKeyPath: '/tmp/key',
  pushBaseBackup: vi.fn(async () => ({ name: 'base_000000020000000000000004' })),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('runK8sRestore: a failover in flight (C2)', () => {
  it('refuses before the restore marker, the db bounce or the standby reseed', async () => {
    const reseedStandbyFromPrimary = vi.fn().mockResolvedValue('reseeded');
    await expect(
      runK8sRestore({
        ...baseArgs,
        s: makeSpinner(),
        envConfig: {
          ...haEnvConfig,
          ha: { ...haEnvConfig.ha, failoverInFlight: { id: 'j', target: 'standby' } },
        },
        ensureReplicationSlot: vi.fn().mockResolvedValue(undefined),
        reseedStandbyFromPrimary,
      }),
    ).rejects.toThrow(
      /Refusing to restore "prod": a failover is still in flight.*vibecarbon failover prod -abort/,
    );
    // The standby may be the promoted primary: nothing touches either side.
    expect(ssh.sshKubectl).not.toHaveBeenCalled();
    expect(reseedStandbyFromPrimary).not.toHaveBeenCalled();
  });
});

describe('runK8sRestore — k8s-HA standby re-seed', () => {
  it.each([
    ['a small backup keeps the 600 s floor', 4_290_228, 600, 600],
    ['a 50 GiB backup gets more than the floor', 50 * 1024 ** 3, 601, Number.POSITIVE_INFINITY],
  ])(
    'the db rollout-status bound scales with the backup, the client cap 30 s above it: %s',
    async (_label, sizeBytes, minS, maxS) => {
      await runK8sRestore({
        ...baseArgs,
        base: { ...baseArgs.base, sizeBytes },
        s: makeSpinner(),
        envConfig: haEnvConfig,
        ensureReplicationSlot: vi.fn().mockResolvedValue(undefined),
        reseedStandbyFromPrimary: vi.fn().mockResolvedValue('reseeded'),
        readReplicationState: vi.fn().mockResolvedValue('streaming'),
      });

      const call = (ssh.sshKubectl as ReturnType<typeof vi.fn>).mock.calls.find(
        ([, , argv]) =>
          (argv as string[]).includes('status') &&
          (argv as string[]).join(' ').includes('statefulset/'),
      );
      const argv = call?.[2] as string[];
      const kubectlS = Number(
        argv.find((a) => a.startsWith('--timeout='))?.match(/^--timeout=(\d+)s$/)?.[1],
      );
      expect(kubectlS).toBeGreaterThanOrEqual(minS);
      expect(kubectlS).toBeLessThanOrEqual(maxS);
      expect(call?.[3]).toMatchObject({ timeout: (kubectlS + 30) * 1000 });
    },
  );

  it('recreates the replication slot, re-seeds the standby, and verifies streaming', async () => {
    const ensureReplicationSlot = vi.fn().mockResolvedValue(undefined);
    const reseedStandbyFromPrimary = vi.fn().mockResolvedValue('reseeded');
    const readReplicationState = vi.fn().mockResolvedValue('streaming');
    const s = makeSpinner();

    await expect(
      runK8sRestore({
        ...baseArgs,
        s,
        envConfig: haEnvConfig,
        ensureReplicationSlot,
        reseedStandbyFromPrimary,
        readReplicationState,
      }),
    ).resolves.toBeUndefined();

    // The wal-g restore wiped pg_replslot on the primary — the persistent slot
    // MUST be recreated on the restored PRIMARY master BEFORE the re-seed, since
    // the reseeded standby STREAMS through it post-swap (primary_slot_name). The
    // basebackup itself now uses a temp slot, but streaming still needs this one.
    expect(ensureReplicationSlot).toHaveBeenCalledWith('10.0.1.1', '/tmp/key');
    expect(ensureReplicationSlot.mock.invocationCallOrder[0]).toBeLessThan(
      reseedStandbyFromPrimary.mock.invocationCallOrder[0],
    );

    // Re-seed targets the STANDBY master IP with the standby node addresses:
    // public IP for the node-side PGDATA swap, private IP for the local
    // WireGuard relay the basebackup + conninfo dial (deploy-time transport —
    // no direct primary dial).
    expect(reseedStandbyFromPrimary).toHaveBeenCalledWith('10.0.2.1', '/tmp/key', {
      standbyDbIp: '10.0.2.9',
      standbyDbPrivateIp: '10.0.1.2',
      // The source primary and the env whose fresh config must still name both.
      primaryIp: '10.0.1.1',
      envName: 'prod',
      // The restored primary's lineage is what the standby now holds: record it.
      onSeeded: expect.any(Function),
      // The env's provider's permanent volume attach refusals, for the standby
      // db's wait (watchDbAttach); this env names none, so Hetzner's: none.
      attachRefusals: { provider: 'Hetzner Cloud', permanent: [] },
    });
    // Verify reads pg_stat_replication on the PRIMARY master.
    expect(readReplicationState).toHaveBeenCalledWith('10.0.1.1', '/tmp/key');
  });

  it('fails loudly when slot recreation fails (re-seed never attempted)', async () => {
    const ensureReplicationSlot = vi.fn().mockRejectedValue(new Error('psql: connection refused'));
    const reseedStandbyFromPrimary = vi.fn();
    const readReplicationState = vi.fn();
    const s = makeSpinner();

    await expect(
      runK8sRestore({
        ...baseArgs,
        s,
        envConfig: haEnvConfig,
        ensureReplicationSlot,
        reseedStandbyFromPrimary,
        readReplicationState,
      }),
    ).rejects.toThrow(/recreating the replication slot\s+FAILED/i);
    expect(reseedStandbyFromPrimary).not.toHaveBeenCalled();
  });

  it('throws (fails loudly) when the standby re-seed throws', async () => {
    const reseedStandbyFromPrimary = vi
      .fn()
      .mockRejectedValue(new Error('pg_basebackup connection refused'));
    const readReplicationState = vi.fn();
    const s = makeSpinner();

    await expect(
      runK8sRestore({
        ...baseArgs,
        s,
        envConfig: haEnvConfig,
        reseedStandbyFromPrimary,
        readReplicationState,
      }),
    ).rejects.toThrow(/re-seeding the standby FAILED|DIVERGED timeline/i);
    expect(readReplicationState).not.toHaveBeenCalled();
  });

  // The restore itself succeeded, so run() must record its lineage and exit
  // 1 without "Restore failed": the error compose-ha's reseed throws too.
  it('a re-seed failure alone is a RestoredDatabaseError carrying it', async () => {
    const err = await runK8sRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: haEnvConfig,
      reseedStandbyFromPrimary: vi.fn().mockRejectedValue(new Error('pg_basebackup: no route')),
      readReplicationState: vi.fn(),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(RestoredDatabaseError);
    expect(err.causes).toHaveLength(1);
    expect(err.causes[0].message).toMatch(/re-seeding the standby FAILED: pg_basebackup: no route/);
    expect(err.message).toContain('but a step after it failed');
  });

  it('throws when the re-seed is skipped (primary unreachable from standby)', async () => {
    const reseedStandbyFromPrimary = vi.fn().mockResolvedValue('skipped');
    const readReplicationState = vi.fn();
    const s = makeSpinner();

    await expect(
      runK8sRestore({
        ...baseArgs,
        s,
        envConfig: haEnvConfig,
        reseedStandbyFromPrimary,
        readReplicationState,
      }),
    ).rejects.toThrow(/could NOT reach the restored primary/i);
  });

  it('throws when the re-seed succeeds but streaming is never confirmed', async () => {
    const reseedStandbyFromPrimary = vi.fn().mockResolvedValue('reseeded');
    const readReplicationState = vi.fn().mockResolvedValue('catchup');
    const s = makeSpinner();

    await expect(
      runK8sRestore({
        ...baseArgs,
        s,
        envConfig: haEnvConfig,
        reseedStandbyFromPrimary,
        readReplicationState,
        verifySleep: () => Promise.resolve(), // don't wait on real timers
      }),
    ).rejects.toThrow(/streaming replication is NOT confirmed/i);
  });

  it('fails loudly (no masterIp fallback) when the standby database node IP is missing', async () => {
    const reseedStandbyFromPrimary = vi.fn();
    const readReplicationState = vi.fn();
    const s = makeSpinner();

    const noStandbyDb = {
      ...haEnvConfig,
      ha: {
        ...haEnvConfig.ha,
        standby: { masterIp: '10.0.2.1', region: 'nbg1' }, // dbIp missing
      },
    };

    // The node-side PGDATA swap targets the standby DATABASE node; falling back
    // to the master would swap on the wrong filesystem — must refuse instead.
    await expect(
      runK8sRestore({
        ...baseArgs,
        s,
        envConfig: noStandbyDb,
        reseedStandbyFromPrimary,
        readReplicationState,
      }),
    ).rejects.toThrow(/could NOT be\s+re-seeded|DIVERGED timeline/i);
    expect(reseedStandbyFromPrimary).not.toHaveBeenCalled();
  });

  it('does NOT re-seed for a single-region (non-HA) k8s env', async () => {
    const reseedStandbyFromPrimary = vi.fn();
    const readReplicationState = vi.fn();
    const s = makeSpinner();

    await expect(
      runK8sRestore({
        ...baseArgs,
        s,
        envConfig: { deployMode: 'kubernetes', servers: [{ ip: '10.0.1.1', role: 'master' }] },
        reseedStandbyFromPrimary,
        readReplicationState,
      }),
    ).resolves.toBeUndefined();

    expect(reseedStandbyFromPrimary).not.toHaveBeenCalled();
  });
});

describe('runK8sRestore — planner statistics', () => {
  it('runs ANALYZE in the db pod after postgres is ready and before the app scales back up', async () => {
    // Same reasoning as the compose path (compose-restore-analyze.test.ts):
    // a base backup carries no statistics, so n_live_tup reads 0 everywhere
    // until autovacuum runs — indistinguishable from data loss to whoever
    // verifies the restore.
    const s = makeSpinner();
    await runK8sRestore({
      ...baseArgs,
      s,
      envConfig: { deployMode: 'kubernetes' },
    });
    const calls = (ssh.sshKubectl as ReturnType<typeof vi.fn>).mock.calls.map(([, , argv]) =>
      (argv as string[]).join(' '),
    );
    const analyzeIdx = calls.findIndex((c) => /exec .*psql.* ANALYZE/.test(c));
    const readyIdx = calls.findIndex((c) => c.includes('pg_isready'));
    const scaleUpIdx = calls.findIndex((c) => /patch deployment\/app .*"replicas":[1-9]/.test(c));
    expect(analyzeIdx, `no ANALYZE in:\n${calls.join('\n')}`).toBeGreaterThan(-1);
    expect(analyzeIdx).toBeGreaterThan(readyIdx);
    if (scaleUpIdx > -1) expect(analyzeIdx).toBeLessThan(scaleUpIdx);
  });
});

describe('runK8sRestore: a standby not re-seeded and verified is marked unproven (I2)', () => {
  const run = async (over: Record<string, unknown>) => {
    const markStandbyUnproven = vi.fn();
    const outcome = runK8sRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: haEnvConfig,
      ensureReplicationSlot: vi.fn().mockResolvedValue(undefined),
      reseedStandbyFromPrimary: vi.fn().mockResolvedValue('reseeded'),
      readReplicationState: vi.fn().mockResolvedValue('streaming'),
      verifySleep: async () => {},
      markStandbyUnproven,
      recordSystemIdentifier: vi.fn(),
      ...over,
    });
    return { outcome, markStandbyUnproven };
  };

  it('a verified reseed leaves the proof alone', async () => {
    const { outcome, markStandbyUnproven } = await run({});
    await outcome;
    expect(markStandbyUnproven).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the slot recreate fails',
      { ensureReplicationSlot: vi.fn().mockRejectedValue(new Error('x')) },
    ],
    ['the reseed fails', { reseedStandbyFromPrimary: vi.fn().mockRejectedValue(new Error('x')) }],
    ['the reseed is skipped', { reseedStandbyFromPrimary: vi.fn().mockResolvedValue('skipped') }],
    ['streaming is never confirmed', { readReplicationState: vi.fn().mockResolvedValue('') }],
    [
      'the standby cannot be resolved',
      {
        envConfig: { ...haEnvConfig, ha: { ...haEnvConfig.ha, standby: { masterIp: '10.0.2.1' } } },
      },
    ],
  ])('%s: throws, marked unproven first', async (_name, over) => {
    const { outcome, markStandbyUnproven } = await run(over);
    await expect(outcome).rejects.toThrow(/HA restore/);
    expect(markStandbyUnproven).toHaveBeenCalledWith({ environment: 'prod' });
  });
});

describe('markStandbyUnproven', () => {
  it('sets replication degraded and drops the recorded identifier, keeping the rest', async () => {
    const { rmSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { markStandbyUnproven } = await import('../../../src/lib/deploy/failover-guard.js');
    const dir = createTempDir('vc-unproven-');
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({
        projectName: 'myapp',
        environments: {
          prod: { replication: 'streaming', ha: { enabled: true, systemIdentifier: '7' } },
        },
      }),
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      markStandbyUnproven({ environment: 'prod' });
      const env = readProjectConfigFile(dir).environments.prod;
      expect(env).toEqual({ replication: 'degraded', degraded: true, ha: { enabled: true } });
    } finally {
      cwd.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runK8sRestore: the restored primary is proven writable before the app returns (M4)', () => {
  it('after the db is back, before the app is scaled up', async () => {
    const order: string[] = [];
    vi.mocked(ssh.sshKubectl).mockImplementation(
      async (_ip: string, _k: string, argv: string[]) => {
        if (
          argv.includes('deployment/app') &&
          argv.some((a) => /^\{"spec":\{"replicas":[1-9]\d*\}\}$/.test(a))
        ) {
          order.push('scaleUp');
        }
        return promotedKubectl(_ip, _k, argv);
      },
    );
    await runK8sRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: { deployMode: 'kubernetes' },
      assertWritable: async () => {
        order.push('writable');
        return 'writable' as const;
      },
    });
    expect(order[0]).toBe('writable');
    expect(order).toContain('scaleUp');
  });
});

describe('runK8sRestore: the first base on the restored timeline (H2b)', () => {
  it('pushes on the restored primary before the standby re-seed', async () => {
    const reseedStandbyFromPrimary = vi.fn().mockResolvedValue('reseeded');
    await runK8sRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: haEnvConfig,
      ensureReplicationSlot: vi.fn().mockResolvedValue(undefined),
      reseedStandbyFromPrimary,
      readReplicationState: vi.fn().mockResolvedValue('streaming'),
      verifySleep: async () => {},
    });
    expect(baseArgs.pushBaseBackup).toHaveBeenCalledWith(
      expect.objectContaining({ tier: 'k8s', ip: '10.0.1.1', envName: 'prod' }),
    );
    expect(baseArgs.pushBaseBackup.mock.invocationCallOrder[0]).toBeLessThan(
      reseedStandbyFromPrimary.mock.invocationCallOrder[0],
    );
  });

  it('a failed push still re-seeds the standby, then fails the restore with its message', async () => {
    const fail = new Error(
      'promoted, but the first base backup on the new timeline failed: boom; run vibecarbon backup prod now',
    );
    const reseedStandbyFromPrimary = vi.fn().mockResolvedValue('reseeded');
    const markStandbyUnproven = vi.fn();
    await expect(
      runK8sRestore({
        ...baseArgs,
        s: makeSpinner(),
        envConfig: haEnvConfig,
        pushBaseBackup: vi.fn().mockRejectedValue(fail),
        ensureReplicationSlot: vi.fn().mockResolvedValue(undefined),
        reseedStandbyFromPrimary,
        readReplicationState: vi.fn().mockResolvedValue('streaming'),
        markStandbyUnproven,
        verifySleep: async () => {},
      }),
    ).rejects.toBe(fail);
    expect(reseedStandbyFromPrimary).toHaveBeenCalled();
    // The standby re-seeded and streams: only the base is missing.
    expect(markStandbyUnproven).not.toHaveBeenCalled();
  });

  it('a failed push AND a failed re-seed: one error carries both (the restore itself succeeded)', async () => {
    const pushFail = new Error(
      'promoted, but the first base backup on the new timeline failed: boom; run vibecarbon backup prod now',
    );
    const markStandbyUnproven = vi.fn();
    const err = await runK8sRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: haEnvConfig,
      pushBaseBackup: vi.fn().mockRejectedValue(pushFail),
      ensureReplicationSlot: vi.fn().mockResolvedValue(undefined),
      reseedStandbyFromPrimary: vi.fn().mockRejectedValue(new Error('pg_basebackup: no route')),
      markStandbyUnproven,
      verifySleep: async () => {},
    }).catch((e) => e);
    expect(err).toBeInstanceOf(RestoredDatabaseError);
    expect(err.causes).toHaveLength(2);
    expect(err.causes[0]).toBe(pushFail);
    expect(err.message).toContain('the first base backup on the new timeline failed: boom');
    expect(err.message).toContain('pg_basebackup: no route');
    expect(markStandbyUnproven).toHaveBeenCalled();
  });
});

describe('runK8sRestore: the db bounce runs under the stale-attachment watch', () => {
  it('a restore whose db re-attach goes stale fails early, naming the volume', async () => {
    // `rollout restart statefulset/db` re-attaches the db volume on the same
    // node (docs/mitigations.yml do-csi-stale-volumeattachment). The wait must
    // stop on the signature instead of sitting out the whole restore budget.
    const vol = 'pvc-restore-1';
    vi.mocked(ssh.sshKubectl).mockImplementation((async (
      _ip: string,
      _key: string,
      argv: string[],
      opts: { signal?: AbortSignal } = {},
    ) => {
      const cmd = argv.join(' ');
      if (cmd.includes('rollout status statefulset/db')) {
        return new Promise((_r, reject) =>
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        );
      }
      if (cmd.startsWith('get pod db-0') && cmd.includes('--request-timeout=20s')) {
        return JSON.stringify({ metadata: { name: 'db-0', uid: 'restored-uid' } });
      }
      if (cmd.includes('involvedObject.uid=restored-uid')) {
        return JSON.stringify({
          items: [
            {
              reason: 'FailedMount',
              message:
                `MountVolume.MountDevice failed for volume "${vol}" : formatting disk failed: ` +
                `mkfs.ext4 -F /dev/disk/by-id/scsi-0DO_Volume_${vol} does not exist and no size was specified`,
              count: 8,
              firstTimestamp: '2026-11-02T10:00:00Z',
              lastTimestamp: '2026-11-02T10:03:10Z',
            },
          ],
        });
      }
      return promotedKubectl(_ip, _key, argv);
    }) as never);
    await expect(
      runK8sRestore({
        ...baseArgs,
        s: makeSpinner(),
        envConfig: haEnvConfig,
        ensureReplicationSlot: vi.fn().mockResolvedValue(undefined),
        reseedStandbyFromPrimary: vi.fn().mockResolvedValue('reseeded'),
        readReplicationState: vi.fn().mockResolvedValue('streaming'),
        attachWatchPollMs: 1,
      }),
    ).rejects.toThrow(/pvc-restore-1[\s\S]*stale volume attachment/);
    vi.mocked(ssh.sshKubectl).mockImplementation(promotedKubectl as never);
  });
});

describe('runK8sRestore: the live db checks run before the primary is touched (D1, C11)', () => {
  const haRestoreArgs = () => ({
    ...baseArgs,
    s: makeSpinner(),
    envConfig: haEnvConfig,
    ensureReplicationSlot: vi.fn().mockResolvedValue(undefined),
    reseedStandbyFromPrimary: vi.fn().mockResolvedValue('reseeded'),
    readReplicationState: vi.fn().mockResolvedValue('streaming'),
  });

  it('D1/C11: a standby without in-place support is refused BEFORE the primary is touched', async () => {
    const setMarker = vi.fn();
    await expect(
      runK8sRestore({
        ...haRestoreArgs(),
        assertStandbyReseedCapable: async () => {
          throw new DbGuardMissingError('run `vibecarbon deploy prod` once');
        },
        setRestoreMarker: setMarker,
      }),
    ).rejects.toThrow(/vibecarbon deploy prod/);
    expect(setMarker).not.toHaveBeenCalled();
    // Reads only: no scale, no bounce, no patch.
    const argvs = (ssh.sshKubectl as ReturnType<typeof vi.fn>).mock.calls.map(([, , a]) =>
      (a as string[]).join(' '),
    );
    expect(argvs.every((a) => / get pod db-0 -o json$/.test(a))).toBe(true);
  });

  it('the check runs after the free-space check and targets the standby the config names', async () => {
    const steps: string[] = [];
    await runK8sRestore({
      ...haRestoreArgs(),
      readFreeBytes: async () => {
        steps.push('fits');
        return 100 * 1024 ** 3;
      },
      assertStandbyReseedCapable: async () => {
        steps.push('guard');
      },
      setRestoreMarker: async () => {
        steps.push('marker');
      },
    });
    expect(steps).toEqual(['fits', 'guard', 'marker']);
  });

  it('a standby guard that fails for another reason (unreachable) does not stop the primary restore', async () => {
    const setMarker = vi.fn();
    const reseed = vi.fn().mockResolvedValue('reseeded');
    await runK8sRestore({
      ...haRestoreArgs(),
      reseedStandbyFromPrimary: reseed,
      assertStandbyReseedCapable: async () => {
        throw new Error('ssh: connect to host 10.0.2.1 port 22: Connection refused');
      },
      setRestoreMarker: setMarker,
    });
    expect(setMarker).toHaveBeenCalledOnce();
  });

  it('a primary db pod without the wal-g role mount is refused before the marker (the compose twin probes the bind)', async () => {
    const setMarker = vi.fn();
    (ssh.sshKubectl as ReturnType<typeof vi.fn>).mockImplementation(
      async (_ip: string, _k: string, argv: string[]) =>
        argv.join(' ').includes('get pod db-0')
          ? JSON.stringify({
              spec: { containers: [{ name: 'db', volumeMounts: [{ mountPath: '/x' }] }] },
            })
          : '',
    );
    await expect(
      runK8sRestore({
        ...haRestoreArgs(),
        assertStandbyReseedCapable: async () => {},
        setRestoreMarker: setMarker,
      }),
    ).rejects.toThrow(/predates the live wal-g role[\s\S]*vibecarbon deploy prod/);
    expect(setMarker).not.toHaveBeenCalled();
    (ssh.sshKubectl as ReturnType<typeof vi.fn>).mockImplementation(promotedKubectl);
  });

  it('a single-region k8s env never runs the standby guard', async () => {
    const guard = vi.fn();
    await runK8sRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: { deployMode: 'kubernetes' },
      assertStandbyReseedCapable: guard,
      setRestoreMarker: vi.fn(),
    });
    expect(guard).not.toHaveBeenCalled();
  });

  it('the reseed gets the env name and the restored primary, so it re-reads its target from fresh config', async () => {
    const reseed = vi.fn().mockResolvedValue('reseeded');
    await runK8sRestore({
      ...haRestoreArgs(),
      reseedStandbyFromPrimary: reseed,
      assertStandbyReseedCapable: async () => {},
      setRestoreMarker: vi.fn(),
    });
    expect(reseed).toHaveBeenCalledWith(
      '10.0.2.1',
      '/tmp/key',
      expect.objectContaining({ envName: 'prod', primaryIp: '10.0.1.1' }),
    );
  });
});

describe('runK8sRestore: a busy reseed stage names the reseed command, never a re-restore', () => {
  it('says an earlier stage still runs, nothing on the standby moved, and to run `vibecarbon deploy <env>` once it finishes', async () => {
    const markUnproven = vi.fn();
    const err = await runK8sRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: haEnvConfig,
      ensureReplicationSlot: vi.fn().mockResolvedValue(undefined),
      reseedStandbyFromPrimary: vi
        .fn()
        .mockRejectedValue(
          new ReseedStageBusyError(
            'reseed refused: an earlier reseed stage is still running on the standby. Nothing was staged.',
          ),
        ),
      readReplicationState: vi.fn(),
      markStandbyUnproven: markUnproven,
      assertStandbyReseedCapable: async () => {},
      setRestoreMarker: vi.fn(),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/earlier reseed stage is still running/);
    expect(err.message).toContain('`vibecarbon deploy prod`');
    expect(err.message).toMatch(/do not rerun the restore/i);
    expect(err.message).not.toMatch(/DIVERGED/);
    expect(markUnproven).toHaveBeenCalled();
  });
});

// A verified restore clears the degraded flag an earlier unproven reseed set,
// through the real config writers against a real project file, and failover
// then allows the promote. A restore whose verify fails stays degraded.
describe('runK8sRestore: a verified HA restore clears the degraded flag', () => {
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
            ...haEnvConfig,
            replication: 'degraded',
            degraded: true,
            ha: { ...haEnvConfig.ha, systemIdentifier: '7412345678901234567' },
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
      tier: 'k8s-ha',
    });

  it('a restore whose reseed and streaming verify pass leaves the env proven; failover allows', async () => {
    expect(() => canFailOver()).toThrow(/replication is degraded/);
    const outcome = runK8sRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: haEnvConfig,
      ensureReplicationSlot: vi.fn().mockResolvedValue(undefined),
      reseedStandbyFromPrimary: vi.fn().mockResolvedValue('reseeded'),
      readReplicationState: vi.fn().mockResolvedValue('streaming'),
      verifySleep: async () => {},
      recordSystemIdentifier: vi.fn(),
    });
    await outcome;
    const env = readEnv();
    expect(env.degraded).toBe(false);
    expect(env.replication).toBe('streaming');
    expect(canFailOver()).toEqual({ mode: 'promote' });
  });

  it('a restore whose verify fails stays degraded', async () => {
    const outcome = runK8sRestore({
      ...baseArgs,
      s: makeSpinner(),
      envConfig: haEnvConfig,
      ensureReplicationSlot: vi.fn().mockResolvedValue(undefined),
      reseedStandbyFromPrimary: vi.fn().mockResolvedValue('reseeded'),
      readReplicationState: vi.fn().mockResolvedValue(''),
      verifySleep: async () => {},
      recordSystemIdentifier: vi.fn(),
    });
    await expect(outcome).rejects.toThrow(/HA restore/);
    const env = readEnv();
    expect(env.degraded).toBe(true);
    expect(env.replication).toBe('degraded');
    expect(() => canFailOver()).toThrow(
      /replication is degraded|different database|nothing proves/,
    );
  });
});
