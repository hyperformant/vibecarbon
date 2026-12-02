/**
 * Pilot-light failover: standby worker provisioning half (Task 9).
 *
 * `vibecarbon failover` on a pilot-light HA topology must first bring the
 * standby cluster's worker floor 0→N through the hardened IaC converge seam
 * (src/lib/iac/converge-cluster.js), wait for those nodes to register Ready,
 * then let the caller (Task 10) scale the app tier up. Provisioning is the
 * ONLY step in the failover that adds cloud capacity, so its failure handling
 * is load-bearing: ANY failure (converge throw OR workers never Ready) must
 * converge the standby back to 0 workers — leaving the still-serving PRIMARY
 * completely untouched — and abort with a distinct AbortProvisioningError so
 * the flow never proceeds to promote/scale/flip DNS onto half-provisioned
 * capacity.
 *
 * These tests drive the exported building blocks directly with injected deps
 * (`converge`, `kubectl`, `sleep`) so no Pulumi/SSH ever runs.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { k8sRoleKubectl } from '../helpers/k8s-role-kubectl.js';

// The first base backup on the new timeline has its own tests
// (tests/unit/walg/post-promote-backup-census.test.ts, the step-order census);
// here it lands.
vi.mock('../../../src/lib/walg/post-promote-backup.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  pushBaseBackupAfterPromote: vi.fn(async () => ({ name: 'base_000000020000000000000004' })),
}));

import {
  AbortProvisioningError,
  failoverHA,
  failoverRerunCommand,
  preflightPilotFailover,
  provisionStandbyCapacity,
  swapHaRoles,
  waitForWorkersReady,
} from '../../../src/failover.js';
import { readProjectConfigFile } from '../../../src/lib/config.js';
import { assertNoFailoverInFlight } from '../../../src/lib/deploy/failover-guard.js';
import { waitForStandbyCaughtUp } from '../../../src/lib/deploy/replication.js';
import { StateTracker } from '../../../src/lib/deploy/state.js';
import { ConvergeBuildError } from '../../../src/lib/iac/converge-cluster.js';
import { K3sTokenProbeError } from '../../../src/lib/iac/index.js';
import { ResizeStallError } from '../../../src/lib/iac/resize-stall.js';
import { StackHeldError } from '../../../src/lib/iac/stack-lock.js';
import { StateMigrationError, StateUndecryptableError } from '../../../src/lib/iac/state-error.js';
import { listedFlip, writtenFlip } from '../../_shared/dns-flip-fake.js';
import {
  DB_LABELS,
  type FakeNode,
  getNodesOutput,
  MASTER_LABELS,
} from '../../_shared/fake-nodes.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';
import { STATE_ERROR_CORPUS } from '../iac/fixtures/state-error-corpus.js';

/**
 * A standby cluster as the API would list it: the master and the db node,
 * both Ready, plus `n` Ready workers. The workers are named the way Linode
 * names a long cluster's servers (cut to 50 characters, hash suffix, no
 * `-worker-`), so only a lookup by label finds them.
 */
function standbyNodes(n: number, workerStatus = 'Ready'): FakeNode[] {
  return [
    { name: 'testapp-k8s-ha-1794719879300-ptt2cz-l4-st-2dda9ed1', labels: MASTER_LABELS },
    { name: 'testapp-k8s-ha-1794719879300-ptt2cz-l4-standby-db', labels: DB_LABELS },
    ...Array.from({ length: n }, (_, i) => ({
      name: `testapp-k8s-ha-1794719879300-ptt2cz-l4-st-d644a9d${i}`,
      status: workerStatus,
    })),
  ];
}

/**
 * Every kubectl call the step made only read the cluster: the stale-worker
 * reap lists worker nodes first, and deletes only what that list returned.
 */
function expectNoClusterWrites(kubectl: ReturnType<typeof vi.fn>) {
  for (const [argv] of kubectl.mock.calls) expect(argv[0], JSON.stringify(argv)).toBe('get');
}

/** A kubectl stub over a cluster that always has `n` Ready workers. */
function readyKubectl(n: number) {
  return vi.fn(async (argv: string[]) => getNodesOutput(standbyNodes(n), argv));
}

/** Shared provisionStandbyCapacity args; each test supplies its own `deps`. */
const base = {
  envName: 'e4',
  projectConfig: { projectName: 'proj' },
  envConfig: {
    s3: { bucket: 'b', region: 'nbg1', endpoint: 'https://x', stateBucket: 'sb' },
    ha: {
      standby: { stack: 'e4-standby', region: 'ash', masterIp: '10.0.0.9' },
    },
  },
  servers: {
    primary: { ip: '10.0.0.1' },
    standby: { ip: '10.0.0.9', dbIp: '10.0.0.10' },
  },
  workerSpec: { count: 2, serverType: 'cx23' },
};

/** The stop of a standby worker's resize Vultr left powered off on its old plan. */
function standbyStall() {
  return new ResizeStallError({
    providerName: 'Vultr',
    urn: 'urn:pulumi:e4-standby::proj::vultr:index/instance:Instance::worker-1',
    id: '0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5',
    name: 'proj-e4-standby-worker-1',
    role: 'worker',
    region: 'ord',
    publicIp: '45.76.1.2',
    oldPlan: 'vc2-1c-2gb',
    newPlan: 'vc2-4c-8gb',
    offMinutes: 20,
    since: new Date('2026-11-30T21:59:00Z'),
    reported: 'power_status stopped, status active, server_status ok',
    command: 'failover',
    side: 'standby',
    rerunCommand: 'vibecarbon failover e4 -y',
  });
}

/** The line that warns an early deploy asks for the same resize again (review of #635, N13). */
const STALL_DEPLOY_EARLY =
  'Any deploy before Vultr has finished or reverted the resize asks it for the same resize again, and may stop on it again.';

describe('provisionStandbyCapacity', () => {
  it('provisions workers via the IaC seam with the persisted spec', async () => {
    const converge = vi.fn(async () => ({ outputs: {} }));
    const result = await provisionStandbyCapacity({
      ...base,
      workerSpec: { count: 2, serverType: 'cx23' },
      deps: { converge, kubectl: readyKubectl(2) },
    });
    expect(result).toEqual({ provisioned: true });
    expect(converge).toHaveBeenCalledWith(
      expect.objectContaining({
        clusterEnv: 'e4-standby',
        overrides: expect.objectContaining({ minWorkers: 2, workerServerType: 'cx23' }),
      }),
    );
  });

  it('-server-type override wins over the persisted worker serverType', async () => {
    const converge = vi.fn(async () => ({ outputs: {} }));
    await provisionStandbyCapacity({
      ...base,
      workerSpec: { count: 2, serverType: 'cx23' },
      serverTypeOverride: 'cpx31',
      deps: { converge, kubectl: readyKubectl(2) },
    });
    expect(converge).toHaveBeenCalledWith(
      expect.objectContaining({
        overrides: expect.objectContaining({ minWorkers: 2, workerServerType: 'cpx31' }),
      }),
    );
  });

  // I5: pin the standby's persisted region-resolved master/database types (and
  // the failover action word) on the converge, so buildProgramConfig's
  // current-type slots match the standby's reality and the converge never plans
  // an in-place resize of the standby's master/db node mid-failover.
  it('pins the persisted standby master/database types + failover action on every converge', async () => {
    const converge = vi.fn(async () => ({ outputs: {} }));
    await provisionStandbyCapacity({
      ...base,
      envConfig: {
        ...base.envConfig,
        ha: {
          standby: {
            stack: 'e4-standby',
            region: 'ash',
            masterIp: '10.0.0.9',
            masterServerType: 'cpx31',
            dbServerType: 'cpx41',
          },
        },
      },
      deps: { converge, kubectl: readyKubectl(2) },
    });
    // Both the up (call 0) and any revert carry the type pins + failover action.
    expect(converge).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'failover',
        overrides: expect.objectContaining({
          minWorkers: 2,
          workerServerType: 'cx23',
          masterServerType: 'cpx31',
          dbServerType: 'cpx41',
        }),
      }),
    );
  });

  it('generic abort: converge failure reverts to 0 workers, throws, mutates nothing else', async () => {
    const kubectl = vi.fn();
    const converge = vi
      .fn()
      .mockRejectedValueOnce(new Error('resource_unavailable'))
      .mockResolvedValueOnce({ outputs: {} });
    const err = await provisionStandbyCapacity({
      ...base,
      deps: { converge, kubectl },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(err.message).toMatch(/aborted/i);
    // Two converge calls: the up, then the revert to 0.
    expect(converge).toHaveBeenCalledTimes(2);
    expect(converge.mock.calls[1][0].overrides.minWorkers).toBe(0);
    // Provisioning failed before workers came up → zero cluster mutations.
    expectNoClusterWrites(kubectl);
  });

  // A resize the provider stalled (lib/iac/resize-stall.js), stopped by the
  // watch on the failover's up: no revert, which would reach the stuck server
  // through the same stack again, and the stop's own next step kept.
  it('a stalled resize aborts without the revert, says what it left, and keeps its next step', async () => {
    const stall = standbyStall();
    const kubectl = vi.fn();
    const converge = vi.fn().mockRejectedValueOnce(stall);
    const ledger = { invalidateStep: vi.fn() };
    const err = await provisionStandbyCapacity({
      ...base,
      rerunCommand: 'vibecarbon failover e4 -y',
      deps: { converge, kubectl, countStandbyWorkers: async () => 2, standbyLedger: ledger },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(err.message).toBe(`Failover aborted: ${stall.message}`);
    expect(err.cause).toBe(stall);
    expect(err.hint).toBe(stall.hint);
    expect(err.logLines).toEqual([
      stall.message,
      'The standby has 2 workers running, left as they are rather than taken back to 0: that converge would reach the stuck server again, and the rerun uses them. Vultr bills each worker until it is removed.',
      'To call the failover off instead, wait until Vultr has finished or reverted the resize, then run a deploy, which converges each cluster to its role and so takes the standby back to 0 workers: vibecarbon deploy e4',
      STALL_DEPLOY_EARLY,
    ]);
    // The deploy that line names runs the standby's up: its ledger forgets
    // the infra step, whose inputs (0 workers) the failover left as they were.
    expect(ledger.invalidateStep).toHaveBeenCalledWith('k3s-infra');
    // The up only: no converge back to 0 workers.
    expect(converge).toHaveBeenCalledTimes(1);
    expectNoClusterWrites(kubectl);
  });

  it('a stalled resize counts what is there: one worker, none, or a count it could not read', async () => {
    const linesFor = async (countStandbyWorkers: () => Promise<number | null>) => {
      const err = await provisionStandbyCapacity({
        ...base,
        rerunCommand: 'vibecarbon failover e4 -y',
        deps: {
          converge: vi.fn().mockRejectedValueOnce(standbyStall()),
          kubectl: vi.fn(),
          countStandbyWorkers,
          standbyLedger: { invalidateStep: vi.fn() },
        },
      }).catch((e) => e);
      return err.logLines.slice(1);
    };
    const standDown =
      'To call the failover off instead, wait until Vultr has finished or reverted the resize, then run a deploy, which converges each cluster to its role and so takes the standby back to 0 workers: vibecarbon deploy e4';
    expect(await linesFor(async () => 1)).toEqual([
      'The standby has 1 worker running, left as it is rather than taken back to 0: that converge would reach the stuck server again, and the rerun uses it. Vultr bills each worker until it is removed.',
      standDown,
      STALL_DEPLOY_EARLY,
    ]);
    expect(await linesFor(async () => 0)).toEqual([
      'The standby has no workers running, so it holds nothing to take back.',
    ]);
    const unread = [
      'This failover asked for 2 workers on the standby, and how many it made before the stop could not be read. Whatever it made is left running, rather than taken back to 0: that converge would reach the stuck server again, and the rerun uses them. Vultr bills each worker until it is removed.',
      standDown,
      STALL_DEPLOY_EARLY,
    ];
    expect(await linesFor(async () => null)).toEqual(unread);
    expect(
      await linesFor(async () => {
        throw new Error('state backend unreachable');
      }),
    ).toEqual(unread);
  });

  // A deploy refuses while a failover journal is set (failover-guard.js
  // assertNoFailoverInFlight), as it is when this run resumed an earlier one,
  // so the stop names `failover -abort` first, the way that refusal does.
  it('a stalled resize on a failover whose journal is set names the abort before the deploy', async () => {
    const journaled = {
      ...base,
      envConfig: {
        ...base.envConfig,
        ha: { ...base.envConfig.ha, failoverInFlight: { startedAt: '2026-11-30T21:00:00Z' } },
      },
    };
    const err = await provisionStandbyCapacity({
      ...journaled,
      rerunCommand: 'vibecarbon failover e4 -y',
      deps: {
        converge: vi.fn().mockRejectedValueOnce(standbyStall()),
        kubectl: vi.fn(),
        countStandbyWorkers: async () => 2,
        standbyLedger: { invalidateStep: vi.fn() },
      },
    }).catch((e) => e);
    expect(err.logLines.slice(2)).toEqual([
      "This failover's journal is set, from an earlier run of it, so a deploy refuses until the failover is finished or called off. To call it off instead, wait until Vultr has finished or reverted the resize, then run: vibecarbon failover e4 -abort",
      'After that, a deploy converges each cluster to its role and so takes the standby back to 0 workers: vibecarbon deploy e4',
      STALL_DEPLOY_EARLY,
    ]);
    // The deploy refuses with this journal, and names the same abort.
    expect(() =>
      assertNoFailoverInFlight({ environment: 'e4', envConfig: journaled.envConfig }),
    ).toThrow('`vibecarbon failover e4 -abort`');
    // Without one, the deploy is named alone, and it does not refuse.
    const plain = await provisionStandbyCapacity({
      ...base,
      rerunCommand: 'vibecarbon failover e4 -y',
      deps: {
        converge: vi.fn().mockRejectedValueOnce(standbyStall()),
        kubectl: vi.fn(),
        countStandbyWorkers: async () => 2,
        standbyLedger: { invalidateStep: vi.fn() },
      },
    }).catch((e) => e);
    expect(plain.logLines.slice(2)).toEqual([
      'To call the failover off instead, wait until Vultr has finished or reverted the resize, then run a deploy, which converges each cluster to its role and so takes the standby back to 0 workers: vibecarbon deploy e4',
      STALL_DEPLOY_EARLY,
    ]);
    expect(plain.logLines.join('\n')).not.toContain('-abort');
    expect(() =>
      assertNoFailoverInFlight({ environment: 'e4', envConfig: base.envConfig }),
    ).not.toThrow();
  });

  it('a stalled resize whose deploy ledger cannot be written names no deploy, which would skip the standby', async () => {
    const err = await provisionStandbyCapacity({
      ...base,
      rerunCommand: 'vibecarbon failover e4 -y',
      deps: {
        converge: vi.fn().mockRejectedValueOnce(standbyStall()),
        kubectl: vi.fn(),
        countStandbyWorkers: async () => 2,
        standbyLedger: {
          invalidateStep: () => {
            throw new Error('EACCES');
          },
        },
      },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(err.logLines).toHaveLength(2);
    expect(err.logLines.join('\n')).not.toContain('vibecarbon deploy');
  });

  // The ledger the stop edits is the one the next k8s-ha deploy reads for the
  // standby (deploy-state-<standby stack>.json, effects/k8s-ha.js), so that
  // deploy runs the standby's up, at 0 workers, rather than skip it.
  it('a stalled resize makes the next deploy run the standby up its ledger would skip', async () => {
    const dir = createTempDir('vc-stall-ledger-');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const inputs = { region: 'ash', minWorkers: 0, maxWorkers: 3 };
      const before = new StateTracker('proj', 'e4-standby');
      before.startStep('k3s-infra', inputs);
      before.completeStep('k3s-infra', {});
      expect(new StateTracker('proj', 'e4-standby').shouldSkip('k3s-infra', inputs)).toBe(true);

      await provisionStandbyCapacity({
        ...base,
        rerunCommand: 'vibecarbon failover e4 -y',
        deps: {
          converge: vi.fn().mockRejectedValueOnce(standbyStall()),
          kubectl: vi.fn(),
          countStandbyWorkers: async () => 2,
        },
      }).catch((e) => e);

      expect(new StateTracker('proj', 'e4-standby').shouldSkip('k3s-infra', inputs)).toBe(false);
    } finally {
      cwd.mockRestore();
      cleanupTempDir(dir);
    }
  });

  it('the converge carries the rerun line and the standby side, for the stop to name', async () => {
    const converge = vi.fn(async () => ({ outputs: {} }));
    await provisionStandbyCapacity({
      ...base,
      rerunCommand: 'vibecarbon failover e4 -server-type cx33 -y',
      deps: { converge, kubectl: readyKubectl(2) },
    });
    expect(converge).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'failover',
        rerunCommand: 'vibecarbon failover e4 -server-type cx33 -y',
        side: 'standby',
      }),
    );
  });

  it('the rerun after a stall converges again with the same request, and goes on once it lands', async () => {
    // The first run: the up stalls and stops; nothing reverted. The rerun
    // (the same command) asks for the same converge, under the same watch.
    const calls: unknown[] = [];
    const converge = vi.fn(async (a: unknown) => {
      calls.push(a);
      if (calls.length === 1) throw standbyStall();
      return { outputs: {} };
    });
    const args = { ...base, rerunCommand: 'vibecarbon failover e4 -y' };
    const stallSeams = {
      countStandbyWorkers: async () => 2,
      standbyLedger: { invalidateStep: vi.fn() },
    };
    await expect(
      provisionStandbyCapacity({ ...args, deps: { converge, kubectl: vi.fn(), ...stallSeams } }),
    ).rejects.toBeInstanceOf(AbortProvisioningError);
    await expect(
      provisionStandbyCapacity({ ...args, deps: { converge, kubectl: readyKubectl(2) } }),
    ).resolves.toEqual({ provisioned: true });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  });

  // x86-64 standardization (2026-07-30). The persisted
  // `ha.standbyWorkerSpec.serverType` flows verbatim into the converge
  // (buildProgramConfig's workerType slot) without passing any filtered option
  // list, so on an environment deployed before the standardization it is the
  // one remaining way an ARM SKU can reach real hardware. It is REJECTED, not
  // rescued — and rejected before the converge seam is resolved, so a DR run
  // aborts with the primary still serving instead of quiescing it and only
  // discovering at "wait for the promoted API" that the amd64 app image cannot
  // exec on arm64 nodes.
  describe('ARM persisted worker spec', () => {
    it('aborts BEFORE any converge — nothing provisioned, nothing to revert', async () => {
      const converge = vi.fn(async () => ({ outputs: {} }));
      const kubectl = vi.fn();
      const err = await provisionStandbyCapacity({
        ...base,
        workerSpec: { count: 2, serverType: 'cax21' },
        deps: { converge, kubectl },
      }).catch((e) => e);

      expect(err).toBeInstanceOf(AbortProvisioningError);
      // The distinguishing property vs. the generic abort: ZERO converge calls,
      // so there is no up AND no revert.
      expect(converge).not.toHaveBeenCalled();
      expectNoClusterWrites(kubectl);
    });

    it('names the source, a same-size x86 substitute, and the replace+restore fix', async () => {
      const err = await provisionStandbyCapacity({
        ...base,
        workerSpec: { count: 2, serverType: 'cax21' },
        deps: { converge: vi.fn(), kubectl: vi.fn() },
      }).catch((e) => e);

      const report = (err.logLines ?? []).join('\n');
      expect(report).toContain('ha.standbyWorkerSpec.serverType');
      // cax21 is 4 vCPU / 8 GB — the substitute must match it, not shrink to
      // a 2 GB catalog default. cpx32 (not cpx31): cax only ever existed in
      // the EU, where the whole cpx*1 line is unorderable since 2026-01-01.
      expect(report).toContain('cpx32');
      expect(report).not.toContain('cpx11');
      expect(report).toMatch(/vibecarbon failover e4 -server-type cpx32/);
      // Hetzner cannot rescale across architectures, so the durable fix is a
      // node replacement, not a resize.
      expect(report).toMatch(/restore/i);
    });

    it('an amd64 -server-type override unblocks the failover', async () => {
      const converge = vi.fn(async () => ({ outputs: {} }));
      await provisionStandbyCapacity({
        ...base,
        workerSpec: { count: 2, serverType: 'cax21' },
        serverTypeOverride: 'cpx31',
        deps: { converge, kubectl: readyKubectl(2) },
      });
      expect(converge).toHaveBeenCalledWith(
        expect.objectContaining({
          overrides: expect.objectContaining({ minWorkers: 2, workerServerType: 'cpx31' }),
        }),
      );
    });

    it('an ARM -server-type override is rejected too, and blamed on the flag', async () => {
      const converge = vi.fn();
      const err = await provisionStandbyCapacity({
        ...base,
        workerSpec: { count: 2, serverType: 'cx23' },
        serverTypeOverride: 'cax11',
        deps: { converge, kubectl: vi.fn() },
      }).catch((e) => e);

      expect(err).toBeInstanceOf(AbortProvisioningError);
      expect(converge).not.toHaveBeenCalled();
      const report = (err.logLines ?? []).join('\n');
      expect(report).toContain('-server-type');
      expect(report).not.toContain('standbyWorkerSpec');
    });
  });

  // The worker spec is one of THREE persisted types this function feeds to the
  // converge: `ha.standby.masterServerType` and `ha.standby.dbServerType`
  // land in the same `overrides` object and reach buildProgramConfig just as
  // verbatim. Guarding only the worker type held on a uniformly-ARM legacy env
  // (the worker guard fires first) but not on a hand-mixed one, so the stated
  // "no ARM type reaches Pulumi" invariant was two-thirds unenforced.
  describe('ARM persisted standby node types', () => {
    const withStandby = (extra: Record<string, string>) => ({
      ...base.envConfig,
      ha: { standby: { ...base.envConfig.ha.standby, ...extra } },
    });

    it.each([
      ['masterServerType', 'standby master', 'cax21', 'cpx32'],
      ['dbServerType', 'standby database', 'cax31', 'cpx42'],
    ])(
      'rejects an ARM %s before any converge, naming the key and an x86 equivalent',
      async (key, role, armType, suggestion) => {
        const converge = vi.fn(async () => ({ outputs: {} }));
        const err = await provisionStandbyCapacity({
          ...base,
          // x86 workers: this env is only reachable through the new assertions,
          // since the worker guard passes.
          workerSpec: { count: 2, serverType: 'cx23' },
          envConfig: withStandby({ [key]: armType }),
          deps: { converge, kubectl: vi.fn() },
        }).catch((e) => e);

        expect(err).toBeInstanceOf(AbortProvisioningError);
        expect(converge).not.toHaveBeenCalled();
        expect(err.message).toContain(role);
        const report = (err.logLines ?? []).join('\n');
        expect(report).toContain(`ha.standby.${key}`);
        // Same armToAmd64Equivalent behaviour as the worker path — by spec, not
        // by numeric suffix (cpx11 would be 2 GB, below the supported floor).
        expect(report).toContain(suggestion);
        expect(report).not.toContain('cpx11');
      },
    );

    it('does not offer -server-type as the fix for a node type it cannot override', async () => {
      const err = await provisionStandbyCapacity({
        ...base,
        workerSpec: { count: 2, serverType: 'cx23' },
        envConfig: withStandby({ masterServerType: 'cax21' }),
        deps: { converge: vi.fn(), kubectl: vi.fn() },
      }).catch((e) => e);

      const report = (err.logLines ?? []).join('\n');
      // Mid-outage, an operator must not be told to re-run with a flag that
      // overrides the WORKER type and would abort again identically.
      expect(report).not.toMatch(/Re-run with an explicit x86 worker type/);
      expect(report).toMatch(/cannot unblock this one/);
      expect(report).toMatch(/restore/i);
    });

    it('a mixed topology is caught even when the worker type is x86', async () => {
      const converge = vi.fn(async () => ({ outputs: {} }));
      const err = await provisionStandbyCapacity({
        ...base,
        serverTypeOverride: 'cpx31',
        envConfig: withStandby({ masterServerType: 'cpx31', dbServerType: 'cax41' }),
        deps: { converge, kubectl: readyKubectl(2) },
      }).catch((e) => e);

      expect(err).toBeInstanceOf(AbortProvisioningError);
      expect(err.message).toContain('standby database');
      expect(converge).not.toHaveBeenCalled();
    });

    it('all-x86 standby node types still converge normally', async () => {
      const converge = vi.fn(async () => ({ outputs: {} }));
      await provisionStandbyCapacity({
        ...base,
        envConfig: withStandby({ masterServerType: 'cpx31', dbServerType: 'cpx41' }),
        deps: { converge, kubectl: readyKubectl(2) },
      });
      expect(converge).toHaveBeenCalledWith(
        expect.objectContaining({
          overrides: expect.objectContaining({
            masterServerType: 'cpx31',
            dbServerType: 'cpx41',
          }),
        }),
      );
    });
  });

  // The converge's k3s token probe stops before it builds anything when it
  // can't read the standby stack (R22): there is nothing to revert, and a
  // revert would only probe the same unreadable stack again and report
  // leftovers that were never made.
  it('a converge stopped by the k3s token probe: aborts with its reason, no revert, nothing touched', async () => {
    const kubectl = vi.fn();
    const stopped = new K3sTokenProbeError(
      'e4-standby',
      new Error('NoSuchBucket: state backend gone'),
    );
    const converge = vi.fn().mockRejectedValue(stopped);
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    try {
      const err = await provisionStandbyCapacity({
        ...base,
        deps: { converge, kubectl },
      }).catch((e) => e);

      expect(err).toBeInstanceOf(AbortProvisioningError);
      expect(err.cause).toBe(stopped);
      expect(err.message).toBe(`Failover aborted, the primary is untouched. ${stopped.message}`);
      // What the failover prints under its own "Failover aborted" line: the
      // probe's reason, not a second "Failover aborted".
      expect(err.logLines).toEqual([stopped.message]);
      expect(converge).toHaveBeenCalledTimes(1);
      expectNoClusterWrites(kubectl);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  // A program that refuses to build stops the converge before the stack opens
  // (operatorCidrs emptied by hand in .vibecarbon.json): nothing was made, so
  // there is nothing to revert, and a revert would build the same program
  // again and report leftover workers never made.
  it('a converge whose program refused to build: aborts with its reason, no revert, no leftovers', async () => {
    const kubectl = vi.fn();
    const stopped = new ConvergeBuildError(
      'e4-standby',
      new Error(
        'allowedSshIps required (no default; pass operatorCidrs from .vibecarbon/state.json)',
      ),
    );
    const converge = vi.fn().mockRejectedValue(stopped);
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(p.log, 'error').mockImplementation(() => {});
    try {
      const err = await provisionStandbyCapacity({
        ...base,
        deps: { converge, kubectl },
      }).catch((e) => e);

      expect(err).toBeInstanceOf(AbortProvisioningError);
      expect(err.cause).toBe(stopped);
      expect(err.message).toBe(`Failover aborted, the primary is untouched. ${stopped.message}`);
      expect(err.logLines).toEqual([stopped.message]);
      expect(converge).toHaveBeenCalledTimes(1);
      expectNoClusterWrites(kubectl);
      expect(warn).not.toHaveBeenCalled();
      const said = JSON.stringify([err.logLines, warn.mock.calls, error.mock.calls]);
      expect(said).not.toMatch(/Leftover|Revert to 0 workers|Converging the standby back/);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('revert failure reports leftover resources (stack + next command) and still throws', async () => {
    const kubectl = vi.fn();
    const converge = vi.fn().mockRejectedValue(new Error('resource_unavailable'));
    const err = await provisionStandbyCapacity({
      ...base,
      deps: { converge, kubectl },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(converge).toHaveBeenCalledTimes(2);
    const report = (err.logLines ?? []).join('\n');
    expect(report).toContain('e4-standby');
    expect(report).toMatch(/vibecarbon failover/);
    expect(report).toMatch(/vibecarbon destroy/);
    expectNoClusterWrites(kubectl);
  });
});

// linode/k8s-ha, 2026-11-15: the failed failover's revert deleted the worker
// machine and left its Node registered, with its k3s node password. Worker
// names repeat, so a re-run's worker would register under that name with a
// new password and be refused. The stale Node goes before provisioning (only
// NotReady ones) and after a revert (all of them).
describe('stale standby worker Nodes', () => {
  const STALE = 'testapp-k8s-ha-1794719879300-ptt2cz-l4-st-d644a9d7';
  /** A cluster kubectl: lists by selector, and `delete node` removes nodes. */
  function clusterKubectl(nodes: FakeNode[]) {
    return vi.fn(async (argv: string[]) => {
      if (argv[0] === 'delete' && argv[1] === 'node') {
        const gone = new Set(argv.slice(2).filter((a) => !a.startsWith('-')));
        nodes.splice(0, nodes.length, ...nodes.filter((n) => !gone.has(n.name)));
        return '';
      }
      return getNodesOutput(nodes, argv);
    });
  }
  const deletes = (kubectl: ReturnType<typeof vi.fn>) =>
    kubectl.mock.calls.map(([argv]) => argv).filter((argv) => argv[0] === 'delete');

  it('removes a NotReady worker Node before provisioning, and keeps a Ready one', async () => {
    const nodes: FakeNode[] = [
      ...standbyNodes(0),
      { name: STALE, status: 'NotReady' },
      { name: 'testapp-k8s-ha-1794719879300-ptt2cz-l4-st-0a1b2c3d', status: 'Ready' },
    ];
    const kubectl = clusterKubectl(nodes);
    const converge = vi.fn(async () => {
      // The new worker joins under the stale one's name once that is gone.
      nodes.push({ name: STALE, status: 'Ready' });
      return { outputs: {} };
    });
    await provisionStandbyCapacity({
      ...base,
      workerSpec: { count: 2, serverType: 'cpx31' },
      deps: { converge, kubectl, sleep: vi.fn(async () => {}) },
    });
    expect(deletes(kubectl)).toEqual([['delete', 'node', STALE, '--ignore-not-found']]);
    // The delete ran before the converge made the new machine.
    const delOrder =
      kubectl.mock.invocationCallOrder[kubectl.mock.calls.findIndex(([a]) => a[0] === 'delete')];
    expect(delOrder).toBeLessThan(converge.mock.invocationCallOrder[0]);
  });

  it('removes every worker Node after reverting to 0 workers', async () => {
    const nodes: FakeNode[] = [...standbyNodes(0)];
    const kubectl = clusterKubectl(nodes);
    const converge = vi.fn(async (args: { overrides: { minWorkers: number } }) => {
      if (args.overrides.minWorkers > 0) {
        // The worker joined, but the step still fails (here: the wait budget).
        nodes.push({ name: STALE, status: 'Ready' });
        throw new Error('resource_unavailable');
      }
      return { outputs: {} };
    });
    const err = await provisionStandbyCapacity({ ...base, deps: { converge, kubectl } }).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(AbortProvisioningError);
    expect(deletes(kubectl)).toEqual([['delete', 'node', STALE, '--ignore-not-found']]);
    expect(nodes.map((n) => n.name)).not.toContain(STALE);
  });

  it('a reap that cannot reach the cluster warns and does not stop the failover', async () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    try {
      let call = 0;
      const kubectl = vi.fn(async (argv: string[]) => {
        if (call++ === 0)
          throw new Error('ssh: connect to host 10.0.0.9 port 22: Connection timed out');
        return getNodesOutput(standbyNodes(2), argv);
      });
      const result = await provisionStandbyCapacity({
        ...base,
        deps: {
          converge: vi.fn(async () => ({ outputs: {} })),
          kubectl,
          sleep: vi.fn(async () => {}),
        },
      });
      expect(result).toEqual({ provisioned: true });
      expect(String(warn.mock.calls[0]?.[0])).toMatch(
        /Could not remove stale standby worker nodes/,
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('waitForWorkersReady', () => {
  it('resolves once the Ready worker count reaches the target', async () => {
    const clusters = [standbyNodes(0), standbyNodes(1), standbyNodes(2)];
    let call = 0;
    const kubectl = vi.fn(async (argv: string[]) =>
      getNodesOutput(clusters[Math.min(call++, clusters.length - 1)], argv),
    );
    const sleep = vi.fn(async () => {});

    const ready = await waitForWorkersReady('10.0.0.9', '/key', 2, { deps: { kubectl, sleep } });

    expect(ready).toBe(2);
    expect(kubectl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    // Reads the whole node list (workers are told apart by label).
    expect(kubectl).toHaveBeenCalledWith(['get', 'nodes', '-o', 'json']);
  });

  // linode/k8s-ha, 2026-11-15: the failover's worker joined the standby as
  // `...-l4-st-d644a9d7` (Linode cut its 55-character label to 50) and was
  // waited on for 600 s, then torn down, because the wait counted names with
  // `-worker-` in them.
  it('counts a worker whose name does not say worker', async () => {
    const kubectl = readyKubectl(1);
    const ready = await waitForWorkersReady('10.0.0.9', '/key', 1, {
      deps: { kubectl, sleep: vi.fn(async () => {}) },
    });
    expect(ready).toBe(1);
    expect(kubectl).toHaveBeenCalledTimes(1);
  });

  it('never counts the master or the db node, and not a NotReady worker', async () => {
    const kubectl = vi.fn(async (argv: string[]) =>
      getNodesOutput(standbyNodes(1, 'NotReady'), argv),
    );
    const err = await waitForWorkersReady('10.0.0.9', '/key', 1, {
      budgetMs: -1,
      deps: { kubectl, sleep: vi.fn(async () => {}) },
    }).catch((e) => e);
    expect(err.name).toBe('NodesNeverJoinedError');
    expect(err.message).toMatch(
      /^the worker testapp-k8s-ha-1794719879300-ptt2cz-l4-st-d644a9d0 joined the cluster but was not Ready/,
    );
    expect(err.message.split('\n')).toHaveLength(1);
  });

  it('throws naming each worker missing when the ready budget is exceeded', async () => {
    const kubectl = readyKubectl(0);
    const sleep = vi.fn(async () => {});
    const err = await waitForWorkersReady('10.0.0.9', '/key', 2, {
      budgetMs: -1,
      deps: { kubectl, sleep },
    }).catch((e) => e);
    expect(err.name).toBe('NodesNeverJoinedError');
    expect(err.message.split('\n')).toEqual([
      expect.stringMatching(
        /^a worker never joined the cluster: 0s after the converge created its server/,
      ),
      expect.stringMatching(/^a worker never joined the cluster/),
    ]);
    expect(sleep).not.toHaveBeenCalled();
  });

  // perf run 45922250720: a server that never came up was destroyed before
  // anyone read the provider's view of it. The wait records it first.
  it("names a worker that never registered by its address, with the provider's view", async () => {
    const nodes: FakeNode[] = [
      ...standbyNodes(0),
      { name: 'w-joined', ip: '203.0.113.11', status: 'Ready' },
    ];
    const kubectl = vi.fn(async (argv: string[]) => getNodesOutput(nodes, argv));
    const describeServers = vi.fn(async (missing: Array<{ ip?: string }>) => {
      return new Map(
        missing.map((n) => [
          n,
          { name: 'e4-standby-worker-2', line: 'Hetzner Cloud says it is off.' },
        ]),
      );
    });
    const err = await waitForWorkersReady('10.0.0.9', '/key', 2, {
      budgetMs: -1,
      workerIps: ['203.0.113.11', '203.0.113.12'],
      describeServers,
      deps: { kubectl, sleep: vi.fn(async () => {}) },
    }).catch((e) => e);
    expect(describeServers).toHaveBeenCalledTimes(1);
    expect(describeServers.mock.calls[0][0]).toEqual([
      { role: 'worker', ip: '203.0.113.12', state: 'unregistered' },
    ]);
    expect(err.message).toBe(
      'the worker e4-standby-worker-2 (203.0.113.12) never joined the cluster: 0s after the ' +
        'converge created its server it still had not registered, and the app needs its workers. ' +
        'Hetzner Cloud says it is off.',
    );
  });

  // Vultr run 45956890734: the provider said running while the server never
  // answered. The standby's k3s server says what it sees of the worker.
  it('hands the probe from the k3s server the worker that never registered, and ends its line with what it saw', async () => {
    const kubectl = readyKubectl(0);
    const views = new Map();
    const describeServers = vi.fn(async (missing: Array<{ ip?: string }>) => {
      for (const n of missing)
        views.set(n, { line: 'Vultr says it is ok.', privateIp: '10.1.96.7' });
      return views;
    });
    const probeFromCluster = vi.fn(async (missing: object[]) => {
      return new Map(missing.map((n) => [n, 'From the k3s server, its private address answers.']));
    });
    const err = await waitForWorkersReady('10.0.0.9', '/key', 1, {
      budgetMs: -1,
      workerIps: ['203.0.113.12'],
      describeServers,
      probeFromCluster,
      deps: { kubectl, sleep: vi.fn(async () => {}) },
    }).catch((e) => e);
    expect(probeFromCluster).toHaveBeenCalledTimes(1);
    expect(probeFromCluster.mock.calls[0][0]).toEqual([
      { role: 'worker', ip: '203.0.113.12', state: 'unregistered' },
    ]);
    expect(probeFromCluster.mock.calls[0][1]).toBe(views);
    expect(err.message).toMatch(
      /Vultr says it is ok\. From the k3s server, its private address answers\.$/,
    );
  });
});

describe('waitForStandbyCaughtUp (planned zero-data-loss gate, any transport)', () => {
  const PRIMARY_LSN = '0/3000000';
  /** A fake clock: sleep advances it, so the deadline (not a count) ends the wait. */
  const clock = () => {
    let t = 0;
    return {
      now: () => t,
      sleep: vi.fn(async (ms: number) => {
        t += ms;
      }),
    };
  };
  // The standby answers its replay lag behind the captured LSN in bytes, one
  // element per read (the last one repeats).
  const execs = (lags: string[], primaryOut = `${PRIMARY_LSN}\n`) => {
    let i = 0;
    return {
      primaryExec: vi.fn(async () => primaryOut),
      standbyExec: vi.fn(async (_sql: string) => lags[Math.min(i++, lags.length - 1)]),
    };
  };

  it('returns caught up once the standby has replayed to the captured primary LSN', async () => {
    const e = execs(['0']);
    const c = clock();
    await expect(
      waitForStandbyCaughtUp({ ...e, isStreaming: async () => true, ...c }),
    ).resolves.toEqual({ caughtUp: true, lagBytes: 0, primaryLsn: PRIMARY_LSN });
    expect(e.primaryExec).toHaveBeenCalledWith('SELECT pg_current_wal_lsn()');
    expect(e.standbyExec.mock.calls[0][0]).toContain(`'${PRIMARY_LSN}'`);
    expect(c.sleep).not.toHaveBeenCalled();
  });

  it('polls while the standby lags, then returns when it catches up', async () => {
    const e = execs(['4096', '512', '0']);
    const c = clock();
    const r = await waitForStandbyCaughtUp({ ...e, isStreaming: async () => true, ...c });
    expect(r.caughtUp).toBe(true);
    expect(e.standbyExec).toHaveBeenCalledTimes(3);
    expect(c.sleep).toHaveBeenCalledTimes(2);
  });

  it('throws at the deadline when a streaming standby never catches up, naming the lag', async () => {
    const e = execs(['4096']);
    const c = clock();
    await expect(
      waitForStandbyCaughtUp({
        ...e,
        isStreaming: async () => true,
        deadlineMs: 10_000,
        pollMs: 2000,
        ...c,
      }),
    ).rejects.toThrow(
      /did not replay the primary's final WAL \(0\/3000000\) within 10s \(4096 bytes behind\)/,
    );
    // The deadline ended it: 10 s of 2 s polls is 5 sleeps, whatever the count.
    expect(c.sleep).toHaveBeenCalledTimes(5);
  });

  it('a standby that is not streaming is not caught up: the caller must reseed or refuse', async () => {
    const e = execs(['0']);
    await expect(
      waitForStandbyCaughtUp({ ...e, isStreaming: async () => false, ...clock() }),
    ).resolves.toEqual({ caughtUp: false, lagBytes: null, primaryLsn: PRIMARY_LSN });
    expect(e.standbyExec).not.toHaveBeenCalled();
  });

  it('an unreadable primary LSN throws before any standby read', async () => {
    const e = execs(['0'], '');
    await expect(
      waitForStandbyCaughtUp({ ...e, isStreaming: async () => true, ...clock() }),
    ).rejects.toThrow(/could not read the primary's WAL position/);
    expect(e.standbyExec).not.toHaveBeenCalled();
  });

  it('an unreadable replay position is not caught up', async () => {
    const e = execs(['']);
    await expect(
      waitForStandbyCaughtUp({
        ...e,
        isStreaming: async () => true,
        deadlineMs: 2000,
        ...clock(),
      }),
    ).rejects.toThrow(/last read: no replay position/);
  });
});

// ============================================================================
// Task 10: failoverHA step order (quiesce-before-promote, persisted scale-up,
// terminal role-swap). Drives the exported orchestrator with injected step deps
// so no ssh / iac / config write ever runs — the closure-injection pattern from
// readiness-gate.test.ts, one level up.
// ============================================================================

/** Persisted scale-up list shape (Task 7): app + extra vibecarbon Deployments + CA in kube-system. */
const SCALE_UP_LIST = [
  { name: 'app', namespace: 'vibecarbon', replicas: 2 },
  { name: 'worker-a', namespace: 'vibecarbon', replicas: 1 },
  { name: 'worker-b', namespace: 'vibecarbon', replicas: 1 },
  { name: 'cluster-autoscaler', namespace: 'kube-system', replicas: 1 },
];

/** Hetzner's cx line, as its catalog gives each type's specs. */
const CX = {
  cx23: { vcpu: 2, ram: 4 },
  cx33: { vcpu: 4, ram: 8 },
  cx43: { vcpu: 8, ram: 16 },
};

interface RunOpts {
  primaryReachable: boolean;
  scaleUpList?: Array<{ name: string; namespace: string; replicas: number; addon?: true }>;
  addonRolloutsThrows?: boolean;
  /** What the old primary's scale-down reports (default: the real shape is not returned). */
  oldPrimaryScaleDown?: { reached: boolean; failed: string[] };
  /** The promote verdict is 'unknown': the promotion could not be confirmed. */
  promoteUnknown?: boolean;
  manualDns?: boolean;
  provisionThrows?: unknown;
  catchUpThrows?: boolean;
  /** The wal-g write-guard move could not be proven on the promoted cluster. */
  walgRoleFails?: boolean;
  /** Live stack outputs the preflight stub reports (freshness refresh). */
  standbyOutputs?: Record<string, unknown>;
  /** The CA the last deploy recorded (envConfig.tls.ca). */
  tlsCa?: 'prod' | 'staging';
  /** What the certificate restore reports. */
  restoreTls?: { restored: boolean; reason: string };
  /** projectConfig.cicdEnabled (GitOps layered on). */
  cicdEnabled?: boolean;
  /** `failover -server-type`. */
  serverType?: string;
  /** What provisioning returns: the sizes the standby runs, as it read them. */
  provisioned?: Record<string, unknown>;
  /** The old primary's record (envConfig.ha.primary types). */
  primaryTypes?: Record<string, string>;
  /** The provider catalog the size report reads: each type's specs, and what each location sells. */
  sizeCatalog?: {
    specs: Record<string, { vcpu: number; ram: number }>;
    sells: Record<string, Set<string>> | null;
  } | null;
  /** The DNS provider refuses the write, so the flip is not confirmed. */
  dnsFails?: boolean;
}

/**
 * Drive failoverHA with fully-injected step deps, returning the recorded step
 * order plus the arguments a few steps were called with. Each fake pushes a
 * canonical step name; scaleDeployments is disambiguated by its `label`.
 */
async function runFailoverHA(opts: RunOpts) {
  const {
    primaryReachable,
    promoteUnknown = false,
    manualDns = false,
    provisionThrows,
    catchUpThrows = false,
    walgRoleFails = false,
    standbyOutputs,
    scaleUpList = SCALE_UP_LIST,
    addonRolloutsThrows = false,
    oldPrimaryScaleDown,
    tlsCa,
    restoreTls,
    cicdEnabled = false,
  } = opts;
  const order: string[] = [];
  let thrown: unknown;
  const captured: Record<string, unknown> = {};
  const servers = {
    primary: { ip: '10.0.0.1', floatingIp: '10.0.0.1', region: 'nbg1' },
    standby: {
      ip: '10.0.0.9',
      floatingIp: '10.0.0.99',
      dbIp: '10.0.0.10',
      dbPrivateIp: '10.0.1.2',
      region: 'ash',
    },
  };
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    order.push(`exit(${code})`);
    throw new Error('__exit__');
  }) as never);

  const deps = {
    identify: () => servers,
    getKeyPath: () => '/fake/key',
    keyExists: () => true,
    // The live standby image check (standby-image-precheck.test.ts): present.
    assertStandbyImage: async () => 'sha256:aa',
    preflight: async () => {
      order.push('preflight');
      return {
        workerSpec: { count: 2, serverType: 'cx23' },
        scaleUpList,
        standbyStack: 'e4-standby',
        creds: { apiToken: 'threaded-token' },
        ...(standbyOutputs ? { standbyOutputs } : {}),
      };
    },
    provision: async (a: { deps?: { creds?: unknown }; rerunCommand?: unknown }) => {
      captured.provisionCreds = a?.deps?.creds;
      captured.provisionRerun = a?.rerunCommand;
      order.push('provision');
      if (provisionThrows) throw provisionThrows;
      return { provisioned: true as const, ...(opts.provisioned ?? {}) };
    },
    loadSizeCatalog: async () => {
      order.push('loadSizeCatalog');
      return opts.sizeCatalog === undefined ? { specs: CX, sells: null } : opts.sizeCatalog;
    },
    isPrimaryReady: async () => primaryReachable,
    // A proven replica: the matrix in failover-state-matrix.test.ts covers the
    // refusals and the journal resume.
    // A dead primary stops streaming to the standby; one still streaming is
    // alive (R8), which classify-failover.test.ts covers.
    readStandbyState: async () => ({
      inRecovery: true,
      systemIdentifier: '7412345678901234567',
      replayLsn: '0/3000060',
      receiverStatus: primaryReachable ? 'streaming' : null,
      lastMsgAgeS: primaryReachable ? 1 : null,
    }),
    readPrimaryState: async () => ({
      inRecovery: false,
      systemIdentifier: '7412345678901234567',
      replayLsn: null,
      receiverStatus: null,
      lastMsgAgeS: null,
    }),
    writeJournal: async () => 'journal-id',
    clearJournal: async () => {},
    // The quiesce proof and the database write fence: proven here, pinned in
    // failover-state-matrix and failover-step-order-census.
    confirmQuiesced: async () => ({ ok: true, remaining: [] }),
    fenceWrites: async () => {},
    unfenceWrites: async () => true,
    assertUnfenced: async () => {},
    writeMarker: () => {},
    clearMarker: () => {},
    liftStranded: async () => 'none',
    catchUp: async () => {
      order.push('catchup');
      if (catchUpThrows) {
        throw new Error("standby did not replay the primary's final WAL — aborting failover");
      }
      return { caughtUp: true, lagBytes: 0, primaryLsn: '0/3000060' };
    },
    scale: async (_ip: string, _key: string, list: unknown, replicas: unknown, label: string) => {
      if (/un-quiesce/.test(label)) order.push('unquiesce');
      else if (/^quiesce primary/.test(label)) order.push('quiesce');
      else if (/scale up promoted/.test(label)) {
        order.push('scaleUp');
        captured.scaleUp = { list, replicas };
      } else if (/start primary-only add-ons/.test(label)) {
        order.push('startPrimaryOnly');
        captured.startPrimaryOnly = { list, replicas };
      } else if (/scale-down old primary/.test(label)) {
        order.push('scaleDownOldPrimary');
        captured.scaleDown = { list, replicas };
        return oldPrimaryScaleDown;
      }
    },
    reseed: async (srv: { standby: { dbPrivateIp?: string; dbIp?: string } }) => {
      captured.reseedStandby = { ...srv.standby };
      if (primaryReachable) order.push('reseed');
    },
    promote: async () => {
      order.push('promote');
      return promoteUnknown ? ('unknown' as const) : ('promoted' as const);
    },
    // The standby db pod mounts the wal-g role directory; the arm's write lands.
    kubectl: k8sRoleKubectl(),
    restoreWalgRole: async (a: { promotedIp: string; oldPrimaryIp: string }) => {
      captured.walgRoleArgs = a;
      order.push('walgRole');
      return walgRoleFails
        ? {
            promoted: {
              ok: false as const,
              error: new Error('wal-g audit: stale standby write-guard'),
            },
            demoted: { ok: true as const },
          }
        : { promoted: { ok: true as const }, demoted: { ok: true as const } };
    },
    gate: async (
      _domain: string,
      _ip: string,
      _key: string,
      _s: unknown,
      gopts: { scaleUpList?: unknown },
    ) => {
      captured.gateScaleUpList = gopts?.scaleUpList;
      order.push('rollout');
      order.push('apiProbe');
    },
    restoreTls: async (a: { promotedIp: string; snapshot?: unknown }) => {
      captured.restoreTlsIp = a.promotedIp;
      captured.restoreSnapshot = a.snapshot;
      order.push('restoreTls');
      return {
        restored: restoreTls?.restored ? ['vibecarbon/vibecarbon-tls'] : [],
        ...(restoreTls ? { tls: restoreTls } : {}),
      };
    },
    promoteIssuer: async (a: { promotedIp: string; snapshot?: unknown }) => {
      captured.promoteIssuerIp = a.promotedIp;
      captured.promoteIssuerArgs = a;
      order.push('promoteIssuer');
      return { patched: ['vibecarbon/vibecarbon-tls'] };
    },
    tlsSnapshotInputs: async (a: Record<string, unknown>) => {
      captured.tlsSnapshotInputsArgs = a;
      const envConfigArg = a.envConfig as { tls?: { ca?: string } };
      return {
        s3Config: envConfigArg?.tls?.ca ? { bucket: 'b', accessKey: 'A', secretKey: 'S' } : null,
        projectName: a.projectName,
        envName: a.envName,
        ca: envConfigArg?.tls?.ca ?? null,
      };
    },
    swapRoles: (envName: string, options?: unknown) => {
      captured.swapEnv = envName;
      captured.swapOptions = options;
      order.push('saveConfig');
    },
    // The backup-prefix fence write (backup-fence.test.ts pins its place).
    writeFence: async () => ({ ok: true }),
    recordFence: () => {},
    reconcileRetired: async () => {
      order.push('fenceRetired');
      return { fenced: [], unreachable: [] };
    },
    addonRollouts: async (_ip: string, _key: string, list: unknown) => {
      order.push('addonRollouts');
      captured.addonRollouts = list;
      if (addonRolloutsThrows) throw new Error('unexpected');
      return { notReady: ['metabase'] };
    },
  };

  let flippedTo: string | null = null;
  const strategy = manualDns
    ? {}
    : {
        getAuth: async () => ({ token: 't', zoneId: 'z' }),
        updateDns: async (_auth: unknown, domain: string, ip: string) => {
          order.push('dns');
          if (opts.dnsFails) throw new Error('zone is locked');
          flippedTo = ip;
          return writtenFlip(domain, ip);
        },
        readDns: async (_auth: unknown, name: string) => listedFlip(name, flippedTo),
      };

  const envConfig = {
    domain: 'app.example.com',
    region: 'nbg1',
    secondaryRegion: 'ash',
    replication: 'streaming',
    ha: {
      primary: { masterIp: '10.0.0.1', ...(opts.primaryTypes ?? {}) },
      standby: { masterIp: '10.0.0.9' },
      systemIdentifier: '7412345678901234567',
    },
    ...(tlsCa ? { tls: { state: 'trusted', ca: tlsCa } } : {}),
  };
  const parsed = { dryRun: false, yes: true, serverType: opts.serverType ?? null };
  const tracker = { spinner: () => ({ start: () => {}, stop: () => {} }) };

  try {
    await failoverHA(
      'e4',
      envConfig,
      { projectName: 'proj', ...(cicdEnabled ? { cicdEnabled: true } : {}) },
      parsed,
      tracker,
      strategy,
      // biome-ignore lint/suspicious/noExplicitAny: injected test deps bag.
      deps as any,
    );
  } catch (err) {
    /* abort paths throw / process.exit — the order array is already recorded */
    thrown = err;
  } finally {
    exitSpy.mockRestore();
  }
  return { order, captured, thrown };
}

describe('failoverHA step order', () => {
  it('planned mode: provision → quiesce → catch-up → reseed+promote → walg-role → scale-up → tls restore → gate → dns → issuer promote → persist swap', async () => {
    const { order } = await runFailoverHA({ primaryReachable: true });
    expect(order).toEqual([
      'preflight',
      'provision',
      'quiesce',
      'catchup',
      'reseed',
      'promote',
      'walgRole',
      'scaleUp',
      'restoreTls',
      'rollout',
      'apiProbe',
      'dns',
      'promoteIssuer',
      'saveConfig',
      'fenceRetired',
    ]);
    // The wal-g write-guard moves onto the promoted cluster BETWEEN promotion
    // and scale-up: the env change rolls the db pod, and the app tier is still
    // at zero replicas there, so the roll disturbs no traffic. After scale-up it
    // would bounce the database under a live app tier instead.
    expect(order.indexOf('promote')).toBeLessThan(order.indexOf('walgRole'));
    expect(order.indexOf('walgRole')).toBeLessThan(order.indexOf('scaleUp'));
    // TRUE zero-data-loss upgrade: the primary app tier is quiesced BEFORE the
    // standby is promoted, and the catch-up gate sits BETWEEN quiesce and
    // promote so no committed write can be left unreplayed at promotion.
    expect(order.indexOf('quiesce')).toBeLessThan(order.indexOf('catchup'));
    expect(order.indexOf('catchup')).toBeLessThan(order.indexOf('promote'));
    // No standalone scale-down in planned mode — the quiesce already stopped it.
    expect(order).not.toContain('scaleDownOldPrimary');
  });

  it('the certificate restore gets the env TLS snapshot inputs and prints the restore line, before the DNS flip', async () => {
    const info = vi.spyOn(p.log, 'info').mockImplementation(() => {});
    const { order, captured } = await runFailoverHA({
      primaryReachable: true,
      tlsCa: 'staging',
      restoreTls: { restored: true, reason: 'restored from the last snapshot' },
    });
    expect(captured.tlsSnapshotInputsArgs).toMatchObject({ envName: 'e4', projectName: 'proj' });
    expect(captured.restoreTlsIp).toBe('10.0.0.9');
    expect(captured.restoreSnapshot).toEqual({
      s3Config: { bucket: 'b', accessKey: 'A', secretKey: 'S' },
      projectName: 'proj',
      envName: 'e4',
      ca: 'staging',
    });
    expect(info.mock.calls.map((c) => String(c[0]))).toContain(
      'TLS certificate restored from its last snapshot.',
    );
    expect(order.indexOf('restoreTls')).toBeLessThan(order.indexOf('dns'));
    // The issuer promote reads no snapshot: the restore already ran.
    expect(order.indexOf('promoteIssuer')).toBeGreaterThan(order.indexOf('dns'));
    expect(captured.promoteIssuerIp).toBe('10.0.0.9');
    expect(captured.promoteIssuerArgs).not.toHaveProperty('snapshot');
    info.mockRestore();
  });

  it('manual DNS: the issuer is promoted after the gate, where the DNS flip would run, before the swap', async () => {
    const { order, thrown } = await runFailoverHA({ primaryReachable: true, manualDns: true });
    expect(thrown).toBeUndefined();
    expect(order).not.toContain('dns');
    expect(order.indexOf('restoreTls')).toBeLessThan(order.indexOf('apiProbe'));
    expect(order.indexOf('apiProbe')).toBeLessThan(order.indexOf('promoteIssuer'));
    expect(order.indexOf('promoteIssuer')).toBeLessThan(order.indexOf('saveConfig'));
  });

  it('GitOps: a failover touches nothing at GitHub', async () => {
    // Flux pulls each cluster's own k8s/ tree, and the deploy owns the
    // Certificate, so the roles swapping leaves no GitHub copy to refresh.
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    const { thrown, order } = await runFailoverHA({ primaryReachable: true, cicdEnabled: true });
    expect(thrown).toBeUndefined();
    expect(order).toContain('fenceRetired');
    expect(warn.mock.calls.map((c) => String(c[0])).filter((w) => /GitOps|GitHub/.test(w))).toEqual(
      [],
    );
    warn.mockRestore();
  });

  it('unplanned mode: no quiesce, no reseed; scale-down old primary is best-effort before dns', async () => {
    const { order } = await runFailoverHA({ primaryReachable: false });
    expect(order).not.toContain('quiesce');
    // The zero-data-loss catch-up gate is planned-only (needs a queryable
    // primary) — an unplanned failover skips it.
    expect(order).not.toContain('catchup');
    expect(order).not.toContain('reseed');
    // Split-brain prevention still runs, but AFTER the gate and BEFORE dns.
    expect(order.indexOf('scaleDownOldPrimary')).toBeGreaterThan(order.indexOf('apiProbe'));
    expect(order.indexOf('scaleDownOldPrimary')).toBeLessThan(order.indexOf('dns'));
    expect(order.indexOf('promote')).toBeLessThan(order.indexOf('scaleUp'));
  });

  const WITH_ADDONS = [
    { name: 'app', namespace: 'vibecarbon', replicas: 2 },
    { name: 'redis', namespace: 'vibecarbon', replicas: 1, addon: true as const },
    { name: 'n8n', namespace: 'vibecarbon', replicas: 1, addon: true as const },
    { name: 'metabase', namespace: 'vibecarbon', replicas: 1, addon: true as const },
    { name: 'cluster-autoscaler', namespace: 'kube-system', replicas: 1 },
  ];
  const names = (v: unknown) => (v as Array<{ name: string }>).map((d) => d.name);

  it('unplanned: primary-only add-ons start only after the old primary is scaled down; redis stays with the app', async () => {
    // Two n8n instances against reachable primaries would both fire cron and
    // webhooks, so n8n and metabase wait until the old primary's writers are
    // scaled to zero. The app tier (and redis, which follows it) does not move.
    const { order, captured } = await runFailoverHA({
      primaryReachable: false,
      scaleUpList: WITH_ADDONS,
    });
    expect(names((captured.scaleUp as { list: unknown }).list)).toEqual([
      'app',
      'redis',
      'cluster-autoscaler',
    ]);
    expect(captured.startPrimaryOnly).toEqual({
      list: [WITH_ADDONS[2], WITH_ADDONS[3]],
      replicas: 'up',
    });
    // The old primary's scale-down still covers the whole list.
    expect(names((captured.scaleDown as { list: unknown }).list)).toEqual(names(WITH_ADDONS));
    expect(order.indexOf('scaleUp')).toBeLessThan(order.indexOf('rollout'));
    expect(order.indexOf('scaleDownOldPrimary')).toBeLessThan(order.indexOf('startPrimaryOnly'));
    expect(order.indexOf('startPrimaryOnly')).toBeLessThan(order.indexOf('dns'));
    // The app-tier gate still receives the full list (it skips add-ons itself).
    expect(captured.gateScaleUpList).toBe(WITH_ADDONS);
  });

  it('unplanned, old cluster answers but its scale-down failed: primary-only add-ons are NOT started, the command is printed', async () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    const { order, thrown } = await runFailoverHA({
      primaryReachable: false,
      scaleUpList: WITH_ADDONS,
      oldPrimaryScaleDown: { reached: true, failed: ['n8n'] },
    });
    expect(thrown).toBeUndefined();
    expect(order).not.toContain('startPrimaryOnly');
    expect(order).toContain('dns');
    const hint = warn.mock.calls.map((c) => String(c[0])).find((w) => /Not starting/.test(w));
    expect(hint).toContain('n8n');
    // The by-hand start writes each count as failover does (replicasCommand),
    // one shell word for ssh.
    expect(hint).toContain(
      `ssh root@10.0.0.9 'kubectl -n vibecarbon patch deployment/n8n --type=merge -p '\\''{"spec":{"replicas":1}}'\\'' --field-manager=flux-client-side-apply && kubectl -n vibecarbon patch deployment/metabase --type=merge -p '\\''{"spec":{"replicas":1}}'\\'' --field-manager=flux-client-side-apply'`,
    );
    warn.mockRestore();
  });

  it('unplanned, old cluster unreachable or scaled down: primary-only add-ons start as before', async () => {
    for (const oldPrimaryScaleDown of [
      { reached: false, failed: ['app', 'n8n'] },
      { reached: true, failed: [] },
    ]) {
      const { order } = await runFailoverHA({
        primaryReachable: false,
        scaleUpList: WITH_ADDONS,
        oldPrimaryScaleDown,
      });
      expect(order).toContain('startPrimaryOnly');
    }
  });

  it('planned: primary-only add-ons start after the quiesce and the gate, before dns', async () => {
    const { order } = await runFailoverHA({ primaryReachable: true, scaleUpList: WITH_ADDONS });
    expect(order.indexOf('quiesce')).toBeLessThan(order.indexOf('startPrimaryOnly'));
    expect(order.indexOf('apiProbe')).toBeLessThan(order.indexOf('startPrimaryOnly'));
    expect(order.indexOf('startPrimaryOnly')).toBeLessThan(order.indexOf('dns'));
  });

  it('checks every add-on rollout after the DNS flip and the role swap, warn-only', async () => {
    const { order, captured, thrown } = await runFailoverHA({
      primaryReachable: true,
      scaleUpList: WITH_ADDONS,
    });
    // The fake reports metabase not ready: the failover still completes.
    expect(thrown).toBeUndefined();
    expect(order.indexOf('dns')).toBeLessThan(order.indexOf('addonRollouts'));
    expect(order.indexOf('saveConfig')).toBeLessThan(order.indexOf('addonRollouts'));
    expect(captured.addonRollouts).toBe(WITH_ADDONS);
  });

  it('an add-on rollout check that throws still never fails the failover', async () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    const { thrown, order } = await runFailoverHA({
      primaryReachable: true,
      scaleUpList: WITH_ADDONS,
      addonRolloutsThrows: true,
    });
    expect(thrown).toBeUndefined();
    expect(order).toContain('addonRollouts');
    expect(warn.mock.calls.some((c) => /add-on rollout/.test(String(c[0])))).toBe(true);
    warn.mockRestore();
  });

  it('no add-ons: no primary-only start and no add-on rollout check', async () => {
    const { order } = await runFailoverHA({ primaryReachable: false });
    expect(order).not.toContain('startPrimaryOnly');
    expect(order).not.toContain('addonRollouts');
  });

  // The bug this guards: failover swapped ha.primary↔ha.standby in the project
  // config but nothing re-rendered WALG_ROLE, so the promoted cluster kept the
  // standby write-guard and its base backups (and, once the k8s archive wrapper
  // carries the same guard, its WAL) silently stopped.
  it('moves the wal-g write-guard onto the promoted cluster and demotes the old primary', async () => {
    const { order, captured } = await runFailoverHA({ primaryReachable: true });
    expect(order).toContain('walgRole');
    expect(captured.walgRoleArgs).toMatchObject({
      promotedIp: '10.0.0.9', // the standby that was just promoted
      oldPrimaryIp: '10.0.0.1',
    });
  });

  it('a wal-g write-guard failure completes the failover but fails the command', async () => {
    const { order, thrown } = await runFailoverHA({ primaryReachable: true, walgRoleFails: true });
    // Everything after the failed step still runs — aborting post-promotion
    // would strand a promoted cluster behind un-flipped DNS.
    expect(order).toContain('scaleUp');
    expect(order).toContain('dns');
    expect(order).toContain('saveConfig');
    // …but the command must not report success.
    expect((thrown as Error)?.message).toMatch(/FAILOVER COMPLETED, BACKUPS DID NOT/);
    // The throw is TERMINAL: it comes after the persisted role swap (and the
    // retired side's fence that follows it), never before.
    expect(order.slice(-2)).toEqual(['saveConfig', 'fenceRetired']);
  });

  it('a healthy wal-g write-guard move leaves the failover clean (no throw)', async () => {
    const { thrown } = await runFailoverHA({ primaryReachable: true });
    expect(thrown).toBeUndefined();
  });

  it('an unconfirmed promote keeps the primary quiesced and aborts (no dns, no swap, no scale-up)', async () => {
    const { order } = await runFailoverHA({ primaryReachable: true, promoteUnknown: true });
    // The standby may yet promote: un-quiescing the old primary would serve
    // writes from both sides (R3).
    expect(order).not.toContain('unquiesce');
    // Nothing past the promote ran: no scale-up, no gate, no dns, no swap.
    expect(order).not.toContain('scaleUp');
    expect(order).not.toContain('dns');
    expect(order).not.toContain('saveConfig');
  });

  it('catch-up timeout in planned mode un-quiesces the primary and aborts (no promote/scale/dns/swap)', async () => {
    const { order } = await runFailoverHA({ primaryReachable: true, catchUpThrows: true });
    // The gate ran and threw; the aborted planned failover must NOT leave the
    // primary quiesced.
    expect(order).toContain('catchup');
    expect(order).toContain('unquiesce');
    expect(order.indexOf('unquiesce')).toBeGreaterThan(order.indexOf('quiesce'));
    // Nothing past the gate ran: no reseed/promote, no scale-up, no dns, no swap.
    expect(order).not.toContain('promote');
    expect(order).not.toContain('scaleUp');
    expect(order).not.toContain('dns');
    expect(order).not.toContain('saveConfig');
  });

  it('scale-up uses the persisted list (with namespaces, CA in kube-system), not a hardcoded list', async () => {
    const { captured } = await runFailoverHA({ primaryReachable: true });
    const scaleUp = captured.scaleUp as { list: typeof SCALE_UP_LIST; replicas: unknown };
    // A copy without the primary-only add-ons (none here), so equal, not the same array.
    expect(scaleUp.list).toEqual(SCALE_UP_LIST);
    expect(scaleUp.replicas).toBe('up');
    expect(scaleUp.list.find((d) => d.name === 'cluster-autoscaler')?.namespace).toBe(
      'kube-system',
    );
    // The readiness gate receives the same persisted list to rollout-status each.
    expect(captured.gateScaleUpList).toBe(SCALE_UP_LIST);
  });

  it('threads preflight-resolved creds into provisioning (single S3 prompt per failover)', async () => {
    const { captured } = await runFailoverHA({ primaryReachable: true });
    expect(captured.provisionCreds).toEqual({ apiToken: 'threaded-token' });
  });

  // The probe that couldn't read the standby's k3s token: the run says
  // "Failover aborted" once, then the probe's reason, in second person.
  it('a provisioning abort from the k3s token probe says "Failover aborted" once', async () => {
    const stopped = new K3sTokenProbeError(
      'e4-standby',
      new Error('NoSuchBucket: state backend gone'),
    );
    const abort = await provisionStandbyCapacity({
      ...base,
      deps: { converge: vi.fn().mockRejectedValue(stopped), kubectl: vi.fn() },
    }).catch((e) => e);
    const lines: string[] = [];
    const spies = (['error', 'warn', 'info', 'message', 'step', 'success'] as const).map((level) =>
      vi.spyOn(p.log, level).mockImplementation((m: string) => {
        lines.push(m);
      }),
    );
    try {
      const { order } = await runFailoverHA({ primaryReachable: true, provisionThrows: abort });
      expect(order).toEqual(['preflight', 'provision', 'exit(1)']);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const printed = lines.join('\n');
    expect(printed.match(/Failover aborted/g)).toHaveLength(1);
    expect(printed).toContain(stopped.message);
    expect(printed).toContain("Couldn't read your k3s join token for e4-standby");
    expect(printed).not.toContain('—');
  });

  it('a stalled resize says its own next step, ending with the rerun line, instead of the generic one', async () => {
    const abort = await provisionStandbyCapacity({
      ...base,
      rerunCommand: 'vibecarbon failover e4 -y',
      deps: {
        converge: vi.fn().mockRejectedValue(standbyStall()),
        kubectl: vi.fn(),
        countStandbyWorkers: async () => 2,
        standbyLedger: { invalidateStep: vi.fn() },
      },
    }).catch((e) => e);
    const info: string[] = [];
    const lines: string[] = [];
    const spies = (['error', 'warn', 'message', 'step', 'success'] as const).map((level) =>
      vi.spyOn(p.log, level).mockImplementation((m: string) => {
        lines.push(m);
      }),
    );
    spies.push(
      vi.spyOn(p.log, 'info').mockImplementation((m: string) => {
        info.push(m);
      }),
    );
    try {
      const { order, captured } = await runFailoverHA({
        primaryReachable: true,
        provisionThrows: abort,
      });
      expect(order).toEqual(['preflight', 'provision', 'exit(1)']);
      // The run hands provisioning its own rerun line (parsed: -y).
      expect(captured.provisionRerun).toBe('vibecarbon failover e4 -y');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(lines.join('\n')).toContain(
      'so the failover stopped here rather than wait up to an hour on it.',
    );
    // The run's last word is the stop's next step, ending on its command.
    expect(info.at(-1)).toBe(abort.hint);
    expect(abort.hint).toContain(
      'once Vultr has finished or reverted the resize and proj-e4-standby-worker-1 is running again',
    );
    // What the stop left on the standby, and how to stand it down, print
    // under the error, before the hint.
    expect(lines.join('\n')).toContain('The standby has 2 workers running');
    expect(lines.join('\n')).toContain('takes the standby back to 0 workers: vibecarbon deploy e4');
    expect(abort.hint.endsWith('\n  vibecarbon failover e4 -y')).toBe(true);
    expect(info.join('\n')).not.toContain('Resolve the issue');
  });

  it('provisioning abort is a clean exit: primary untouched, no promote/scale/dns/swap', async () => {
    const { order } = await runFailoverHA({
      primaryReachable: true,
      provisionThrows: new AbortProvisioningError('boom', { logLines: ['leftover'] }),
    });
    expect(order).toEqual(['preflight', 'provision', 'exit(1)']);
  });

  it('prefers the LIVE stack-output dbPrivateIp over the persisted one', async () => {
    // DO assigns VPC addresses dynamically — a droplet replacement hands out
    // a new private IP and the persisted value silently rots. The preflight
    // already reads the standby stack's outputs; the reseed must dial the
    // fresh address, not the deploy-time snapshot.
    const { captured } = await runFailoverHA({
      primaryReachable: true,
      standbyOutputs: { dbPrivateIp: '10.10.0.42' },
    });
    expect((captured.reseedStandby as { dbPrivateIp?: string }).dbPrivateIp).toBe('10.10.0.42');
  });

  it('keeps the persisted dbPrivateIp when the stack outputs lack it', async () => {
    const { captured } = await runFailoverHA({
      primaryReachable: true,
      standbyOutputs: { workerIps: [] },
    });
    expect((captured.reseedStandby as { dbPrivateIp?: string }).dbPrivateIp).toBe('10.0.1.2');
  });

  it('persists the role swap only at the very end (after dns)', async () => {
    const { order, captured } = await runFailoverHA({ primaryReachable: true });
    // Then only the retired side's fence, which needs the swap saved.
    expect(order.slice(-2)).toEqual(['saveConfig', 'fenceRetired']);
    expect(order.indexOf('saveConfig')).toBeGreaterThan(order.indexOf('dns'));
    expect(captured.swapEnv).toBe('e4');
    expect(captured.swapOptions).toBeUndefined();
  });

  // The record tells the truth: the swap writes the sizes the promoted side
  // runs, as provisioning read them from its state.
  it('the swap records the sizes the promoted side runs, as provisioning read them', async () => {
    const { captured } = await runFailoverHA({
      primaryReachable: true,
      provisioned: { sizes: { master: 'cx33', db: 'cx23', worker: 'cx23' } },
    });
    expect(captured.swapOptions).toEqual({
      masterServerType: 'cx33',
      dbServerType: 'cx23',
      workerServerType: 'cx23',
    });
  });

  it('-server-type: the workers came up on it, and the swap records it', async () => {
    const { captured } = await runFailoverHA({
      primaryReachable: true,
      serverType: 'cpx31',
      provisioned: { sizes: { master: 'cx23', db: 'cx23', worker: 'cpx31' } },
    });
    expect(captured.swapOptions).toEqual({
      masterServerType: 'cx23',
      dbServerType: 'cx23',
      workerServerType: 'cpx31',
    });
  });
});

describe('failoverHA: the promoted sizes, said at the end', () => {
  afterEach(() => vi.restoreAllMocks());

  /** What the run printed through p.log, in order, as `<level> <text>`. */
  function printed(run: () => Promise<unknown>) {
    const lines: string[] = [];
    for (const level of ['info', 'message', 'warn', 'error', 'success', 'step'] as const) {
      vi.spyOn(p.log, level).mockImplementation((m: string) => {
        lines.push(`${level} ${m}`);
      });
    }
    return run().then(() => lines);
  }

  const HEADING =
    'info the promoted side runs smaller servers than the old primary did. failover never ' +
    'resizes a server, since a resize that stalls would hold it up, so size them up when it ' +
    'suits you:';
  const OLD_CX33 = { masterServerType: 'cx33', dbServerType: 'cx33', workerServerType: 'cx33' };

  it('prints nothing about sizes, and reads no catalog, when the promoted side matches the old primary', async () => {
    let order: string[] = [];
    const lines = await printed(async () => {
      ({ order } = await runFailoverHA({
        primaryReachable: true,
        primaryTypes: { masterServerType: 'cx23', dbServerType: 'cx23', workerServerType: 'cx23' },
        provisioned: { sizes: { master: 'cx23', db: 'cx23', worker: 'cx23' } },
      }));
    });
    expect(order).not.toContain('loadSizeCatalog');
    expect(lines.join('\n')).not.toMatch(/vibecarbon scale/);
  });

  it('a smaller promoted side: each smaller role, then the one scale line that sizes it up, last, after the recovery lines', async () => {
    let order: string[] = [];
    const lines = await printed(async () => {
      ({ order } = await runFailoverHA({
        primaryReachable: true,
        primaryTypes: OLD_CX33,
        provisioned: { sizes: { master: 'cx33', db: 'cx23', worker: 'cx23' } },
        sizeCatalog: { specs: CX, sells: { ash: new Set(['cx23', 'cx33']) } },
      }));
    });
    expect(order).toContain('loadSizeCatalog');
    const from = lines.indexOf(HEADING);
    expect(from).toBeGreaterThan(lines.findIndex((l) => l.includes('Recovery instructions')));
    expect(lines.slice(from)).toEqual([
      HEADING,
      'message   database server: cx23 (2 vCPU, 4 GB) now, the old primary ran cx33 (4 vCPU, 8 GB)',
      'message   workers: cx23 (2 vCPU, 4 GB) now, the old primary ran cx33 (4 vCPU, 8 GB)',
      'info run this once `vibecarbon deploy e4` has rebuilt the old primary as the standby, since scale waits for that. sizing the database server restarts it once, so pick a quiet time.',
      'message   vibecarbon scale e4 -type cx33 -y',
    ]);
  });

  it('never suggests a downsize: a promoted side that runs bigger than the old primary says nothing', async () => {
    let order: string[] = [];
    const lines = await printed(async () => {
      ({ order } = await runFailoverHA({
        primaryReachable: true,
        primaryTypes: OLD_CX33,
        provisioned: { sizes: { master: 'cx43', db: 'cx43', worker: 'cx33' } },
      }));
    });
    expect(order).toContain('loadSizeCatalog');
    expect(lines.join('\n')).not.toMatch(/vibecarbon scale|smaller servers/);
  });

  it('one role bigger, one smaller: only the smaller is a line, and the command asks rather than size the bigger one down', async () => {
    const lines = await printed(async () => {
      await runFailoverHA({
        primaryReachable: true,
        primaryTypes: OLD_CX33,
        provisioned: { sizes: { master: 'cx33', db: 'cx43', worker: 'cx23' } },
      });
    });
    const from = lines.indexOf(HEADING);
    expect(lines.slice(from + 1)).toEqual([
      'message   workers: cx23 (2 vCPU, 4 GB) now, the old primary ran cx33 (4 vCPU, 8 GB)',
      "info run this once `vibecarbon deploy e4` has rebuilt the old primary as the standby, since scale waits for that. scale's one flag sizes every role, so it asks instead: pick workers cx33.",
      'message   vibecarbon scale e4',
    ]);
  });

  it('a size the promoted region does not sell: said plainly, and no command that scale would refuse', async () => {
    const lines = await printed(async () => {
      await runFailoverHA({
        primaryReachable: true,
        primaryTypes: OLD_CX33,
        provisioned: { sizes: { master: 'cx33', db: 'cx33', worker: 'cx23' } },
        sizeCatalog: { specs: CX, sells: { ash: new Set(['cx23']) } },
      });
    });
    const from = lines.indexOf(HEADING);
    expect(lines.slice(from + 1)).toEqual([
      "message   workers: cx23 (2 vCPU, 4 GB) now, the old primary ran cx33 (4 vCPU, 8 GB); ash doesn't sell cx33, so scale can't put the workers on it there",
    ]);
  });

  it('a catalog that could not be read: no guess, so no line', async () => {
    const lines = await printed(async () => {
      await runFailoverHA({
        primaryReachable: true,
        primaryTypes: OLD_CX33,
        provisioned: { sizes: { master: 'cx23', db: 'cx23', worker: 'cx23' } },
        sizeCatalog: null,
      });
    });
    expect(lines.join('\n')).not.toMatch(/vibecarbon scale|smaller servers/);
  });

  it('workers -server-type chose are no gap to report, smaller or not', async () => {
    const lines = await printed(async () => {
      await runFailoverHA({
        primaryReachable: true,
        serverType: 'cx23',
        primaryTypes: OLD_CX33,
        provisioned: { sizes: { master: 'cx33', db: 'cx33', worker: 'cx23' } },
      });
    });
    expect(lines.join('\n')).not.toMatch(/vibecarbon scale|smaller servers/);
  });

  it('a -server-type a resume kept out: the workers line, then the scale line for it, last', async () => {
    const lines = await printed(async () => {
      await runFailoverHA({
        primaryReachable: true,
        serverType: 'cx43',
        primaryTypes: OLD_CX33,
        provisioned: {
          sizes: { master: 'cx33', db: 'cx33', worker: 'cx33' },
          askedWorker: 'cx43',
        },
      });
    });
    const from = lines.findIndex((l) => l.includes("the promoted side's workers stayed on"));
    expect(lines.slice(from)).toEqual([
      "info the promoted side's workers stayed on cx33, not the cx43 you asked for with -server-type, since replacing them on a resume would have taken the app down. size them when it suits you:",
      'message   workers: cx33 (4 vCPU, 8 GB) now, you asked for cx43 (8 vCPU, 16 GB)',
      "info run this once `vibecarbon deploy e4` has rebuilt the old primary as the standby, since scale waits for that. scale's one flag sizes every role, so it asks instead: pick workers cx43.",
      'message   vibecarbon scale e4',
    ]);
  });

  it('a -server-type a resume kept out is carried even when DNS did not move, and nothing else is', async () => {
    const lines = await printed(async () => {
      await runFailoverHA({
        primaryReachable: true,
        serverType: 'cx43',
        primaryTypes: OLD_CX33,
        provisioned: {
          sizes: { master: 'cx23', db: 'cx23', worker: 'cx33' },
          askedWorker: 'cx43',
        },
        dnsFails: true,
      });
    });
    const text = lines.join('\n');
    expect(text).toContain('message   workers: cx33 (4 vCPU, 8 GB) now, you asked for cx43');
    expect(text).toContain('message   vibecarbon scale e4');
    // The smaller master and db wait for a failover whose DNS moved.
    expect(text).not.toMatch(/smaller servers|database server: cx23/);
  });

  it('a failover whose DNS did not move says nothing about sizes', async () => {
    const lines = await printed(async () => {
      await runFailoverHA({
        primaryReachable: true,
        primaryTypes: OLD_CX33,
        provisioned: { sizes: { master: 'cx23', db: 'cx23', worker: 'cx23' } },
        dnsFails: true,
      });
    });
    expect(lines.join('\n')).not.toMatch(/vibecarbon scale|smaller servers/);
  });
});

describe('preflightPilotFailover exit branches', () => {
  // The preflight reads the project it runs in, as failover does after its
  // "in a project" guard.
  beforeEach(() => {
    const dir = createTempDir('vc-pilot-preflight-');
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'vibecarbon' }));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
  });
  afterEach(() => vi.restoreAllMocks());

  it('exits(1) when the pilot-light config is missing', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    // No ha.standbyWorkerSpec / scaleUpList / standby.stack → config-presence gate.
    await expect(preflightPilotFailover('e4', { ha: {} })).rejects.toThrow('__exit__');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  // Failover has no fresh-stack path: a standby stack the backend doesn't
  // have stops it here, before any converge could mint a k3s token.
  it('exits(1) when the backend has no standby stack, before any converge', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    const error = vi.spyOn(p.log, 'error').mockImplementation(() => {});
    const envConfig = {
      ha: {
        standbyWorkerSpec: { count: 2, serverType: 'cx23' },
        scaleUpList: SCALE_UP_LIST,
        primary: { stack: 'e4-primary' },
        standby: { stack: 'e4-standby' },
      },
    };
    await expect(
      preflightPilotFailover('e4', envConfig, {
        resolveCreds: async () => ({ apiToken: 't', s3Creds: null }),
        readStackOutputs: async () => {
          throw Object.assign(
            new Error('Pulumi stack "e4-standby" was not found in the configured state backend'),
            { stackNotFound: true },
          );
        },
      }),
    ).rejects.toThrow('__exit__');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(error.mock.calls.flat().join('\n')).toContain('nothing was changed');
  });

  it('exits(1) when the standby stack state backend is unreachable', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    const envConfig = {
      s3: { bucket: 'b' },
      ha: {
        standbyWorkerSpec: { count: 2, serverType: 'cx23' },
        scaleUpList: SCALE_UP_LIST,
        primary: { stack: 'e4-primary' },
        standby: { stack: 'e4-standby' },
      },
    };
    await expect(
      preflightPilotFailover('e4', envConfig, {
        resolveCreds: async () => ({ apiToken: 't', s3Creds: null }),
        readStackOutputs: async () => {
          throw new Error('state backend unreachable');
        },
      }),
    ).rejects.toThrow('__exit__');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  // The backend answered, so "unreachable or missing" would be the wrong
  // fault: a state the passphrase cannot open says so in its own words.
  it.each([
    ['typed', () => new StateUndecryptableError('e4-standby')],
    [
      'raw',
      () =>
        new Error(
          STATE_ERROR_CORPUS.find((c) => c.id === 'passphrase-incorrect-on-outputs')?.message,
        ),
    ],
  ])('a %s passphrase refusal exits(1) with its own message', async (_kind, refusal) => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    const error = vi.spyOn(p.log, 'error').mockImplementation(() => {});
    const envConfig = {
      ha: {
        standbyWorkerSpec: { count: 2, serverType: 'cx23' },
        scaleUpList: SCALE_UP_LIST,
        primary: { stack: 'e4-primary' },
        standby: { stack: 'e4-standby' },
      },
    };
    await expect(
      preflightPilotFailover('e4', envConfig, {
        resolveCreds: async () => ({ apiToken: 't', s3Creds: null }),
        readStackOutputs: async () => {
          throw refusal();
        },
      }),
    ).rejects.toThrow('__exit__');
    expect(exitSpy).toHaveBeenCalledWith(1);
    const said = error.mock.calls.flat().join('\n');
    expect(said).toContain("vibecarbon can't decrypt the Pulumi state for e4-standby");
    expect(said).toContain('`vibecarbon destroy e4`');
    expect(said).toContain('Nothing was changed.');
    expect(said).not.toContain('unreachable');
    expect(said).not.toContain('PULUMI_CONFIG_PASSPHRASE');
  });

  // The backend answered, so "unreachable or missing" would send the operator
  // after the wrong fault: a held stack or a stopped legacy migration says
  // what happened and that rerunning is the way on.
  it.each([
    [
      'another run holds the stack',
      () =>
        new StackHeldError('e4-standby', [
          { user: 'someone', host: 'laptop', pid: 4242, at: '2026-11-11T10:00:00Z' },
        ]),
      'Stack "e4-standby" is in use by another run',
    ],
    [
      'the legacy migration stopped',
      () =>
        new StateMigrationError(
          'Stopped while re-encrypting the Pulumi state for e4-standby: error: could not import deployment. Running this again is safe.',
        ),
      'Stopped while re-encrypting the Pulumi state for e4-standby',
    ],
  ])('%s: exits(1) with its own message', async (_kind, make, expected) => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    const error = vi.spyOn(p.log, 'error').mockImplementation(() => {});
    const envConfig = {
      ha: {
        standbyWorkerSpec: { count: 2, serverType: 'cx23' },
        scaleUpList: SCALE_UP_LIST,
        primary: { stack: 'e4-primary' },
        standby: { stack: 'e4-standby' },
      },
    };
    await expect(
      preflightPilotFailover('e4', envConfig, {
        resolveCreds: async () => ({ apiToken: 't', s3Creds: null }),
        readStackOutputs: async () => {
          throw make();
        },
      }),
    ).rejects.toThrow('__exit__');
    expect(exitSpy).toHaveBeenCalledWith(1);
    const said = error.mock.calls.flat().join('\n');
    expect(said).toContain(expected);
    expect(said).toContain('Failover changed no servers.');
    expect(said).not.toContain('unreachable');
  });

  it('returns the persisted pieces + resolved creds on a reachable backend', async () => {
    const creds = { apiToken: 't', s3Creds: null, Provider: {} };
    const out = await preflightPilotFailover(
      'e4',
      {
        ha: {
          standbyWorkerSpec: { count: 2, serverType: 'cx23' },
          scaleUpList: SCALE_UP_LIST,
          primary: { stack: 'e4-primary' },
          standby: { stack: 'e4-standby' },
        },
      },
      {
        resolveCreds: async () => creds,
        readStackOutputs: async () => ({ workerIps: [], dbPrivateIp: '10.10.0.9' }),
      },
    );
    expect(out).toMatchObject({ standbyStack: 'e4-standby', scaleUpList: SCALE_UP_LIST, creds });
    // The stack read doubles as the freshness source: outputs surface so the
    // caller can prefer the live dbPrivateIp over the persisted one.
    expect(out.standbyOutputs).toMatchObject({ dbPrivateIp: '10.10.0.9' });
  });
});

describe('swapHaRoles', () => {
  let dir: string;
  afterEach(() => {
    vi.restoreAllMocks();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('swaps stacks + regions wholesale, flags degraded, preserves scale config', () => {
    dir = createTempDir('vc-swap-');
    const config = {
      projectName: 'proj',
      environments: {
        e4: {
          region: 'nbg1',
          secondaryRegion: 'ash',
          replication: 'streaming',
          degraded: false,
          ha: {
            enabled: true,
            failoverRegion: 'ash',
            primary: { masterIp: '10.0.0.1', region: 'nbg1', stack: 'e4-primary' },
            standby: { masterIp: '10.0.0.9', region: 'ash', stack: 'e4-standby' },
            standbyWorkerSpec: { count: 2, serverType: 'cx23' },
            scaleUpList: SCALE_UP_LIST,
          },
        },
      },
    };
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify(config));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);

    swapHaRoles('e4');

    const out = readProjectConfigFile(dir);
    const env = out.environments.e4;
    // Primary/standby objects swapped wholesale (stack fields ride along).
    expect(env.ha.primary.stack).toBe('e4-standby');
    expect(env.ha.standby.stack).toBe('e4-primary');
    // Top-level regions swapped.
    expect(env.region).toBe('ash');
    expect(env.secondaryRegion).toBe('nbg1');
    // Honest DR posture until a reconverge deploy re-establishes streaming.
    expect(env.replication).toBe('degraded');
    expect(env.degraded).toBe(true);
    // Role-agnostic pilot-light config is preserved untouched.
    expect(env.ha.standbyWorkerSpec).toEqual({ count: 2, serverType: 'cx23' });
    expect(env.ha.scaleUpList).toEqual(SCALE_UP_LIST);
  });
});

describe('failoverRerunCommand', () => {
  it('the failover as the operator gave it, its flags in a fixed order', () => {
    expect(failoverRerunCommand('prod', {})).toBe('vibecarbon failover prod');
    expect(
      failoverRerunCommand('prod', {
        serverType: 'vc2-4c-8gb',
        forceUnproven: true,
        forceUnplanned: true,
        allowDegraded: true,
        yes: true,
      }),
    ).toBe(
      'vibecarbon failover prod -server-type vc2-4c-8gb -force-unproven -force-unplanned -allow-degraded -y',
    );
  });

  it("leaves -confirm out: production's type-to-confirm is given each time", () => {
    const line = failoverRerunCommand('production', { yes: true, confirm: 'production' } as never);
    expect(line).toBe('vibecarbon failover production -y');
    expect(line).not.toContain('-confirm');
  });

  it('every flag it writes is one failover takes', async () => {
    const { SPEC } = await import('../../../src/failover.js');
    const line = failoverRerunCommand('prod', {
      serverType: 'x',
      forceUnproven: true,
      forceUnplanned: true,
      allowDegraded: true,
      yes: true,
    });
    const names = (SPEC as { flags: Array<{ name: string }> }).flags.map((f) => f.name);
    const flags = line.match(/ -[a-z-]+/g) ?? [];
    expect(flags).toHaveLength(5);
    for (const flag of flags) expect(names, flag).toContain(flag.trim().slice(1));
  });
});
