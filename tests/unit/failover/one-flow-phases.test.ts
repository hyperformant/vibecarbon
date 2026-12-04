/**
 * One failover flow, two tier backends: the phases and their order are the
 * flow's (failover-flow.js runFailover), not the tier's.
 *
 * Each tier's real backend (composeFailoverBackend, k8sFailoverBackend) runs
 * under the one flow with its I/O seams stubbed to the same scenario, wrapped
 * in a Proxy that records every hook the flow calls. The two recordings must
 * be identical in each scenario: the happy paths, the aborts, the unconfirmed
 * promote, a failed old-primary stop, manual DNS and an unconfirmed flip.
 *
 * Several of these were tier drift before the one flow, and the safer side won
 * (docs/decisions/2026-12-02-one-failover-flow-for-both-ha-tiers.md): k8s now stops the old primary's
 * writers after an unconfirmed unplanned promote, and warns SPLIT-BRAIN with a
 * manual stop when that stop fails; the k8s catch-up abort names itself
 * `Failover aborted:`; and both tiers print the recovery instructions when DNS
 * did not flip, and the manual-DNS steps when DNS is not managed.
 */
import * as p from '@clack/prompts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listedFlip, writtenFlip } from '../../_shared/dns-flip-fake.js';
import { argvOver, composeRoleReply } from '../helpers/compose-role-ssh.js';
import { k8sRoleReply } from '../helpers/k8s-role-kubectl.js';

vi.mock('../../../src/lib/deploy/compose/index.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  const reply = async (_ip: string, _k: string, command: unknown) =>
    String(command).includes('%{http_code}') ? '200' : '';
  return {
    ...actual,
    sshRun: vi.fn(reply),
    sshRunAsync: vi.fn(reply),
    sshRunChecked: vi.fn(reply),
  };
});
vi.mock('../../../src/lib/deploy/utils.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  mergeRemoteDotenv: vi.fn(async () => {}),
}));
vi.mock('../../../src/lib/deploy/tls-ready.js', () => ({
  TLS_FIRST_LOOK_BUDGET_MS: 180_000,
  waitForTrustedTls: async () => ({ trusted: true, elapsedMs: 0 }),
}));

const { runFailover } = await import('../../../src/lib/deploy/failover-flow.js');
const { composeFailoverBackend } = await import('../../../src/lib/deploy/compose/ha.js');
const { k8sFailoverBackend } = await import('../../../src/failover.js');

const SYSID = '7412345678901234567';
const PRIMARY_IP = '10.0.0.1';
const STANDBY_IP = '10.0.0.9';

const standbyState = (planned: boolean) => ({
  inRecovery: true,
  systemIdentifier: SYSID,
  replayLsn: '0/3000060',
  receiverStatus: planned ? 'streaming' : null,
  lastMsgAgeS: planned ? 1 : null,
});
const primaryState = () => ({
  inRecovery: false,
  systemIdentifier: SYSID,
  replayLsn: '0/3000060',
  receiverStatus: null,
  lastMsgAgeS: null,
});

type Scenario = {
  planned: boolean;
  promote?: 'promoted' | 'not-issued' | 'unknown';
  /** Whether the old primary's writers stop after the promote (unplanned). */
  oldPrimaryStops?: boolean;
  dns?: 'managed' | 'manual' | 'fails';
  catchUpThrows?: boolean;
};

/** The flow's own seams: the same for both tiers. */
const flowDeps = () => ({
  liftStranded: async () => {},
  fenceWrites: async () => {},
  unfenceWrites: async () => true,
  assertUnfenced: async () => {},
  writeMarker: () => {},
  clearMarker: () => {},
  writeJournal: async () => 'journal-id',
  clearJournal: async () => {},
  confirmUnproven: async () => {},
  swapRoles: () => {},
  recordFence: () => {},
  reconcileRetired: async () => ({ fenced: [], unreachable: [] }),
});

const catchUpOf = (o: Scenario) => async () => {
  if (o.catchUpThrows) throw new Error('standby did not replay 0/3000060 within 120s');
  return { caughtUp: true, primaryLsn: '0/3000060' };
};

function composeBackend(o: Scenario) {
  const envConfig = {
    deployMode: 'compose-ha',
    domain: 'app.example.com',
    region: 'nbg1',
    replication: 'streaming',
    deployedAt: '2026-10-01T00:00:00.000Z',
    ...(o.dns !== 'manual' && { dns: { provider: 'cloudflare', zoneId: 'zone-1' } }),
    servers: [
      { name: 'myapp-prod-primary', stack: 'prod-primary', ip: PRIMARY_IP, region: 'nbg1' },
      { name: 'myapp-prod-standby', stack: 'prod-standby', ip: STANDBY_IP, region: 'ash' },
    ],
    ha: {
      enabled: true,
      systemIdentifier: SYSID,
      primary: { stack: 'prod-primary' },
      standby: { stack: 'prod-standby' },
    },
  };
  const backend = composeFailoverBackend({
    envName: 'prod',
    envConfig,
    projectConfig: { projectName: 'myapp' },
    deps: {
      keyExists: () => true,
      isPrimaryReachable: async () => o.planned,
      probeRoleBind: async () => true,
      readState: async (ip: string) =>
        ip === PRIMARY_IP ? primaryState() : standbyState(o.planned),
      psql: () => async () => '',
      catchUp: catchUpOf(o),
      reseed: async () => {},
      recordSeeded: () => {},
      promote: async () => o.promote ?? 'promoted',
      stopWriters: async () => ({ ok: true, stopped: ['myapp-app'] }),
      startWriters: async () => true,
      fenceOldPrimary: async () => ({ ok: o.oldPrimaryStops ?? true, reached: false }),
      flipDns: async () =>
        o.dns === 'fails'
          ? { ok: false, reason: 'the provider kept the old record' }
          : { ok: true },
      writeFence: async () => ({ ok: true }),
      armWalgRole: async () => {},
      roleRun: argvOver(
        async (_ip: string, _k: string, cmd: string) => composeRoleReply(cmd) ?? '',
      ),
      restoreWalgRole: async () => ({ ok: true }),
      pushBaseBackup: async () => ({ name: 'base_000000020000000000000004' }),
      waitForDns: async () => true,
      // biome-ignore lint/suspicious/noExplicitAny: injected test deps bag.
    } as any,
  });
  return { backend, envConfig };
}

function k8sBackend(o: Scenario) {
  const envConfig = {
    domain: 'app.example.com',
    region: 'nbg1',
    secondaryRegion: 'ash',
    replication: 'streaming',
    deployedAt: '2026-10-01T00:00:00.000Z',
    ha: {
      primary: { masterIp: PRIMARY_IP },
      standby: { masterIp: STANDBY_IP },
      systemIdentifier: SYSID,
    },
  };
  let flippedTo: string | null = null;
  const strategy =
    o.dns === 'manual'
      ? {}
      : {
          updateDns: async (_a: unknown, domain: string, ip: string) => {
            flippedTo = ip;
            return o.dns === 'fails' ? {} : writtenFlip(domain, ip);
          },
          readDns: async (_a: unknown, name: string) => listedFlip(name, flippedTo),
        };
  const backend = k8sFailoverBackend({
    envName: 'prod',
    envConfig,
    projectConfig: {},
    parsed: { serverType: null },
    servers: {
      primary: { ip: PRIMARY_IP, floatingIp: PRIMARY_IP, region: 'nbg1' },
      standby: { ip: STANDBY_IP, floatingIp: STANDBY_IP, region: 'ash' },
    },
    sshKeyPath: '/fake/key',
    strategy,
    auth: null,
    deps: {
      preflight: async () => ({
        workerSpec: { count: 2, serverType: 'cx23' },
        scaleUpList: [{ name: 'app', namespace: 'vibecarbon', replicas: 2 }],
        creds: {},
      }),
      assertStandbyImage: async () => 'sha256:aa',
      provision: async () => ({ provisioned: true }),
      isPrimaryReady: async () => o.planned,
      readStandbyState: async () => standbyState(o.planned),
      readPrimaryState: async () => primaryState(),
      scale: async (_ip: string, _k: string, _l: unknown, _r: unknown, label: string) =>
        /^scale-down old primary/.test(label) && o.oldPrimaryStops === false
          ? { reached: false, failed: ['vibecarbon/app'] }
          : { reached: true, failed: [] },
      psql: () => async () => '',
      confirmQuiesced: async () => ({ ok: true }),
      catchUp: catchUpOf(o),
      reseed: async () => {},
      assertReseedCapable: async () => {},
      promote: async () => o.promote ?? 'promoted',
      kubectl: async (_ip: string, argv: string[]) => k8sRoleReply(argv) ?? '',
      armWalgRole: async () => {},
      restoreWalgRole: async () => ({ promoted: { ok: true }, demoted: { ok: true } }),
      gate: async () => {},
      restoreTls: async () => ({ restored: [] }),
      promoteIssuer: async () => ({ patched: [] }),
      tlsSnapshotInputs: async () => null,
      addonRollouts: async () => ({ notReady: [] }),
      writeFence: async () => ({ ok: true }),
      pushBaseBackup: async () => ({ name: 'base_000000020000000000000004' }),
      // biome-ignore lint/suspicious/noExplicitAny: injected test deps bag.
    } as any,
  });
  return { backend, envConfig };
}

/** The backend, recording each hook the flow calls (by name, in order). */
function recording<T extends object>(backend: T, calls: string[]): T {
  return new Proxy(backend, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return value.apply(target, args);
      };
    },
  });
}

const tracker = { spinner: () => ({ start() {}, stop() {}, message() {} }) };

/** Run the one flow with a tier's backend: its hook calls, what it printed, and its error. */
async function run(build: typeof composeBackend, o: Scenario) {
  const calls: string[] = [];
  const printed: string[] = [];
  const capture = (msg: unknown) => {
    printed.push(String(msg));
  };
  for (const level of ['info', 'warn', 'error', 'success', 'message'] as const) {
    vi.spyOn(p.log, level).mockImplementation(capture);
  }
  const { backend, envConfig } = build(o);
  let error: Error | null = null;
  try {
    await runFailover({
      environment: 'prod',
      envConfig,
      projectConfig: { projectName: 'myapp' },
      parsed: { yes: true, dryRun: false },
      tracker,
      backend: recording(backend, calls),
      deps: flowDeps(),
    });
  } catch (err) {
    error = err as Error;
  }
  vi.restoreAllMocks();
  return { calls, printed: printed.join('\n'), error };
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** The hooks a completed planned failover calls, in the flow's order. */
const PLANNED_PHASES = [
  'prepare',
  'primaryReachable',
  'assertStandbyFit',
  'psql',
  'readStandby',
  'readPrimary',
  'provision',
  'stopPrimaryWriters',
  'catchUp',
  'reseed',
  'armStandby',
  'promote',
  'writeBackupFence',
  'checkWalgRole',
  'startPromotedApp',
  'awaitServing',
  'startAddons',
  'retireOldPrimary',
  'flipDns',
  'armAcme',
  'swapRecord',
  'afterSwap',
  'pushBaseBackup',
  'recoveryLines',
  'reportSizes',
];

const SCENARIOS: Array<[string, Scenario]> = [
  ['planned', { planned: true }],
  ['unplanned', { planned: false }],
  [
    'planned, the promote never sent (abort, fence lifted)',
    { planned: true, promote: 'not-issued' },
  ],
  ['unplanned, the promote unconfirmed', { planned: false, promote: 'unknown' }],
  ['unplanned, the old primary does not stop', { planned: false, oldPrimaryStops: false }],
  ['planned, the catch-up times out', { planned: true, catchUpThrows: true }],
  ['manual DNS', { planned: true, dns: 'manual' }],
  ['DNS not confirmed', { planned: true, dns: 'fails' }],
];

describe('one failover flow: both tiers call the same phases in the same order', () => {
  it.each(SCENARIOS)('%s', async (_name, scenario) => {
    const compose = await run(composeBackend, scenario);
    const k8s = await run(k8sBackend, scenario);
    expect(compose.calls.length).toBeGreaterThan(5);
    expect(k8s.calls).toEqual(compose.calls);
    expect(k8s.error?.constructor).toBe(compose.error?.constructor);
  });

  it('a completed planned failover runs every phase, in this order, on both tiers', async () => {
    for (const build of [composeBackend, k8sBackend]) {
      const { calls, error } = await run(build, { planned: true });
      expect(error).toBeNull();
      expect(calls).toEqual(PLANNED_PHASES);
    }
  });

  it('unplanned: nothing fenced or caught up, and the old primary is stopped after the serve gate', async () => {
    for (const build of [composeBackend, k8sBackend]) {
      const { calls, error } = await run(build, { planned: false });
      expect(error).toBeNull();
      expect(calls).not.toContain('stopPrimaryWriters');
      expect(calls).not.toContain('catchUp');
      expect(calls).not.toContain('readPrimary');
      expect(calls.indexOf('stopOldPrimary')).toBeGreaterThan(calls.indexOf('awaitServing'));
      expect(calls.indexOf('stopOldPrimary')).toBeLessThan(calls.indexOf('startAddons'));
    }
  });
});

describe('the differences that were drift, now the safer side on both tiers', () => {
  it('an unconfirmed unplanned promote stops the old primary before the error (k8s did not)', async () => {
    for (const build of [composeBackend, k8sBackend]) {
      const { calls, error } = await run(build, { planned: false, promote: 'unknown' });
      expect(calls.slice(-2)).toEqual(['promote', 'stopOldPrimary']);
      expect(error?.message).toMatch(/promot/i);
      expect(calls).not.toContain('flipDns');
    }
  });

  it('a failed old-primary stop warns SPLIT-BRAIN with the manual stop (k8s was silent)', async () => {
    for (const build of [composeBackend, k8sBackend]) {
      const { calls, printed } = await run(build, { planned: false, oldPrimaryStops: false });
      expect(printed).toMatch(
        new RegExp(
          `Could not stop services on the old primary \\(${PRIMARY_IP}\\)\\. SPLIT-BRAIN RISK`,
        ),
      );
      expect(calls).toContain('stopWritersHint');
      expect(printed).toContain(`ssh root@${PRIMARY_IP} `);
    }
  });

  it('a catch-up that times out aborts as `Failover aborted:` and lifts the fence', async () => {
    for (const build of [composeBackend, k8sBackend]) {
      const { calls, error } = await run(build, { planned: true, catchUpThrows: true });
      expect(error?.message).toBe('Failover aborted: standby did not replay 0/3000060 within 120s');
      expect(calls).toContain('restartPrimaryWriters');
      expect(calls).not.toContain('promote');
    }
  });

  it('DNS not confirmed: the recovery instructions still print, then the DNS error', async () => {
    for (const build of [composeBackend, k8sBackend]) {
      const { calls, printed, error } = await run(build, { planned: true, dns: 'fails' });
      expect(printed).toContain('DNS still points at the old primary');
      expect(printed).toContain('Recovery instructions:');
      expect(calls).toContain('recoveryLines');
      expect(calls).not.toContain('pushBaseBackup');
      expect(error?.name).toBe('FailoverDnsError');
    }
  });

  it('manual DNS: both tiers print the record to change, then the recovery instructions', async () => {
    for (const build of [composeBackend, k8sBackend]) {
      const { calls, printed, error } = await run(build, { planned: true, dns: 'manual' });
      expect(error).toBeNull();
      expect(calls).not.toContain('flipDns');
      expect(printed).toContain('Standby region activated');
      expect(printed).toContain(`Update the A record for app.example.com to`);
      expect(printed).toContain(STANDBY_IP);
      expect(printed.indexOf('Standby region activated')).toBeLessThan(
        printed.indexOf('Recovery instructions:'),
      );
    }
  });
});
