/**
 * compose-HA failover state matrix (HA-correctness Task 2, C1 compose + C2).
 *
 * The compose-HA failover had the same C1 hole as k8s: after a failed
 * `pg_promote` it accepted `pg_is_in_recovery() = 'f'` as "promoted", which is
 * also true of an old primary on a failback, an unseeded standby, or a promote
 * that landed after a previous run gave up. It now goes through the shared
 * guard: `assertFailoverPreconditions` before any write, the journal right
 * before the promote, and an unconfirmed promote keeps the old primary fenced.
 *
 * C2: after one compose failover the roles are swapped in config and the
 * retired node is frozen at the failover. A second failover before a deploy
 * has reconverged the pair is refused before any ssh call; once reconverged,
 * the reseed dials the role primary's own tunnel address (its birth stack's,
 * wgIpOf), never a fixed 10.99.0.1.
 *
 * The guard reads, reseed, journal, promote, fence and swap are injected seams;
 * the post-promote steps run against the mocked compose ssh layer.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readProjectConfigFile } from '../../../src/lib/config.js';
import { createTempDir } from '../../_shared/temp-dir.js';

// The first base backup on the new timeline has its own tests
// (tests/unit/walg/post-promote-backup-census.test.ts, the step-order census);
// here it lands.
vi.mock('../../../src/lib/walg/post-promote-backup.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  pushBaseBackupAfterPromote: vi.fn(async () => ({ name: 'base_000000020000000000000004' })),
}));

const sshCalls: Array<{ ip: string; command: string }> = [];
let sshOverride: ((c: string) => string | Error | undefined) | undefined;
let addonStartResult: string | false = '';

const WALG_AUDIT_PASS = [
  'WALG_AUDIT=probed',
  'WALG_AUDIT_PREFIX=s3://bucket/backups/myapp/walg',
  'WALG_AUDIT_RC=0',
  'WALG_AUDIT_ARCHIVER=3|0|000000010000000000000003||2026-07-30 12:00:00+00||f',
  'WALG_AUDIT_LIST_BEGIN',
  '[{"backup_name":"base_000000010000000000000002","time":"2026-07-30T12:00:00Z"}]',
  'WALG_AUDIT_LIST_END',
].join('\n');

/** Each node's wal-g role file, written and read through the real role shells. */
const roleFiles = new Map<string, string>();

/** The role-file surface: a write sets the node's file, a read answers it. */
async function roleSurface(ip: string, command: string): Promise<string | undefined> {
  const { composeRoleWriteOf } = await import('../helpers/compose-role-ssh.js');
  const wrote = composeRoleWriteOf(command);
  if (wrote) {
    roleFiles.set(ip, wrote);
    return `WALG_ROLE_FILE=${wrote}\n`;
  }
  if (command.includes('.vibecarbon-role') && command.includes('WALG_ROLE_FILE')) {
    return `WALG_ROLE_FILE=${roleFiles.get(ip) ?? ''}\n`;
  }
  return undefined;
}

// The role-file writes go through ssh.js's argv sshRun (writeComposeWalgRole).
vi.mock('../../../src/lib/ssh.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  const { assertSshRunArgv } = await import('../../_shared/ssh-contract.js');
  return {
    ...actual,
    sshRun: vi.fn(async (ip: string, _k: string, argv: unknown) => {
      assertSshRunArgv(argv);
      const command = argv.join(' ');
      sshCalls.push({ ip, command });
      return (await roleSurface(ip, command)) ?? '';
    }),
  };
});

vi.mock('../../../src/lib/deploy/compose/index.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  const rec = async (ip: string, _k: string, command: unknown) => {
    const c = String(command);
    sshCalls.push({ ip, command: c });
    const over = sshOverride?.(c);
    if (over instanceof Error) throw over;
    if (over !== undefined) return over;
    const role = await roleSurface(ip, c);
    if (role !== undefined) return role;
    if (c.includes('WALG_AUDIT')) return WALG_AUDIT_PASS;
    if (c.includes('%{http_code}')) return 'app=200';
    if (c.includes('FENCE_DONE')) return 'STOPPED fake\nFENCE_DONE';
    if (c.includes('&& sh vc-compose up -d --no-deps n8n')) return addonStartResult;
    return '';
  };
  const recChecked = async (ip: string, k: string, command: unknown) => rec(ip, k, command);
  return {
    ...actual,
    sshRun: vi.fn(rec),
    sshRunAsync: vi.fn(rec),
    sshRunChecked: vi.fn(recChecked),
  };
});

// The ACME arm and disarm (acme-role.js) write ACME_DISARMED_CA_SERVER into a
// node's .env: recorded here by node and value (empty arms, the URL disarms).
let onMergeEnv: ((ip: string, values: Record<string, string>) => void) | undefined;
// The arm's .env write fails (the node is reachable only until the recreate).
let armMergeFails = false;
vi.mock('../../../src/lib/deploy/utils.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    mergeRemoteDotenv: vi.fn(
      async (ip: string, _ssh: string, _dir: string, values: Record<string, string>) => {
        onMergeEnv?.(ip, values);
        if (armMergeFails && values[ACME_DISARM_ENV] === '')
          throw new Error('ssh: connection reset');
      },
    ),
  };
});

vi.mock('node:fs', async (orig) => {
  const actual = (await orig()) as typeof import('node:fs');
  // Every path exists (keys, known_hosts), except the project's state file,
  // which answers for itself: the config writer asks before it replaces it.
  return {
    ...actual,
    existsSync: (path: string) => !String(path).endsWith('state.json') || actual.existsSync(path),
  };
});

// What the trusted-TLS gate and the certificate restore answer (per row).
const tlsGate = { trusted: true };
const restoreAnswer = { restored: false };

// Managed-DNS rows: the token resolves unless a row says otherwise, and the
// trusted-TLS gate never touches the network.
let dnsToken = 'dns-token';
vi.mock('../../../src/lib/dns-provider.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, resolveDnsToken: () => dnsToken };
});
vi.mock('../../../src/lib/deploy/tls-ready.js', () => ({
  TLS_FIRST_LOOK_BUDGET_MS: 180_000,
  waitForTrustedTls: async () =>
    tlsGate.trusted
      ? { trusted: true, elapsedMs: 0 }
      : { trusted: false, elapsedMs: 0, reason: 'no certificate yet' },
}));

// The saved-certificate restore on the promoted node (tls-restore tests own
// its behaviour); here, where and with what the failover calls it.
let onTlsRestore: (() => void) | undefined;
vi.mock('../../../src/lib/deploy/compose/tls-restore.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  restoreFailoverTls: vi.fn(async () => {
    onTlsRestore?.();
    return restoreAnswer.restored
      ? { restored: true, reason: 'restored', line: 'TLS certificate restored.' }
      : {
          restored: false,
          reason: 'no recorded CA',
          line: 'TLS certificate not restored (no recorded CA).',
        };
  }),
}));

const { ACME_DISARM_ENV } = await import('../../../src/lib/deploy/acme-role.js');
const composeSsh = await import('../../../src/lib/deploy/compose/index.js');
const { restoreFailoverTls } = await import('../../../src/lib/deploy/compose/tls-restore.js');
const {
  failoverComposeHA,
  flipComposeDns,
  promoteComposeStandby,
  stopOldPrimaryApp,
  swapComposeHaRoles,
} = await import('../../../src/lib/deploy/compose/ha.js');
const { FailoverRefusedError } = await import('../../../src/lib/deploy/failover-guard.js');
const { liftStrandedWriteFence } = await import('../../../src/lib/deploy/write-fence.js');

const SYSID = '7412345678901234567';
const OTHER_SYSID = '7499999999999999999';
const PRIMARY_IP = '10.0.0.1';
const STANDBY_IP = '10.0.0.2';

type State = {
  inRecovery: boolean | null;
  systemIdentifier: string | null;
  replayLsn: string | null;
  receiverStatus: string | null;
  lastMsgAgeS: number | null;
};

const replica = (over: Partial<State> = {}): State => ({
  inRecovery: true,
  systemIdentifier: SYSID,
  replayLsn: '0/3000060',
  receiverStatus: 'streaming',
  lastMsgAgeS: 1,
  ...over,
});
const primaryDb = (over: Partial<State> = {}): State =>
  replica({ inRecovery: false, receiverStatus: null, lastMsgAgeS: null, ...over });

/** A compose-HA env exactly as a streaming deploy leaves it. */
const baseEnvConfig = (over: Record<string, unknown> = {}) => ({
  deployMode: 'compose-ha',
  region: 'nbg1',
  secondaryRegion: 'ash',
  replication: 'streaming',
  deployedAt: '2026-10-01T00:00:00.000Z',
  servers: [
    { name: 'myapp-prod-primary', role: 'primary', ip: PRIMARY_IP, region: 'nbg1' },
    { name: 'myapp-prod-standby', role: 'standby', ip: STANDBY_IP, region: 'ash' },
  ],
  ...over,
  ha: {
    enabled: true,
    failoverRegion: 'ash',
    systemIdentifier: SYSID,
    ...((over.ha as Record<string, unknown>) ?? {}),
  },
});

interface RunOpts {
  envConfig?: Record<string, unknown>;
  primaryReachable?: boolean;
  standbyState?: State;
  /** The standby's reading after a reseed (default: the same database, in recovery). */
  seededState?: State;
  primaryState?: State;
  promoteVerdict?: 'promoted' | 'not-issued' | 'unknown';
  promoteThrows?: boolean;
  flags?: { forceUnproven?: boolean; allowDegraded?: boolean };
  /** The catch-up gate throws (a streaming standby missed the deadline). */
  catchUpThrows?: boolean;
  /** The pre-promote writer stop (docker stop) cannot be confirmed. */
  fenceFails?: boolean;
  /** The database write fence cannot be proven. */
  dbFenceThrows?: boolean;
  /** The reseeded standby still carries the fence. */
  standbyFenced?: boolean;
  /** Whether lifting a stranded fence succeeds. */
  liftSucceeds?: boolean;
  /** The journal write throws. */
  journalThrows?: boolean;
  /** The journal clear throws. */
  clearJournalThrows?: boolean;
  /** What the managed-DNS flip reports (default: flipped and verified). */
  dnsFlip?: { ok: true } | { ok: false; reason: string };
  /** Whether public resolvers show the promoted node before the arm (default: yes). */
  dnsPropagates?: boolean;
  /** The arm's .env write fails, so the arm reports a failure. */
  armFails?: boolean;
  /** A saved certificate was restored before the flip. */
  tlsRestored?: boolean;
  /** The trusted-TLS gate sees a trusted certificate (default: yes). */
  tlsTrusted?: boolean;
  /** Pass no seams at all (the real ssh-backed defaults run). */
  noSeams?: boolean;
  /** Drop the fenceOldPrimary seam so the real default (ssh-backed) fence runs. */
  realFence?: boolean;
}

async function run(opts: RunOpts = {}) {
  const {
    envConfig = baseEnvConfig(),
    primaryReachable = false,
    // A dead primary stops streaming; one still streaming fresh WAL is alive
    // (R8, classify-failover.test.ts), so unplanned rows default to no receiver.
    standbyState = opts.primaryReachable
      ? replica()
      : replica({ receiverStatus: null, lastMsgAgeS: null }),
    seededState = replica(),
    primaryState = primaryDb(),
    promoteVerdict = 'promoted',
    promoteThrows = false,
    flags = {},
    catchUpThrows = false,
    fenceFails = false,
    dbFenceThrows = false,
    standbyFenced = false,
    liftSucceeds = true,
    journalThrows = false,
    clearJournalThrows = false,
    dnsFlip = { ok: true as const },
    dnsPropagates = true,
    noSeams = false,
    realFence = false,
    armFails = false,
    tlsRestored = false,
    tlsTrusted = true,
  } = opts;
  armMergeFails = armFails;
  restoreAnswer.restored = tlsRestored;
  tlsGate.trusted = tlsTrusted;
  const stops: string[] = [];
  const order: string[] = [];
  onTlsRestore = () => order.push('tlsRestore');
  onMergeEnv = (ip, values) => {
    if (!(ACME_DISARM_ENV in values)) return;
    const step = values[ACME_DISARM_ENV] ? 'disarmAcme' : 'armAcme';
    order.push(`${step}@${ip === STANDBY_IP ? 'standby' : ip === PRIMARY_IP ? 'primary' : ip}`);
  };
  const captured: Record<string, unknown> = {};
  let reseeded = false;
  const deps = {
    isPrimaryReachable: async () => primaryReachable,
    // The db containers bind the role directory (compose-ha-failover-role-bind
    // owns the refusal when they do not).
    probeRoleBind: async () => true,
    readState: async (ip: string) => {
      if (ip === PRIMARY_IP) {
        order.push('readPrimary');
        return primaryState;
      }
      order.push('readStandby');
      return reseeded ? seededState : standbyState;
    },
    reseed: async (
      standbyIp: string,
      primaryIp: string,
      _key: string,
      _project: string,
      reseedOpts: unknown,
    ) => {
      order.push('reseed');
      captured.reseedArgs = [standbyIp, primaryIp];
      captured.reseedOpts = reseedOpts;
      reseeded = true;
      return true;
    },
    recordSeeded: (_ctx: unknown, sysid: string) => {
      order.push('recordSeeded');
      captured.recordedSysid = sysid;
    },
    clearJournal: async () => {
      order.push('clearJournal');
      if (clearJournalThrows) throw new Error('config save failed');
    },
    writeJournal: async (_ctx: unknown, journal: Record<string, unknown>) => {
      if (journalThrows) throw new Error('config save failed');
      order.push('journal');
      captured.journal = journal;
      return 'journal-id';
    },
    promote: async () => {
      order.push('promote');
      if (promoteThrows) throw new Error('ssh dropped');
      return promoteVerdict;
    },
    catchUp: async (o: { isStreaming: () => Promise<boolean> }) => {
      order.push('catchUp');
      if (catchUpThrows) {
        throw new Error("zero-data-loss gate: the standby did not replay the primary's final WAL");
      }
      const streaming = await o.isStreaming();
      return { caughtUp: streaming, lagBytes: streaming ? 0 : null, primaryLsn: '0/3000060' };
    },
    stopWriters: async (ip: string) => {
      order.push('stopWriters');
      captured.stoppedIp = ip;
      return { ok: !fenceFails, stopped: ['myapp-app'] };
    },
    fenceWrites: async () => {
      order.push('dbFence');
      if (dbFenceThrows) throw new Error('write fence: 1 client session(s) outlived it');
    },
    unfenceWrites: async () => {
      order.push('dbUnfence');
      return true;
    },
    startWriters: async (ip: string, _k: string, containers: string[]) => {
      order.push('startWriters');
      captured.startedIp = ip;
      captured.started = containers;
      return true;
    },
    writeMarker: (_ctx: unknown, m: { node: string; ip: string }) => {
      order.push('marker');
      captured.marker = m;
    },
    clearMarker: () => {
      order.push('clearMarker');
    },
    liftStranded: (o: Parameters<typeof liftStrandedWriteFence>[0]) =>
      liftStrandedWriteFence({
        ...o,
        deps: {
          unfence: async () => {
            order.push('liftStranded');
            return liftSucceeds;
          },
          clearMarker: () => {
            order.push('clearMarker');
          },
        },
      }),
    assertUnfenced: async () => {
      order.push('assertUnfenced');
      if (standbyFenced) throw new Error('the reseeded standby carries the write fence');
    },
    fenceOldPrimary: async (ip: string, key: string, project: string, services: string[]) => {
      order.push('fence');
      captured.fencedIp = ip;
      captured.addonStartedBeforeFence = sshCalls.some((c) =>
        c.command.includes('&& sh vc-compose up -d --no-deps'),
      );
      return realFence
        ? stopOldPrimaryApp(ip, key, project, services)
        : { ok: true, reached: true };
    },
    confirmUnproven: async () => {
      order.push('confirmUnproven');
    },
    flipDns: async (_env: unknown, ip: string) => {
      order.push('dns');
      captured.dnsIp = ip;
      return dnsFlip;
    },
    swapRoles: (_env: string, o?: { override?: string }) => {
      order.push('swap');
      captured.swapOverride = o?.override;
    },
    waitForDns: async (domain: string, ip: string, timeoutMs: number) => {
      order.push('dnsWait');
      captured.dnsWait = [domain, ip, timeoutMs];
      return dnsPropagates;
    },
    // The backup-prefix fence write (backup-fence.test.ts pins its place).
    writeFence: async () => ({ ok: true }),
    recordFence: () => {},
    reconcileRetired: async () => {
      order.push('fenceRetired');
      return { fenced: [], unreachable: [] };
    },
  };
  const projectConfig = { projectName: 'myapp', environments: { prod: envConfig } };
  const parsed = { yes: true, dryRun: false, ...flags };
  const tracker = {
    spinner: () => ({
      start() {},
      stop(m?: string) {
        if (m) stops.push(m);
      },
      message() {},
    }),
  };
  let thrown: Error | undefined;
  try {
    await failoverComposeHA(
      'prod',
      envConfig,
      projectConfig,
      parsed,
      tracker,
      // biome-ignore lint/suspicious/noExplicitAny: injected test deps bag.
      (noSeams ? undefined : deps) as any,
    );
  } catch (err) {
    thrown = err as Error;
  }
  return { order, captured, thrown, stops };
}

/** Steps a refusal must never reach. */
const MUTATIONS = [
  'stopWriters',
  'dbFence',
  'dbUnfence',
  'startWriters',
  'reseed',
  'journal',
  'promote',
  'fence',
  'swap',
  'fenceRetired',
];
function expectNoMutation(order: string[]) {
  for (const step of MUTATIONS) expect(order, `refusal reached ${step}`).not.toContain(step);
  expect(sshCalls, 'a refusal ran a remote command').toEqual([]);
}

beforeEach(() => {
  sshCalls.length = 0;
  sshOverride = undefined;
  addonStartResult = '';
  roleFiles.clear();
});
afterEach(() => {
  vi.clearAllMocks();
  armMergeFails = false;
  restoreAnswer.restored = false;
  tlsGate.trusted = true;
});

describe('failoverComposeHA state matrix', () => {
  it('a proven replica promotes: the journal goes down immediately before the promote, the swap clears it', async () => {
    const { order, captured, thrown } = await run();
    expect(thrown).toBeUndefined();
    expect(order.indexOf('journal')).toBe(order.indexOf('promote') - 1);
    expect(captured.journal).toEqual({
      target: 'standby',
      primaryLsn: null,
      systemIdentifier: SYSID,
    });
    expect(order).toContain('swap');
    // The old primary's app is stopped only after the promote was proven.
    expect(order.indexOf('fence')).toBeGreaterThan(order.indexOf('promote'));
    // The post-promote steps ran on the promoted node.
    expect(
      sshCalls.some((c) => c.ip === STANDBY_IP && c.command === 'docker restart myapp-app'),
    ).toBe(true);
  });

  it('restores the saved certificate on the promoted node, from the env record, before the DNS flip', async () => {
    const envConfig = baseEnvConfig({
      domain: 'app.example.com',
      dns: { provider: 'cloudflare', zoneId: 'z1' },
      tls: { ca: 'prod' },
    });
    const { order, thrown } = await run({ envConfig });
    expect(thrown).toBeUndefined();
    expect(restoreFailoverTls).toHaveBeenCalledTimes(1);
    expect(vi.mocked(restoreFailoverTls).mock.calls[0][0]).toMatchObject({
      envName: 'prod',
      envConfig,
      projectName: 'myapp',
      ip: STANDBY_IP,
    });
    expect(order.indexOf('tlsRestore')).toBeGreaterThan(order.indexOf('promote'));
    expect(order).toContain('dns');
    expect(order.indexOf('tlsRestore')).toBeLessThan(order.indexOf('dns'));
  });

  it('starts the enabled primary-only add-ons on the promoted node, no-deps, never the setup jobs', async () => {
    const { thrown } = await run({ envConfig: baseEnvConfig({ n8n: true }) });
    expect(thrown).toBeUndefined();
    const starts = sshCalls.filter((c) => c.command.includes('&& sh vc-compose up -d --no-deps'));
    expect(starts).toHaveLength(1);
    expect(starts[0].ip).toBe(STANDBY_IP);
    expect(starts[0].command).toContain('up -d --no-deps n8n');
    expect(starts[0].command).not.toContain('setup');
    expect(starts[0].command).not.toContain('app-migrate');
  });

  // I-A1: the promoted node never ran the add-on job, so it had no status
  // file: `vibecarbon status` and the e2e check would wait on nothing. The
  // failover runs the same job there (promoted mode: no setups), detached.
  const isJobStart = (c: { command: string }) =>
    c.command.includes('addons-start.sh promoted') && c.command.includes('setsid nohup');
  it('runs the add-on job (promoted, detached) on the promoted node, after the add-on start', async () => {
    const { thrown } = await run({ envConfig: baseEnvConfig({ n8n: true }) });
    expect(thrown).toBeUndefined();
    const job = sshCalls.findIndex(isJobStart);
    expect(job).toBeGreaterThan(-1);
    expect(sshCalls[job].ip).toBe(STANDBY_IP);
    expect(job).toBeGreaterThan(
      sshCalls.findIndex((c) => c.command.includes('&& sh vc-compose up -d --no-deps n8n')),
    );
  });

  it('runs the add-on job with no primary-only add-on enabled too (it records the rest)', async () => {
    const { thrown } = await run({ envConfig: baseEnvConfig({}) });
    expect(thrown).toBeUndefined();
    expect(sshCalls.filter(isJobStart).map((c) => c.ip)).toEqual([STANDBY_IP]);
  });

  it('old primary writers will not stop: no add-on job either (it would start them)', async () => {
    const p = await import('@clack/prompts');
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    sshOverride = (c) =>
      c.includes('docker stop "$c"')
        ? 'STOPPED myapp-app\nFAILED myapp-n8n\nFENCE_DONE'
        : undefined;
    await run({ envConfig: baseEnvConfig({ n8n: true }), realFence: true });
    expect(sshCalls.some(isJobStart)).toBe(false);
    warn.mockRestore();
  });

  it('an add-on start that fails warns with the exact command and the failover continues', async () => {
    const p = await import('@clack/prompts');
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    addonStartResult = false;
    const { order, thrown } = await run({ envConfig: baseEnvConfig({ n8n: true }) });
    expect(thrown).toBeUndefined();
    expect(order).toContain('swap');
    const start = sshCalls.find((c) => c.command.includes('&& sh vc-compose up -d --no-deps n8n'));
    const warned = warn.mock.calls.map((c) => String(c[0]));
    expect(
      warned.some(
        (w) => w.includes('primary-only add-ons') && w.includes(start?.command as string),
      ),
    ).toBe(true);
    warn.mockRestore();
  });

  it('the default fence skips an absent add-on container: no split-brain warning, the app still stops', async () => {
    const p = await import('@clack/prompts');
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    sshOverride = (c) =>
      c.includes('docker stop "$c"') ? 'STOPPED myapp-app\nFENCE_DONE' : undefined;
    const { order, thrown } = await run({
      envConfig: baseEnvConfig({ n8n: true }),
      realFence: true,
    });
    expect(thrown).toBeUndefined();
    expect(order).toContain('fence');
    const fence = sshCalls.find(
      (c) => c.ip === PRIMARY_IP && c.command.includes('for c in myapp-app myapp-n8n;'),
    );
    expect(fence?.command).toContain('docker container inspect');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('SPLIT-BRAIN'))).toBe(false);
    warn.mockRestore();
  });

  it('the default fence warns split-brain only when a running container will not stop', async () => {
    const p = await import('@clack/prompts');
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    sshOverride = (c) =>
      c.includes('docker stop "$c"') ? 'FAILED myapp-app\nFENCE_DONE' : undefined;
    await run({ envConfig: baseEnvConfig({ n8n: true }), realFence: true });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('SPLIT-BRAIN'))).toBe(true);
    warn.mockRestore();
  });

  it('unplanned: the primary-only add-ons start only after the old primary writer stop', async () => {
    // Two reachable n8n instances would both fire cron and webhooks, so the
    // promoted node starts its own only once the old primary's are stopped
    // (or the stop attempt found it unreachable).
    const { order, captured, thrown } = await run({ envConfig: baseEnvConfig({ n8n: true }) });
    expect(thrown).toBeUndefined();
    expect(order).toContain('fence');
    expect(captured.addonStartedBeforeFence).toBe(false);
    expect(sshCalls.some((c) => c.command.includes('&& sh vc-compose up -d --no-deps n8n'))).toBe(
      true,
    );
  });

  it('planned: the add-ons start after the pre-promote writer stop and the app restart', async () => {
    const { order, thrown } = await run({
      primaryReachable: true,
      envConfig: baseEnvConfig({ n8n: true }),
    });
    expect(thrown).toBeUndefined();
    expect(order.indexOf('stopWriters')).toBeLessThan(order.indexOf('promote'));
    const restart = sshCalls.findIndex((c) => c.command === 'docker restart myapp-app');
    const start = sshCalls.findIndex((c) => c.command.includes('&& sh vc-compose up -d --no-deps'));
    expect(restart).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(restart);
  });

  it('a promoted node whose role file does not read primary says the next reconcile holds the add-ons at zero', async () => {
    const p = await import('@clack/prompts');
    const error = vi.spyOn(p.log, 'error').mockImplementation(() => {});
    // The arm's own read-back landed; the post-promote read finds standby.
    sshOverride = (c) =>
      c.includes('.vibecarbon-role') && !c.includes('walg-role.tmp')
        ? 'WALG_ROLE_FILE=standby'
        : undefined;
    const { thrown } = await run({ envConfig: baseEnvConfig({ n8n: true }) });
    expect(thrown?.message).toMatch(/FAILOVER COMPLETED, BACKUPS DID NOT/);
    expect(thrown?.message).toMatch(/reads "standby", not primary/);
    expect(thrown?.message).toMatch(/next reconcile scales n8n back to 0/);
    expect(
      error.mock.calls.some((c) => /next reconcile scales n8n back to 0/.test(String(c[0]))),
    ).toBe(true);
    error.mockRestore();
  });

  it('an audit failure on a role file that reads primary does not claim the add-ons go to zero', async () => {
    const p = await import('@clack/prompts');
    const error = vi.spyOn(p.log, 'error').mockImplementation(() => {});
    sshOverride = (c) =>
      c.includes('WALG_AUDIT')
        ? ['WALG_AUDIT=fail:stale-standby-role', 'WALG_AUDIT_RECOVERY=f'].join('\n')
        : undefined;
    const { thrown } = await run({ envConfig: baseEnvConfig({ n8n: true }) });
    expect(thrown?.message).toMatch(/FAILOVER COMPLETED, BACKUPS DID NOT/);
    expect(thrown?.message).not.toMatch(/next reconcile/);
    error.mockRestore();
  });

  it('unplanned, old primary answers but its writers will not stop: the add-ons are NOT started, the start command is printed', async () => {
    const p = await import('@clack/prompts');
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    sshOverride = (c) =>
      c.includes('docker stop "$c"')
        ? 'STOPPED myapp-app\nFAILED myapp-n8n\nFENCE_DONE'
        : undefined;
    const { thrown } = await run({ envConfig: baseEnvConfig({ n8n: true }), realFence: true });
    expect(thrown).toBeUndefined();
    expect(sshCalls.some((c) => c.command.includes('&& sh vc-compose up -d --no-deps'))).toBe(
      false,
    );
    const warned = warn.mock.calls.map((c) => String(c[0]));
    const hint = warned.find((w) => /Not starting the primary-only add-ons/.test(w));
    expect(hint).toBeDefined();
    expect(hint).toContain(`ssh root@${STANDBY_IP} '`);
    expect(hint).toContain('up -d --no-deps n8n');
    expect(warned.some((w) => w.includes('SPLIT-BRAIN'))).toBe(true);
    warn.mockRestore();
  });

  it('unplanned, old primary unreachable (the stop never ran): the add-ons start as before', async () => {
    const p = await import('@clack/prompts');
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    sshOverride = (c) => (c.includes('docker stop "$c"') ? '' : undefined);
    const { thrown } = await run({ envConfig: baseEnvConfig({ n8n: true }), realFence: true });
    expect(thrown).toBeUndefined();
    expect(
      sshCalls.some(
        (c) => c.ip === STANDBY_IP && c.command.includes('&& sh vc-compose up -d --no-deps n8n'),
      ),
    ).toBe(true);
    expect(warn.mock.calls.some((c) => /Not starting the primary-only/.test(String(c[0])))).toBe(
      false,
    );
    warn.mockRestore();
  });

  it('a run with no add-ons issues no add-on start', async () => {
    await run();
    expect(sshCalls.some((c) => c.command.includes('&& sh vc-compose up -d --no-deps'))).toBe(
      false,
    );
  });

  it('never re-runs app-migrate on the promoted standby (it replicated an already-migrated primary)', async () => {
    await run();
    expect(sshCalls.some((c) => c.command.includes('app-migrate'))).toBe(false);
  });

  it('resume: out of recovery with a journal naming the standby skips reseed and promote, then finishes', async () => {
    // The run that journaled armed the standby before it (D2).
    roleFiles.set(STANDBY_IP, 'primary');
    const { order, thrown } = await run({
      standbyState: replica({ inRecovery: false, receiverStatus: null }),
      envConfig: baseEnvConfig({
        ha: { failoverInFlight: { target: 'standby', systemIdentifier: SYSID } },
      }),
    });
    expect(thrown).toBeUndefined();
    expect(order).not.toContain('reseed');
    expect(order).not.toContain('journal');
    expect(order).not.toContain('promote');
    expect(order).toContain('swap');
    expect(sshCalls.some((c) => c.command === 'docker restart myapp-app')).toBe(true);
  });

  it('out of recovery with no journal refuses: not a replica, nothing touched', async () => {
    const { order, thrown } = await run({
      standbyState: replica({ inRecovery: false, receiverStatus: null }),
    });
    expect(thrown).toBeInstanceOf(FailoverRefusedError);
    expect(thrown?.message).toMatch(/not a replica/);
    expectNoMutation(order);
  });

  it('a degraded env refuses before any write', async () => {
    const { order, thrown } = await run({ envConfig: baseEnvConfig({ replication: 'degraded' }) });
    expect(thrown).toBeInstanceOf(FailoverRefusedError);
    expect(thrown?.message).toMatch(/degraded/);
    expectNoMutation(order);
  });

  it('failback before a reconverging deploy refuses and names vibecarbon deploy', async () => {
    // No stack names on the servers, so the role-swap detector has no identity
    // to read: the guard's lastFailover/deployedAt check is what refuses.
    const { order, thrown } = await run({
      envConfig: baseEnvConfig({
        lastFailover: '2026-10-05T00:00:00.000Z',
        servers: [
          { role: 'primary', ip: PRIMARY_IP, region: 'nbg1' },
          { role: 'standby', ip: STANDBY_IP, region: 'ash' },
        ],
      }),
    });
    expect(thrown).toBeInstanceOf(FailoverRefusedError);
    expect(thrown?.message).toMatch(/vibecarbon deploy/);
    expectNoMutation(order);
  });

  it('a standby holding a different database refuses', async () => {
    const { order, thrown } = await run({
      standbyState: replica({
        systemIdentifier: OTHER_SYSID,
        receiverStatus: null,
        lastMsgAgeS: null,
      }),
    });
    expect(thrown?.message).toMatch(/different database/);
    expectNoMutation(order);
  });

  it('an unreadable standby refuses', async () => {
    const { order, thrown } = await run({
      standbyState: {
        inRecovery: null,
        systemIdentifier: null,
        replayLsn: null,
        receiverStatus: null,
        lastMsgAgeS: null,
      },
    });
    expect(thrown).toBeInstanceOf(FailoverRefusedError);
    expectNoMutation(order);
  });

  it('nothing recorded, unplanned: refuses and names vibecarbon deploy', async () => {
    const envConfig = baseEnvConfig();
    delete (envConfig.ha as Record<string, unknown>).systemIdentifier;
    const { order, thrown } = await run({ envConfig });
    expect(thrown?.message).toMatch(/vibecarbon deploy/);
    expectNoMutation(order);
  });

  it('nothing recorded, planned with a streaming standby: compares live against the primary and promotes', async () => {
    const envConfig = baseEnvConfig();
    delete (envConfig.ha as Record<string, unknown>).systemIdentifier;
    const { order, thrown } = await run({ envConfig, primaryReachable: true });
    expect(thrown).toBeUndefined();
    expect(order.indexOf('readPrimary')).toBeLessThan(order.indexOf('promote'));
    expect(order).toContain('promote');
  });

  it("promote 'unknown' fences the old primary, keeps the journal and stops before DNS and the swap", async () => {
    const { order, captured, thrown } = await run({ promoteVerdict: 'unknown' });
    expect(order).toContain('fence');
    expect(captured.fencedIp).toBe(PRIMARY_IP);
    expect(order).not.toContain('swap');
    expect(thrown?.message).toMatch(/kept fenced/);
    expect(thrown?.message).toMatch(/rerun `vibecarbon failover prod` to finish/);
    // Nothing past the promote ran on the promoted node.
    expect(sshCalls.some((c) => c.command.includes('docker restart'))).toBe(false);
  });

  it("first run, promote 'not-issued': no fence, journal cleared, non-zero exit naming the cause", async () => {
    const { order, thrown } = await run({ promoteVerdict: 'not-issued' });
    expect(order).not.toContain('fence');
    expect(order).toContain('clearJournal');
    expect(order.indexOf('clearJournal')).toBeGreaterThan(order.indexOf('promote'));
    expect(order).not.toContain('swap');
    expect(thrown?.message).toMatch(/no promote was sent/);
    expect(thrown?.message).toContain(STANDBY_IP);
    expect(sshCalls.some((c) => c.command.includes('docker restart'))).toBe(false);
  });

  it("resumed run, promote 'not-issued': an earlier run's promote may land, so it fences and keeps the journal", async () => {
    const { order, thrown } = await run({
      promoteVerdict: 'not-issued',
      envConfig: baseEnvConfig({
        ha: { failoverInFlight: { target: 'standby', systemIdentifier: SYSID } },
      }),
    });
    expect(order).toContain('fence');
    expect(order).not.toContain('clearJournal');
    expect(order).not.toContain('swap');
    expect(thrown?.message).toMatch(/kept fenced/);
  });

  it('resume keeps the override the proof-skipping run recorded', async () => {
    // The run that journaled armed the standby before it (D2).
    roleFiles.set(STANDBY_IP, 'primary');
    const { captured, thrown } = await run({
      standbyState: replica({ inRecovery: false, receiverStatus: null }),
      envConfig: baseEnvConfig({
        ha: {
          failoverInFlight: {
            target: 'standby',
            systemIdentifier: SYSID,
            override: 'force-unproven',
          },
        },
      }),
    });
    expect(thrown).toBeUndefined();
    expect(captured.swapOverride).toBe('force-unproven');
  });

  it('a thrown promote is unconfirmed too: fenced, journal kept, no swap', async () => {
    const { order, thrown } = await run({ promoteThrows: true });
    expect(order).toContain('fence');
    expect(order).not.toContain('swap');
    expect(thrown?.message).toMatch(/kept fenced/);
  });

  it('a standby that is not streaming is reseeded from the reachable primary, and the journal names the seeded identifier', async () => {
    const { order, captured, thrown } = await run({
      primaryReachable: true,
      standbyState: replica({ receiverStatus: null }),
      primaryState: primaryDb(),
      seededState: replica({ receiverStatus: 'streaming' }),
    });
    expect(thrown).toBeUndefined();
    expect(captured.reseedArgs).toEqual([STANDBY_IP, PRIMARY_IP]);
    // Over the primary's own tunnel address: it was born as the -primary stack.
    expect(captured.reseedOpts).toEqual({ primaryHost: '10.99.0.1' });
    // Reseeded from the FENCED primary, after the gate found it not streaming,
    // and proven free of the fence the basebackup copied, before the journal.
    expect(order.indexOf('dbFence')).toBeLessThan(order.indexOf('catchUp'));
    expect(order.indexOf('catchUp')).toBeLessThan(order.indexOf('reseed'));
    expect(order.indexOf('reseed')).toBeLessThan(order.indexOf('recordSeeded'));
    expect(order.indexOf('reseed')).toBeLessThan(order.indexOf('assertUnfenced'));
    expect(order.indexOf('assertUnfenced')).toBeLessThan(order.indexOf('journal'));
    expect(captured.recordedSysid).toBe(SYSID);
    expect((captured.journal as { systemIdentifier: string }).systemIdentifier).toBe(SYSID);
  });

  it('a reseed that leaves the standby unreadable aborts before the journal (nothing promoted)', async () => {
    const { order, thrown } = await run({
      primaryReachable: true,
      standbyState: replica({ receiverStatus: null }),
      seededState: {
        inRecovery: null,
        systemIdentifier: null,
        replayLsn: null,
        receiverStatus: null,
        lastMsgAgeS: null,
      },
    });
    expect(thrown?.message).toMatch(/re-seed/);
    expect(order).not.toContain('journal');
    expect(order).not.toContain('promote');
    // Nothing was promoted: the fence is lifted, database first.
    expect(order.indexOf('dbUnfence')).toBeGreaterThan(order.indexOf('reseed'));
    expect(order.indexOf('startWriters')).toBeGreaterThan(order.indexOf('dbUnfence'));
  });

  it('-force-unproven on a dead primary confirms first and records the override in the journal and swap', async () => {
    const envConfig = baseEnvConfig();
    delete (envConfig.ha as Record<string, unknown>).systemIdentifier;
    const { order, captured, thrown } = await run({ envConfig, flags: { forceUnproven: true } });
    expect(thrown).toBeUndefined();
    expect(order.indexOf('confirmUnproven')).toBeLessThan(order.indexOf('journal'));
    expect((captured.journal as { override?: string }).override).toBe('force-unproven');
    expect(captured.swapOverride).toBe('force-unproven');
  });
});

describe('failoverComposeHA planned fence and catch-up (H1)', () => {
  const journaled = () =>
    baseEnvConfig({ ha: { failoverInFlight: { target: 'standby', systemIdentifier: SYSID } } });

  it('planned: stops the writers, fences the database, then the gate; journals the LSN and never un-fences on a proven promote', async () => {
    const { order, captured, thrown } = await run({ primaryReachable: true });
    expect(thrown).toBeUndefined();
    expect(captured.stoppedIp).toBe(PRIMARY_IP);
    expect(order.indexOf('stopWriters')).toBeLessThan(order.indexOf('dbFence'));
    expect(order.indexOf('dbFence')).toBeLessThan(order.indexOf('catchUp'));
    expect(order.indexOf('catchUp')).toBeLessThan(order.indexOf('journal'));
    expect((captured.journal as { primaryLsn: string }).primaryLsn).toBe('0/3000060');
    expect(order).not.toContain('reseed');
    expect(order).not.toContain('dbUnfence');
    expect(order).not.toContain('startWriters');
    // Already fenced: the post-promote stop does not ssh it again.
    expect(order).not.toContain('fence');
  });

  it('a standby that misses the catch-up deadline aborts before the journal and lifts the fence', async () => {
    const { order, captured, thrown } = await run({ primaryReachable: true, catchUpThrows: true });
    expect(thrown?.message).toMatch(/^Failover aborted: zero-data-loss gate/);
    expect(order).not.toContain('journal');
    expect(order).not.toContain('promote');
    expect(order.indexOf('dbUnfence')).toBeGreaterThan(order.indexOf('catchUp'));
    expect(order.indexOf('startWriters')).toBeGreaterThan(order.indexOf('dbUnfence'));
    expect(captured.startedIp).toBe(PRIMARY_IP);
    expect(captured.started).toEqual(['myapp-app']);
    expect(order).not.toContain('swap');
  });

  it('a writer stop that cannot be confirmed aborts before the database fence and starts what it stopped (first run)', async () => {
    const { order, thrown } = await run({ primaryReachable: true, fenceFails: true });
    expect(thrown?.message).toMatch(/could not stop the app containers on the old primary/);
    expect(thrown?.message).toContain('rerun vibecarbon failover prod');
    expect(thrown?.message).not.toMatch(/—/);
    expect(order).not.toContain('dbFence');
    expect(order).not.toContain('dbUnfence');
    expect(order).toContain('startWriters');
    expect(order).not.toContain('catchUp');
    expect(order).not.toContain('journal');
    expect(order).not.toContain('promote');
  });

  it('a writer stop that cannot be confirmed with a journal at entry keeps everything stopped', async () => {
    const { order, thrown } = await run({
      primaryReachable: true,
      fenceFails: true,
      envConfig: journaled(),
    });
    expect(thrown?.message).toMatch(/could not stop the app containers/);
    expect(order).not.toContain('startWriters');
    expect(order).not.toContain('dbUnfence');
    expect(order).not.toContain('promote');
  });

  it('resume: a writer stop that cannot be confirmed names every writer in the by-hand stop', async () => {
    const p = await import('@clack/prompts');
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    await run({
      primaryReachable: true,
      fenceFails: true,
      standbyState: replica({ inRecovery: false, receiverStatus: null }),
      envConfig: baseEnvConfig({
        n8n: true,
        ha: { failoverInFlight: { target: 'standby', systemIdentifier: SYSID } },
      }),
    });
    const hint = warn.mock.calls.map((c) => String(c[0])).find((w) => /Could not fence/.test(w));
    expect(hint).toContain(`ssh root@${PRIMARY_IP} 'docker stop myapp-app myapp-n8n'`);
    warn.mockRestore();
  });

  it('a database fence that cannot be proven aborts and lifts it on a first run', async () => {
    const { order, thrown } = await run({ primaryReachable: true, dbFenceThrows: true });
    expect(thrown?.message).toMatch(/^Failover aborted: write fence/);
    expect(order).not.toContain('catchUp');
    expect(order.indexOf('dbUnfence')).toBeLessThan(order.indexOf('startWriters'));
  });

  it("first run, planned, promote 'not-issued': the fence is lifted (marker cleared), then the journal", async () => {
    const { order, thrown } = await run({ primaryReachable: true, promoteVerdict: 'not-issued' });
    expect(thrown?.message).toMatch(/no promote was sent/);
    expect(order.indexOf('dbUnfence')).toBeGreaterThan(order.indexOf('promote'));
    expect(order.indexOf('clearMarker')).toBeGreaterThan(order.indexOf('dbUnfence'));
    expect(order).toContain('startWriters');
    expect(order.indexOf('clearJournal')).toBeGreaterThan(order.indexOf('startWriters'));
  });

  it("resumed run, planned, promote 'not-issued': an earlier promote may land, so it stays fenced", async () => {
    const { order, thrown } = await run({
      primaryReachable: true,
      promoteVerdict: 'not-issued',
      envConfig: journaled(),
    });
    expect(thrown?.message).toMatch(/kept fenced/);
    expect(order).not.toContain('dbUnfence');
    expect(order).not.toContain('startWriters');
    expect(order).not.toContain('clearJournal');
  });

  it("planned, promote 'unknown': stays fenced, journal kept, never un-fenced", async () => {
    const { order, thrown } = await run({ primaryReachable: true, promoteVerdict: 'unknown' });
    expect(thrown?.message).toMatch(/kept fenced/);
    expect(order).not.toContain('dbUnfence');
    expect(order).not.toContain('startWriters');
    expect(order).not.toContain('clearJournal');
  });

  it('a resumed run with an earlier journal never un-fences on a pre-promote abort', async () => {
    const { order, thrown } = await run({
      primaryReachable: true,
      catchUpThrows: true,
      envConfig: journaled(),
    });
    expect(thrown?.message).toMatch(/zero-data-loss gate/);
    expect(order).toContain('dbFence');
    expect(order).not.toContain('dbUnfence');
    expect(order).not.toContain('startWriters');
  });

  it('a reseeded standby that still carries the fence aborts before the journal and lifts the fence', async () => {
    const { order, thrown } = await run({
      primaryReachable: true,
      standbyState: replica({ receiverStatus: null }),
      seededState: replica({ receiverStatus: 'streaming' }),
      standbyFenced: true,
    });
    expect(thrown?.message).toMatch(/carries the write fence/);
    expect(thrown?.message).toMatch(/Nothing was promoted/);
    expect(order).not.toContain('journal');
    expect(order).not.toContain('promote');
    expect(order).toContain('dbUnfence');
  });

  it('the fence is recorded (primary name and ip) before it is applied; a first-run abort clears it', async () => {
    const { order, captured } = await run({ primaryReachable: true, catchUpThrows: true });
    expect(captured.marker).toEqual({ node: 'myapp-prod-primary', ip: PRIMARY_IP });
    expect(order.indexOf('stopWriters')).toBeLessThan(order.indexOf('marker'));
    expect(order.indexOf('marker')).toBeLessThan(order.indexOf('dbFence'));
    expect(order.indexOf('clearMarker')).toBeGreaterThan(order.indexOf('dbUnfence'));
  });

  it('a proven promote keeps the marker for the swap save to clear', async () => {
    const { order, thrown } = await run({ primaryReachable: true });
    expect(thrown).toBeUndefined();
    expect(order).toContain('marker');
    expect(order).not.toContain('clearMarker');
    expect(order).toContain('swap');
  });

  it('a journal write that throws is inside the abort path: the fence is lifted', async () => {
    const { order, thrown } = await run({ primaryReachable: true, journalThrows: true });
    expect(thrown?.message).toMatch(/config save failed/);
    expect(order).not.toContain('promote');
    expect(order).toContain('dbUnfence');
    expect(order).toContain('startWriters');
  });

  it("'not-issued' with a journal clear that throws still lifted the fence first", async () => {
    const { order, thrown } = await run({
      primaryReachable: true,
      promoteVerdict: 'not-issued',
      clearJournalThrows: true,
    });
    expect(thrown?.message).toMatch(/no promote was sent/);
    expect(order.indexOf('dbUnfence')).toBeLessThan(order.indexOf('clearJournal'));
    expect(order).toContain('startWriters');
  });

  it('SIGINT-equivalent rerun (marker, no journal): lifts the stranded fence before the proof, then fails over', async () => {
    const { order, thrown } = await run({
      primaryReachable: true,
      envConfig: baseEnvConfig({
        ha: { writeFence: { node: 'myapp-prod-primary', ip: PRIMARY_IP, at: 'x' } },
      }),
    });
    expect(thrown).toBeUndefined();
    expect(order[0]).toBe('liftStranded');
    expect(order[1]).toBe('clearMarker');
    expect(order.indexOf('liftStranded')).toBeLessThan(order.indexOf('readStandby'));
    // The rerun fences again, after the lift.
    expect(order.indexOf('marker')).toBeGreaterThan(order.indexOf('liftStranded'));
    expect(order).toContain('promote');
  });

  it('rerun with a marker and a journal: the journal flow owns it, no lift', async () => {
    const { order } = await run({
      primaryReachable: true,
      envConfig: baseEnvConfig({
        ha: {
          writeFence: { node: 'myapp-prod-primary', ip: PRIMARY_IP, at: 'x' },
          failoverInFlight: { target: 'standby', systemIdentifier: SYSID },
        },
      }),
    });
    expect(order).not.toContain('liftStranded');
  });

  it('a stranded fence that cannot be lifted stops the rerun before anything else', async () => {
    const { order, thrown } = await run({
      primaryReachable: true,
      liftSucceeds: false,
      envConfig: baseEnvConfig({
        ha: { writeFence: { node: 'myapp-prod-primary', ip: PRIMARY_IP, at: 'x' } },
      }),
    });
    expect(thrown?.message).toMatch(/still write-fenced from an interrupted failover/);
    expect(order).toEqual(['liftStranded']);
  });

  it('unplanned: no fence, no gate, before the promote', async () => {
    const { order, captured, thrown } = await run({ primaryReachable: false });
    expect(thrown).toBeUndefined();
    const beforePromote = order.slice(0, order.indexOf('promote'));
    for (const step of ['stopWriters', 'dbFence', 'fence', 'catchUp']) {
      expect(beforePromote).not.toContain(step);
    }
    expect((captured.journal as { primaryLsn: unknown }).primaryLsn).toBeNull();
  });

  describe('the writer stop shell, run for real against a fake docker', () => {
    const fence = async (script: string) => {
      const { spawnSync } = await import('node:child_process');
      const { chmodSync, writeFileSync } = await import('node:fs');
      const { stopOldPrimaryWriters } = await import('../../../src/lib/deploy/compose/ha.js');
      const dir = createTempDir('vc-fence-docker-');
      writeFileSync(join(dir, 'docker'), `#!/bin/bash\n${script}\n`);
      chmodSync(join(dir, 'docker'), 0o755);
      vi.mocked(composeSsh.sshRun).mockImplementationOnce(
        async (_ip: string, _k: string, command: unknown) =>
          spawnSync('bash', ['-c', String(command)], {
            encoding: 'utf-8',
            env: { PATH: `${dir}:${process.env.PATH}` },
          }).stdout,
      );
      return await stopOldPrimaryWriters(PRIMARY_IP, '/k', 'myapp', ['app', 'n8n']);
    };
    const inspectAs = (n8n: string) =>
      `if [ "$1" = container ]; then case "$5" in myapp-app) echo running; exit 0;; *) ${n8n};; esac; fi\n` +
      'if [ "$1" = stop ]; then exit 0; fi';

    it('absent (No such container) is skipped', async () => {
      const r = await fence(
        inspectAs('echo "Error response from daemon: No such container: $5" >&2; exit 1'),
      );
      expect(r).toEqual({ ok: true, stopped: ['myapp-app'], reached: true });
    });

    it('a restarting container is stopped, not skipped', async () => {
      const r = await fence(inspectAs('echo restarting; exit 0'));
      expect(r).toEqual({ ok: true, stopped: ['myapp-app', 'myapp-n8n'], reached: true });
    });

    it('an inspect error that is not "No such container" fails', async () => {
      const r = await fence(inspectAs('echo "Cannot connect to the Docker daemon" >&2; exit 1'));
      expect(r.ok).toBe(false);
    });

    it('an existing container whose stop fails fails', async () => {
      const r = await fence(
        'if [ "$1" = container ]; then echo running; exit 0; fi\nif [ "$1" = stop ]; then exit 1; fi',
      );
      expect(r).toEqual({ ok: false, stopped: [], reached: true });
    });
  });

  it('the writer stop skips absent add-ons and reports what it stopped; the start never runs app-migrate', async () => {
    const { stopOldPrimaryWriters, startOldPrimaryWriters } = await import(
      '../../../src/lib/deploy/compose/ha.js'
    );
    vi.mocked(composeSsh.sshRun).mockImplementationOnce(
      async () => 'STOPPED myapp-app\nFENCE_DONE',
    );
    await expect(stopOldPrimaryWriters(PRIMARY_IP, '/k', 'myapp', ['app', 'n8n'])).resolves.toEqual(
      {
        ok: true,
        stopped: ['myapp-app'],
        reached: true,
      },
    );
    vi.mocked(composeSsh.sshRun).mockImplementationOnce(
      async () => 'STOPPED myapp-app\nFAILED myapp-n8n\nFENCE_DONE',
    );
    await expect(stopOldPrimaryWriters(PRIMARY_IP, '/k', 'myapp', ['app', 'n8n'])).resolves.toEqual(
      {
        ok: false,
        stopped: ['myapp-app'],
        reached: true,
      },
    );
    // A dropped session never printed FENCE_DONE: not confirmed, not reached.
    vi.mocked(composeSsh.sshRun).mockImplementationOnce(async () => false);
    await expect(stopOldPrimaryWriters(PRIMARY_IP, '/k', 'myapp', ['app', 'n8n'])).resolves.toEqual(
      {
        ok: false,
        stopped: [],
        reached: false,
      },
    );
    sshCalls.length = 0;
    await startOldPrimaryWriters(PRIMARY_IP, '/k', ['myapp-app']);
    expect(sshCalls).toEqual([{ ip: PRIMARY_IP, command: 'docker start myapp-app' }]);
  });
});

describe('failoverComposeHA on a role-swapped env (C2)', () => {
  /** What one compose failover leaves: the born-primary node now carries role standby. */
  const swapped = () =>
    baseEnvConfig({
      lastFailover: '2026-10-05T00:00:00.000Z',
      servers: [
        { name: 'myapp-prod-primary', role: 'standby', ip: PRIMARY_IP, region: 'nbg1' },
        { name: 'myapp-prod-standby', role: 'primary', ip: STANDBY_IP, region: 'ash' },
      ],
    });

  it('throws before any ssh call, naming the retired node and the documented recovery', async () => {
    const { thrown } = await run({ envConfig: swapped(), noSeams: true });
    expect(thrown?.message).toMatch(/already failed over/);
    expect(thrown?.message).toMatch(/second failover/);
    expect(thrown?.message).toContain(PRIMARY_IP);
    expect(thrown?.message).toContain('vibecarbon deploy prod');
    expect(thrown?.message).not.toContain('vibecarbon destroy');
    expect(thrown?.message).not.toMatch(/—/);
    expect(composeSsh.sshRun).not.toHaveBeenCalled();
    expect(composeSsh.sshRunAsync).not.toHaveBeenCalled();
    expect(composeSsh.sshRunChecked).not.toHaveBeenCalled();
  });

  it('refuses even a dry run (the preview would describe a reseed from the node itself)', async () => {
    const envConfig = swapped();
    const projectConfig = { projectName: 'myapp', environments: { prod: envConfig } };
    await expect(
      failoverComposeHA(
        'prod',
        envConfig,
        projectConfig,
        { yes: true, dryRun: true },
        {
          spinner: () => ({ start() {}, stop() {} }),
        },
      ),
    ).rejects.toThrow(/already failed over/);
    expect(composeSsh.sshRun).not.toHaveBeenCalled();
  });

  it('a swapped pair a deploy reconverged fails over again, reseeding over the primary own address', async () => {
    // The role primary (PRIMARY_IP) was born as the -standby stack: its tunnel
    // address is 10.99.0.2, and that is what the reseed must dial.
    const reconverged = baseEnvConfig({
      servers: [
        { name: 'myapp-prod-standby', role: 'primary', ip: PRIMARY_IP, region: 'ash' },
        { name: 'myapp-prod-primary', role: 'standby', ip: STANDBY_IP, region: 'nbg1' },
      ],
    });
    const { captured, thrown } = await run({
      envConfig: reconverged,
      primaryReachable: true,
      standbyState: replica({ receiverStatus: null }),
      primaryState: primaryDb(),
      seededState: replica({ receiverStatus: 'streaming' }),
    });
    expect(thrown).toBeUndefined();
    expect(captured.reseedArgs).toEqual([STANDBY_IP, PRIMARY_IP]);
    expect(captured.reseedOpts).toEqual({ primaryHost: '10.99.0.2' });
  });
});

describe('promoteComposeStandby (proof, not inference)', () => {
  const fakeTime = () => {
    let t = 0;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    };
  };
  const readSeq = (seq: Array<boolean | null>) => {
    let i = 0;
    return async () => ({ inRecovery: seq[Math.min(i++, seq.length - 1)] });
  };
  const promotes = () => sshCalls.filter((c) => c.command.includes('pg_promote'));

  it("'promoted' needs an in-recovery read right before pg_promote, then an out-of-recovery one", async () => {
    const verdict = await promoteComposeStandby(STANDBY_IP, '/k', '/opt/myapp', {
      readState: readSeq([true, true, false]),
      ...fakeTime(),
    });
    expect(verdict).toBe('promoted');
    expect(promotes()).toHaveLength(1);
    expect(promotes()[0].ip).toBe(STANDBY_IP);
  });

  it("a standby already out of recovery is 'not-issued' and pg_promote is never sent", async () => {
    const verdict = await promoteComposeStandby(STANDBY_IP, '/k', '/opt/myapp', {
      readState: readSeq([false]),
      ...fakeTime(),
    });
    expect(verdict).toBe('not-issued');
    expect(promotes()).toEqual([]);
  });

  it('sends pg_promote without a server-side wait, so the one deadline bounds the window', async () => {
    await promoteComposeStandby(STANDBY_IP, '/k', '/opt/myapp', {
      readState: readSeq([true, false]),
      ...fakeTime(),
    });
    expect(promotes()[0].command).toContain('pg_promote(wait => false)');
  });

  it("still in recovery at the deadline is 'unknown', with one pg_promote and no retry", async () => {
    const verdict = await promoteComposeStandby(STANDBY_IP, '/k', '/opt/myapp', {
      readState: readSeq([true]),
      ...fakeTime(),
    });
    expect(verdict).toBe('unknown');
    expect(promotes()).toHaveLength(1);
  });

  it('a failed pg_promote call that landed anyway is proven by the read, not by its exit', async () => {
    vi.mocked(composeSsh.sshRun).mockImplementationOnce((async () => false) as never);
    const verdict = await promoteComposeStandby(STANDBY_IP, '/k', '/opt/myapp', {
      readState: readSeq([true, false]),
      ...fakeTime(),
    });
    expect(verdict).toBe('promoted');
  });
});

describe('swapComposeHaRoles (the terminal save)', () => {
  let dir: string;
  afterEach(() => {
    vi.restoreAllMocks();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('flips the roles in place, marks replication degraded and clears the journal in one save', () => {
    dir = createTempDir('vc-compose-swap-');
    const env = baseEnvConfig({
      ha: { failoverInFlight: { target: 'standby', systemIdentifier: SYSID } },
    });
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({ projectName: 'myapp', environments: { prod: env } }),
    );
    vi.spyOn(process, 'cwd').mockReturnValue(dir);

    swapComposeHaRoles('prod', { override: 'force-unproven' });

    const saved = readProjectConfigFile(dir).environments.prod;
    expect(saved.servers.map((sv: { name: string; role: string }) => [sv.name, sv.role])).toEqual([
      ['myapp-prod-primary', 'standby'],
      ['myapp-prod-standby', 'primary'],
    ]);
    expect(saved.region).toBe('ash');
    expect(saved.secondaryRegion).toBe('nbg1');
    expect(saved.replication).toBe('degraded');
    expect(saved.degraded).toBe(true);
    expect(saved.ha.failoverInFlight).toBeUndefined();
    expect(saved.ha.systemIdentifier).toBe(SYSID);
    expect(saved.lastFailoverOverride).toBe('force-unproven');
    expect(typeof saved.lastFailover).toBe('string');
  });
});

describe('failoverComposeHA DNS flip is verified (R5)', () => {
  const managedDns = () =>
    baseEnvConfig({ domain: 'app.example.com', dns: { provider: 'cloudflare', zoneId: 'z1' } });

  it('a confirmed flip completes cleanly, after the promote and before the swap', async () => {
    const { order, captured, thrown } = await run({ envConfig: managedDns() });
    expect(thrown).toBeUndefined();
    expect(captured.dnsIp).toBe(STANDBY_IP);
    expect(order.indexOf('promote')).toBeLessThan(order.indexOf('dns'));
    expect(order.indexOf('dns')).toBeLessThan(order.indexOf('swap'));
  });

  it('a flip the provider does not confirm persists the swap, then exits non-zero with DNS DID NOT', async () => {
    const { order, thrown } = await run({
      envConfig: managedDns(),
      dnsFlip: { ok: false, reason: 'app.example.com reads back as 10.0.0.1, not 10.0.0.2' },
    });
    expect(thrown?.message).toMatch(/DNS DID NOT/);
    expect(thrown?.message).toContain('app.example.com');
    expect(thrown?.message).toContain(STANDBY_IP);
    expect(thrown?.name).toBe('FailoverDnsError');
    // The promote happened, so the roles must be saved (the journal clears with them).
    expect(order).toContain('swap');
    expect(order.indexOf('swap')).toBeGreaterThan(order.indexOf('dns'));
  });

  it('manual DNS is not an error: instructions print and the failover completes', async () => {
    const { order, thrown } = await run();
    expect(thrown).toBeUndefined();
    expect(order).not.toContain('dns');
  });

  it('flipComposeDns: a missing DNS token is a failed flip, never a skipped one', async () => {
    dnsToken = '';
    try {
      const result = await flipComposeDns(managedDns(), STANDBY_IP);
      expect(result.ok).toBe(false);
      expect(result).toMatchObject({ reason: expect.stringMatching(/not set/) });
    } finally {
      dnsToken = 'dns-token';
    }
  });

  it('rerunning failover after a DNS-failed (swap-persisted) failover is refused before any mutation', async () => {
    const first = await run({
      envConfig: managedDns(),
      dnsFlip: { ok: false, reason: 'app.example.com reads back as 10.0.0.1, not 10.0.0.2' },
    });
    expect(first.thrown?.message).toMatch(/DNS DID NOT/);
    expect(first.order).toContain('swap');
    sshCalls.length = 0; // the first run's remote commands are not the rerun's
    const rerun = await run({
      envConfig: baseEnvConfig({
        domain: 'app.example.com',
        dns: { provider: 'cloudflare', zoneId: 'z1' },
        lastFailover: '2026-10-05T00:00:00.000Z',
        servers: [
          { role: 'primary', ip: PRIMARY_IP, region: 'nbg1' },
          { role: 'standby', ip: STANDBY_IP, region: 'ash' },
        ],
      }),
    });
    expect(rerun.thrown).toBeInstanceOf(FailoverRefusedError);
    expect(rerun.thrown?.message).toMatch(/vibecarbon deploy/);
    expectNoMutation(rerun.order);
  });
});

describe('failoverComposeHA arms ACME only where DNS points (HTTP-01)', () => {
  // Let's Encrypt fetches an HTTP-01 challenge from the address the domain
  // resolves to, so only the node DNS points at can pass one. Armed before the
  // flip, the promoted node's first attempt reaches the old primary and fails;
  // Traefik does not retry until it restarts, and each failure counts against
  // the 5 failed validations per hostname per hour. The saved certificate goes
  // on before the flip, so the promoted node serves it the moment DNS moves.
  const managedDns = () =>
    baseEnvConfig({
      domain: 'app.example.com',
      dns: { provider: 'cloudflare', zoneId: 'z1' },
      tls: { ca: 'prod' },
    });
  const arms = (order: string[]) => order.filter((s) => s.startsWith('armAcme'));

  for (const primaryReachable of [true, false]) {
    it(`${primaryReachable ? 'planned' : 'unplanned'}: disarm and certificate restore before the flip, the arm after it`, async () => {
      const { order, thrown } = await run({ envConfig: managedDns(), primaryReachable });
      expect(thrown).toBeUndefined();
      expect(order).toContain('dns');
      expect(order).toContain('disarmAcme@primary');
      expect(order.indexOf('disarmAcme@primary')).toBeLessThan(order.indexOf('dns'));
      expect(order).toContain('tlsRestore');
      expect(order.indexOf('tlsRestore')).toBeLessThan(order.indexOf('dns'));
      expect(arms(order)).toEqual(['armAcme@standby']);
      expect(order.indexOf('armAcme@standby')).toBeGreaterThan(order.indexOf('dns'));
      // Before the swap save: a run that dies in the arm keeps its journal,
      // and the rerun resumes and arms.
      expect(order.indexOf('armAcme@standby')).toBeLessThan(order.indexOf('swap'));
      expect(order).not.toContain('disarmAcme@standby');
    });
  }

  it('a confirmed managed flip: public resolvers are waited for after the flip, before the arm', async () => {
    const { order, captured, thrown } = await run({ envConfig: managedDns() });
    expect(thrown).toBeUndefined();
    // flipAndVerifyDns reads back through the provider's API only; Traefik's
    // first HTTP-01 attempt needs the public answer (as the deploy waits).
    expect(order.indexOf('dns')).toBeLessThan(order.indexOf('dnsWait'));
    expect(order.indexOf('dnsWait')).toBeLessThan(order.indexOf('armAcme@standby'));
    expect(order.filter((s) => s === 'dnsWait')).toHaveLength(1);
    expect(captured.dnsWait).toEqual(['app.example.com', STANDBY_IP, 120_000]);
  });

  it('public resolvers that never show the promoted node: the arm still runs', async () => {
    const { order, thrown } = await run({ envConfig: managedDns(), dnsPropagates: false });
    expect(thrown).toBeUndefined();
    expect(order.indexOf('dnsWait')).toBeLessThan(order.indexOf('armAcme@standby'));
    expect(arms(order)).toEqual(['armAcme@standby']);
  });

  it('a DNS flip that was not confirmed still arms the promoted node after it, without the wait', async () => {
    // A disarmed primary never renews, even a restored certificate; an early
    // attempt costs at most one failed validation, and tls-retry waits for
    // the apex to resolve to the node before it restarts Traefik.
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    try {
      const { order, thrown } = await run({
        envConfig: managedDns(),
        dnsFlip: { ok: false, reason: 'app.example.com reads back as 10.0.0.1, not 10.0.0.2' },
      });
      expect(thrown?.name).toBe('FailoverDnsError');
      expect(order.indexOf('disarmAcme@primary')).toBeLessThan(order.indexOf('dns'));
      expect(order.indexOf('tlsRestore')).toBeLessThan(order.indexOf('dns'));
      expect(arms(order)).toEqual(['armAcme@standby']);
      expect(order.indexOf('armAcme@standby')).toBeGreaterThan(order.indexOf('dns'));
      expect(order.indexOf('armAcme@standby')).toBeLessThan(order.indexOf('swap'));
      expect(order).not.toContain('dnsWait');
      const said = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(said).not.toMatch(/ACME issuer stays off/);
    } finally {
      warn.mockRestore();
    }
  });

  it('an unconfirmed promote stops before the flip: nothing is armed or restored on the standby', async () => {
    const { order, thrown } = await run({ envConfig: managedDns(), promoteVerdict: 'unknown' });
    expect(thrown).toBeDefined();
    expect(order).not.toContain('dns');
    expect(order).not.toContain('dnsWait');
    expect(arms(order)).toEqual([]);
    expect(order).not.toContain('tlsRestore');
  });

  it('an abort before the promote never arms the standby', async () => {
    const { order, thrown } = await run({
      envConfig: managedDns(),
      primaryReachable: true,
      catchUpThrows: true,
    });
    expect(thrown?.message).toMatch(/Failover aborted/);
    expect(order).not.toContain('promote');
    expect(arms(order)).toEqual([]);
  });

  it('manual DNS: the promoted node is armed after the old primary is disarmed, never before', async () => {
    const { order, thrown } = await run({
      envConfig: baseEnvConfig({ domain: 'app.example.com', tls: { ca: 'prod' } }),
    });
    expect(thrown).toBeUndefined();
    expect(order).not.toContain('dns');
    expect(order).not.toContain('dnsWait');
    expect(arms(order)).toEqual(['armAcme@standby']);
    expect(order.indexOf('disarmAcme@primary')).toBeLessThan(order.indexOf('armAcme@standby'));
    expect(order.indexOf('tlsRestore')).toBeLessThan(order.indexOf('armAcme@standby'));
    expect(order.indexOf('armAcme@standby')).toBeLessThan(order.indexOf('swap'));
  });
  describe('what the operator reads when the arm after the flip fails', () => {
    let warn: ReturnType<typeof vi.spyOn>;
    const warnings = () => warn.mock.calls.map((c) => String(c[0]));
    beforeEach(() => {
      warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    });
    afterEach(() => warn.mockRestore());

    it('armed with a restored certificate: the spinner says it serves the restored certificate', async () => {
      const { stops } = await run({ envConfig: managedDns(), tlsRestored: true });
      expect(stops).toContain('Promoted node ACME issuer armed (serving the restored certificate)');
    });

    it('not armed, a certificate was restored: the domain serves the restored certificate until renewal is armed', async () => {
      const { stops, thrown } = await run({
        envConfig: managedDns(),
        tlsRestored: true,
        armFails: true,
      });
      expect(thrown).toBeUndefined();
      const said = stops.find((m) => m.includes('NOT armed')) ?? '';
      expect(said).toContain('serves the restored certificate until renewal is armed');
      expect(said).not.toContain('untrusted');
    });

    it('not armed, nothing restored: the domain serves an untrusted certificate', async () => {
      const { stops } = await run({ envConfig: managedDns(), armFails: true });
      expect(stops.find((m) => m.includes('NOT armed'))).toContain('untrusted certificate');
    });

    it('not armed and not trusted: the TLS gate never claims the site is serving', async () => {
      await run({ envConfig: managedDns(), armFails: true, tlsTrusted: false });
      const said = warnings().join('\n');
      expect(said).toContain('ACME issuer is not armed');
      expect(said).toContain('Traefik may be stopped');
      expect(said).toContain('vibecarbon deploy prod');
      expect(said).not.toContain('the site is serving');
    });

    it('armed but not trusted: the gate keeps its wording', async () => {
      await run({ envConfig: managedDns(), tlsTrusted: false });
      expect(warnings().join('\n')).toContain('the site is serving');
    });
  });
});
