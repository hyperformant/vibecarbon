/**
 * Task 12 (pilot-light standby spec) — replication-lag visibility in
 * `vibecarbon status`.
 *
 * Spec rationale: "Insurance you cannot observe is not trustworthy; silent
 * lag growth is the main RPO risk of a minimal standby." Two read-only
 * views feed the single status line:
 *   - buildPrimaryLagQuery(): the PRIMARY's view (pg_stat_replication.state
 *     + replay_lag in seconds) — the normal, healthy signal.
 *   - buildStandbyReplayQuery(): the STANDBY's own self-view
 *     (pg_is_in_recovery + last replay age) — the view that matters
 *     precisely when the primary's view goes missing (a disconnected
 *     standby is invisible to pg_stat_replication).
 *
 * formatReplicationLagLine covers four cases: healthy streaming,
 * standby-side-only data (primary view unavailable), standby NOT in
 * recovery (red DR-not-guaranteed, checked first regardless of the primary
 * view), and both views unavailable.
 *
 * checkReplication (src/status.js) threads both rows through its existing
 * deps-injection pattern (sshKubectl, the cluster snapshots that name the db
 * pods, sshKeyPathFor, sshRun), so this stubs those instead of mocking the ssh.js module wholesale.
 */

import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { VC_COMPOSE } from '../../../src/lib/deploy/compose/command.js';
import {
  buildPrimaryLagQuery,
  buildStandbyReplayQuery,
  formatReplicationLagLine,
} from '../../../src/lib/deploy/replication.js';
import { checkReplication } from '../../../src/status.js';
import { dbPodSnapshots } from '../../_shared/cluster-snapshot.js';
import { withSshContract } from '../../_shared/ssh-contract.js';

describe('buildPrimaryLagQuery', () => {
  it('returns the exact SQL (state + replay_lag seconds, COALESCE to 0, single row)', () => {
    expect(buildPrimaryLagQuery()).toBe(
      'SELECT state, COALESCE(EXTRACT(EPOCH FROM replay_lag),0) FROM pg_stat_replication LIMIT 1',
    );
  });
});

describe('buildStandbyReplayQuery', () => {
  it('returns the exact SQL (pg_is_in_recovery + last replay lsn + seconds since last replay)', () => {
    expect(buildStandbyReplayQuery()).toBe(
      'SELECT pg_is_in_recovery(), pg_last_wal_replay_lsn(), ' +
        'COALESCE(EXTRACT(EPOCH FROM (now() - pg_last_xact_replay_timestamp())),0)',
    );
  });
});

describe('formatReplicationLagLine', () => {
  it('healthy streaming: formats the primary-observed lag in seconds', () => {
    expect(formatReplicationLagLine({ primaryRow: { state: 'streaming', lagSeconds: 0.4 } })).toBe(
      'Replication lag: 0.4s (streaming)',
    );
  });

  it('non-streaming state still reports (echoes the real state, e.g. catchup)', () => {
    expect(formatReplicationLagLine({ primaryRow: { state: 'catchup', lagSeconds: 3 } })).toBe(
      'Replication lag: 3.0s (catchup)',
    );
  });

  it('standby-side-only data: primary view unavailable, standby self-reports last replay age', () => {
    expect(
      formatReplicationLagLine({
        primaryRow: null,
        standbyRow: { inRecovery: true, lastWalReplayLsn: '0/3000060', secondsSinceReplay: 12 },
      }),
    ).toBe('Replication lag: unknown (primary view unavailable; standby last replay 12s ago)');
  });

  it('standby NOT in recovery: red DR-not-guaranteed warning, checked first even if primary looks healthy', () => {
    expect(
      formatReplicationLagLine({
        primaryRow: { state: 'streaming', lagSeconds: 0.1 },
        standbyRow: { inRecovery: false, lastWalReplayLsn: '0/3000060', secondsSinceReplay: 0 },
      }),
    ).toBe('Replication: standby not in recovery; DR NOT GUARANTEED');
  });

  it('standby NOT in recovery takes priority even with no primary view at all', () => {
    expect(
      formatReplicationLagLine({
        standbyRow: { inRecovery: false, lastWalReplayLsn: '', secondsSinceReplay: 0 },
      }),
    ).toBe('Replication: standby not in recovery; DR NOT GUARANTEED');
  });

  it('both unavailable: falls back to a plain unknown line, never throws', () => {
    expect(formatReplicationLagLine({})).toBe('Replication lag: unknown (no data available)');
    expect(formatReplicationLagLine({ primaryRow: null, standbyRow: null })).toBe(
      'Replication lag: unknown (no data available)',
    );
    expect(formatReplicationLagLine(undefined)).toBe(
      'Replication lag: unknown (no data available)',
    );
  });
});

describe('checkReplication — standby-side threading (k8s-HA)', () => {
  // existsSync(sshKeyPath) is a real fs check inside checkReplication (not
  // deps-overridable) — point it at this test file, which always exists.
  const FAKE_KEY_PATH = fileURLToPath(import.meta.url);
  const PRIMARY_IP = '10.1.2.2';
  const STANDBY_IP = '10.1.2.3';

  const k8sHaEnvConfig = () => ({
    deployMode: 'kubernetes',
    secondaryRegion: 'fsn1',
    ha: {
      enabled: true,
      primary: { masterIp: PRIMARY_IP, stack: 'prod-primary' },
      standby: { masterIp: STANDBY_IP, stack: 'prod-standby' } as Record<string, unknown>,
    },
    servers: [{ name: 'primary', stack: 'prod-primary', ip: PRIMARY_IP }],
  });

  function makeDeps({ primaryLagOut, standbyOut, byteLagOut = 'streaming|1024' }) {
    const snapshots = dbPodSnapshots((ip) => (ip === PRIMARY_IP ? 'primary-pod' : 'standby-pod'));
    const sshKubectl = vi.fn(async (ip, _key, argv) => {
      const sql = argv[argv.length - 1];
      if (ip === PRIMARY_IP) {
        return sql === buildPrimaryLagQuery() ? primaryLagOut : byteLagOut;
      }
      if (ip === STANDBY_IP && sql === buildStandbyReplayQuery()) return standbyOut;
      throw new Error(`unexpected sshKubectl call: ip=${ip} sql=${sql}`);
    });
    return {
      snapshots,
      sshKubectl,
      sshRun: withSshContract(vi.fn()),
      sshKeyPathFor: vi.fn(() => FAKE_KEY_PATH),
      timeoutMs: 5000,
    };
  }

  it('threads primaryRow + standbyRow into a healthy lagLine', async () => {
    const deps = makeDeps({ primaryLagOut: 'streaming|0.4', standbyOut: 't|0/3000060|0' });
    const result = await checkReplication('prod', k8sHaEnvConfig(), 'myproj', deps);
    expect(result.lagLine).toBe('Replication lag: 0.4s (streaming)');
    // The pre-existing byte-based streaming/DR path stays intact.
    expect(result.streaming).toBe(true);
    expect(result.lagBytes).toBe(1024);
    // Standby was actually queried (proves the standby-side query ran).
    expect(deps.sshKubectl).toHaveBeenCalledWith(
      STANDBY_IP,
      FAKE_KEY_PATH,
      expect.arrayContaining([buildStandbyReplayQuery()]),
      expect.anything(),
    );
  });

  it('surfaces the standby-not-in-recovery warning even when the primary still looks streaming', async () => {
    const deps = makeDeps({ primaryLagOut: 'streaming|0.1', standbyOut: 'f|0/3000060|999' });
    const result = await checkReplication('prod', k8sHaEnvConfig(), 'myproj', deps);
    expect(result.lagLine).toBe('Replication: standby not in recovery; DR NOT GUARANTEED');
  });

  it('falls back to the standby-only case when the primary query returns nothing', async () => {
    const deps = makeDeps({ primaryLagOut: '', standbyOut: 't|0/3000060|12' });
    const result = await checkReplication('prod', k8sHaEnvConfig(), 'myproj', deps);
    expect(result.lagLine).toBe(
      'Replication lag: unknown (primary view unavailable; standby last replay 12s ago)',
    );
  });

  it('never queries the standby when ha.standby.masterIp is unset (mid-deploy skeleton config)', async () => {
    const envConfig = k8sHaEnvConfig();
    delete envConfig.ha.standby;
    const deps = makeDeps({ primaryLagOut: 'streaming|0.5', standbyOut: 't|0/3000060|0' });
    const result = await checkReplication('prod', envConfig, 'myproj', deps);
    expect(result.lagLine).toBe('Replication lag: 0.5s (streaming)');
    expect(deps.sshKubectl).not.toHaveBeenCalledWith(
      STANDBY_IP,
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  // The snapshot read fine and holds no db pod: that is a finding (no
  // database to replicate from), not a read that failed.
  it('a primary cluster with no db pod is not streaming, a verdict rather than unreadable', async () => {
    const deps = {
      ...makeDeps({ primaryLagOut: '', standbyOut: '' }),
      snapshots: { get: vi.fn(async () => ({ nodes: [], pods: [], jobs: [] })) },
    };
    const result = await checkReplication('prod', k8sHaEnvConfig(), 'myproj', deps);
    expect(result).toMatchObject({
      streaming: false,
      state: 'no app=vibecarbon-db pod in namespace vibecarbon',
    });
    expect(result).not.toHaveProperty('error');
    expect(deps.sshKubectl).not.toHaveBeenCalled();
  });

  it('a failed snapshot leaves the row unreadable, with the reason', async () => {
    const deps = {
      ...makeDeps({ primaryLagOut: '', standbyOut: '' }),
      snapshots: {
        get: vi.fn(async () => {
          throw new Error('cluster snapshot failed: ssh timeout');
        }),
      },
    };
    const result = await checkReplication('prod', k8sHaEnvConfig(), 'myproj', deps);
    expect(result).toMatchObject({
      streaming: false,
      state: 'unknown',
      error: 'cluster snapshot failed: ssh timeout',
    });
    expect(deps.sshKubectl).not.toHaveBeenCalled();
  });
});

// compose-ha runs the same standby self-view, over SSH into the standby
// server's db container, the transport its primary queries use.
describe('checkReplication: the standby self-view on compose-ha', () => {
  const FAKE_KEY_PATH = fileURLToPath(import.meta.url);
  const PRIMARY_IP = '10.1.2.2';
  const STANDBY_IP = '10.1.2.3';

  /** The pair after a failover: the standby role is the stack born primary. */
  const composeHaEnvConfig = ({ swapped = false } = {}) => ({
    deployMode: 'compose-ha',
    secondaryRegion: 'fsn1',
    ha: {
      enabled: true,
      primary: { stack: swapped ? 'prod-standby' : 'prod-primary' },
      standby: { stack: swapped ? 'prod-primary' : 'prod-standby' },
    },
    servers: [
      { name: 'myproj-prod-primary', stack: 'prod-primary', ip: swapped ? STANDBY_IP : PRIMARY_IP },
      { name: 'myproj-prod-standby', stack: 'prod-standby', ip: swapped ? PRIMARY_IP : STANDBY_IP },
    ],
  });

  function makeDeps({
    primaryLagOut = 'streaming|0.7',
    standby = async () => 't|0/3000060|0',
  }: {
    primaryLagOut?: string;
    standby?: () => Promise<string>;
  }) {
    const sshRun = vi.fn(async (ip: string, _key: string, argv: string[]) => {
      const cmd = argv[argv.length - 1];
      if (ip === STANDBY_IP) {
        if (!cmd.includes(buildStandbyReplayQuery())) throw new Error(`unexpected: ${cmd}`);
        return standby();
      }
      if (cmd.includes(buildPrimaryLagQuery())) return primaryLagOut;
      return 'streaming|2048';
    });
    return {
      sshRun,
      deps: {
        sshRun: withSshContract(sshRun),
        sshKubectl: vi.fn(),
        snapshots: { get: vi.fn() },
        sshKeyPathFor: vi.fn(() => FAKE_KEY_PATH),
        timeoutMs: 5000,
      },
    };
  }

  it("queries the standby server's db container over SSH and threads its row", async () => {
    const { sshRun, deps } = makeDeps({ standby: async () => 't|0/3000060|0' });
    const result = await checkReplication('prod', composeHaEnvConfig(), 'myproj', deps);
    expect(result.standbyRow).toEqual({
      inRecovery: true,
      lastWalReplayLsn: '0/3000060',
      secondsSinceReplay: 0,
    });
    expect(result.lagLine).toBe('Replication lag: 0.7s (streaming)');
    const standbyCalls = sshRun.mock.calls.filter(([ip]) => ip === STANDBY_IP);
    expect(standbyCalls).toHaveLength(1);
    expect(standbyCalls[0][2][2]).toBe(
      `cd /opt/myproj && ${VC_COMPOSE} exec -T db psql -U postgres -d postgres -tAc "${buildStandbyReplayQuery()}"`,
    );
    expect(deps.sshKubectl).not.toHaveBeenCalled();
  });

  it('a standby that left recovery shows the DR warning, even with the primary streaming', async () => {
    const { deps } = makeDeps({ standby: async () => 'f|0/3000060|999' });
    const result = await checkReplication('prod', composeHaEnvConfig(), 'myproj', deps);
    expect(result.lagLine).toBe('Replication: standby not in recovery; DR NOT GUARANTEED');
  });

  it('a disconnected standby (no primary view) still reports its last replay', async () => {
    const { deps } = makeDeps({ primaryLagOut: '', standby: async () => 't|0/3000060|12' });
    const result = await checkReplication('prod', composeHaEnvConfig(), 'myproj', deps);
    expect(result.lagLine).toBe(
      'Replication lag: unknown (primary view unavailable; standby last replay 12s ago)',
    );
  });

  it('after a failover, the self-view reads the server serving the standby role', async () => {
    const { sshRun, deps } = makeDeps({});
    await checkReplication('prod', composeHaEnvConfig({ swapped: true }), 'myproj', deps);
    // resolvePair: the standby role is stack prod-primary, whose server is STANDBY_IP.
    expect(
      sshRun.mock.calls.filter(([, , argv]) => argv[2].includes(buildStandbyReplayQuery())),
    ).toEqual([[STANDBY_IP, FAKE_KEY_PATH, expect.anything(), expect.anything()]]);
  });

  it("an unreachable standby is a null row and never costs the primary's rows", async () => {
    const { deps } = makeDeps({
      standby: async () => {
        throw new Error('ssh: connect to host 10.1.2.3 port 22: Connection timed out');
      },
    });
    const result = await checkReplication('prod', composeHaEnvConfig(), 'myproj', deps);
    expect(result.standbyRow).toBeNull();
    expect(result.streaming).toBe(true);
    expect(result.lagLine).toBe('Replication lag: 0.7s (streaming)');
  });

  // Started beside the primary's queries, not after them: the primary's
  // first answer waits until the standby was asked, which a read queued
  // behind the primary's would never be.
  it("asks the standby before the primary's first query answers", async () => {
    let asked: () => void = () => {};
    const standbyAsked = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const sshRun = vi.fn(async (ip: string, _key: string, argv: string[]) => {
      if (ip === STANDBY_IP) {
        asked();
        return 't|0/3000060|0';
      }
      await standbyAsked;
      return argv[2].includes(buildPrimaryLagQuery()) ? 'streaming|0.7' : 'streaming|2048';
    });
    const result = await checkReplication('prod', composeHaEnvConfig(), 'myproj', {
      ...makeDeps({}).deps,
      sshRun: withSshContract(sshRun),
      timeoutMs: 1000,
    });
    expect(result.standbyRow).not.toBeNull();
    expect(result.lagLine).toBe('Replication lag: 0.7s (streaming)');
  });
});
