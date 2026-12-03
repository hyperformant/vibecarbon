/**
 * Regression guard for the compose-ha failover-readiness race, TWO RCAs deep.
 *
 * RCA 2026-05-30: the failover runs `docker restart <project>-app` to force a
 * clean reconnect against the freshly-promoted read-write DB, but restart
 * returns when the container STARTS, not when it is READY; until it is, the
 * app 500s. failover returned straight into that window and verify-failover
 * caught it. Fix: the failover polls the app locally on the new primary (curl
 * --resolve, DNS-independent) until it serves 200.
 *
 * RCA 2026-08-19 (DO compose-ha, run 32309395314): the gate proved ONE of the
 * restarted services and declared the whole app tier serving while a slower
 * one was still down. Every service but the app has since left the restart
 * list: auth runs inside the app, so the app's DB-backed readiness covers
 * sign-in too, and the app is the only app-tier service holding database
 * connections.
 *
 * Since the one failover flow (failover-flow.js), compose waits on the same
 * gate as k8s: waitForPromotedApiServing, /api/health then /api/health/ready
 * (the app answering against the promoted database), over compose's own ssh
 * contract. Its retry, backoff and budget are pinned in readiness-gate.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';
import { composeRoleReply, composeRoleWriteOf } from '../helpers/compose-role-ssh.js';

const sshCalls: Array<{ ip: string; command: string }> = [];
vi.mock('../../../src/lib/deploy/compose/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  sshRun: vi.fn(async (ip: string, _k: string, command: string) => {
    sshCalls.push({ ip, command });
    return command.includes('%{http_code}') ? '200' : '';
  }),
  sshRunAsync: vi.fn(async (ip: string, _k: string, command: string) => {
    sshCalls.push({ ip, command });
    return '';
  }),
}));

// The hooks' own steps, recorded: the TLS restore and the ACME disarm and arm.
const tls = vi.hoisted(() => ({
  restore: vi.fn(async () => ({ restored: true, line: 'restored' })),
}));
vi.mock('../../../src/lib/deploy/compose/tls-restore.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  restoreFailoverTls: tls.restore,
}));
const acme = vi.hoisted(() => ({
  arm: vi.fn(async () => true),
  disarm: vi.fn(async () => true),
}));
vi.mock('../../../src/lib/deploy/acme-role.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  armComposeAcme: acme.arm,
  disarmComposeAcme: acme.disarm,
}));

const {
  APP_TIER_RESTART_SERVICES,
  composeFailoverBackend,
  composeStartPrimaryOnlyCmd,
  failoverFenceServices,
} = await import('../../../src/lib/deploy/compose/ha.js');

const PRIMARY_IP = '10.0.0.1';
const STANDBY_IP = '10.0.0.2';

/** A compose-HA env as a streaming deploy leaves it. */
const envConfig = (over: Record<string, unknown> = {}) => ({
  deployMode: 'compose-ha',
  region: 'nbg1',
  replication: 'streaming',
  deployedAt: '2026-10-01T00:00:00.000Z',
  servers: [
    { name: 'myapp-prod-primary', stack: 'prod-primary', ip: PRIMARY_IP, region: 'nbg1' },
    { name: 'myapp-prod-standby', stack: 'prod-standby', ip: STANDBY_IP, region: 'ash' },
  ],
  ha: {
    enabled: true,
    primary: { stack: 'prod-primary' },
    standby: { stack: 'prod-standby' },
  },
  ...over,
});

/** Each wal-g role-file write the backend makes, by server. */
const roleWrites: Array<{ ip: string; role: string | null }> = [];
const roleRun = vi.fn(async (ip: string, _k: string, argv: string[]) => {
  const command = argv.join(' ');
  roleWrites.push({ ip, role: composeRoleWriteOf(command) });
  return composeRoleReply(command) ?? '';
});

const backendFor = (env: Record<string, unknown>) =>
  composeFailoverBackend({
    envName: 'prod',
    envConfig: env,
    projectConfig: { projectName: 'myapp' },
    deps: { keyExists: () => true, roleRun },
  });

const spinner = () => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() });

describe('compose failover: the serve gate is the shared health + ready probe', () => {
  it('probes /api/health then /api/health/ready on the new primary, pinned to loopback, over compose ssh', async () => {
    sshCalls.length = 0;
    const s = spinner();
    await backendFor(envConfig({ domain: 'e2.appcarbon.dev' })).awaitServing(s);
    expect(sshCalls.map((c) => c.ip)).toEqual([STANDBY_IP, STANDBY_IP]);
    const [health, ready] = sshCalls.map((c) => c.command);
    // One shell-quoted command line (compose's ssh takes a string).
    expect(health).toContain("'https://e2.appcarbon.dev/api/health'");
    expect(ready).toContain("'https://e2.appcarbon.dev/api/health/ready'");
    for (const cmd of [health, ready]) {
      expect(cmd).toMatch(/^'curl' '-sk'/);
      expect(cmd).toContain("'--resolve' 'e2.appcarbon.dev:443:127.0.0.1'");
      expect(cmd).toContain("'%{http_code}'");
    }
    expect(s.stop).toHaveBeenCalledWith('New primary serving API traffic (health + ready 200)');
  });

  it('with no domain there is nothing to probe', async () => {
    sshCalls.length = 0;
    const s = spinner();
    await backendFor(envConfig()).awaitServing(s);
    expect(sshCalls).toEqual([]);
    expect(s.start).not.toHaveBeenCalled();
  });

  it('the old compose-only probe is gone', () => {
    const ha = readRepoFile('src/lib/deploy/compose/ha.js');
    for (const gone of [
      'waitForNewPrimaryApi',
      'newPrimaryApiProbeCmd',
      'NEW_PRIMARY_PROBE_EXEMPT',
    ]) {
      expect(ha).not.toContain(gone);
    }
    expect(ha).toContain('await waitForPromotedApiServing(');
  });
});

describe('the restart list names only containers the stack runs', () => {
  // `docker restart` of a container that does not exist fails the whole
  // command, so a removed service left in the list breaks every failover. And
  // the serve gate proves the app only: a second restarted service would need
  // its own proof (the 2026-08-19 gap).
  it('restarts and stops exactly the app (the only app-tier service on a database connection)', () => {
    expect(APP_TIER_RESTART_SERVICES).toEqual(['app']);
  });
});

describe('primary-only add-ons on the promoted node', () => {
  it('composeStartPrimaryOnlyCmd starts the declared services with --no-deps through vc-compose', () => {
    const cmd = composeStartPrimaryOnlyCmd('p', ['n8n', 'metabase']) as string;
    // vc-compose is the node's own -f set and adds the replication overlay;
    // no guessed set of its own (one would recreate db).
    expect(cmd).toBe('cd /opt/p && sh vc-compose up -d --no-deps n8n metabase');
  });

  it('composeStartPrimaryOnlyCmd is null with nothing to start', () => {
    expect(composeStartPrimaryOnlyCmd('p', [])).toBeNull();
  });

  it('failoverFenceServices is the app plus the enabled primary-only add-ons', () => {
    expect(failoverFenceServices({ n8n: true })).toEqual(['app', 'n8n']);
    expect(failoverFenceServices({})).toEqual(['app']);
  });

  // The phase order (the old primary's writers stopped before the add-ons
  // start, the ACME arm after the flip) is run in
  // tests/unit/failover/one-flow-phases.test.ts. Here: what compose's hooks do.
  it("compose's hooks: the TLS restore with the app, the add-ons through vc-compose, disarm and demote on retire, the arm last", async () => {
    acme.arm.mockClear();
    acme.disarm.mockClear();
    const backend = backendFor(envConfig({ n8n: true }));
    sshCalls.length = 0;
    roleWrites.length = 0;

    await backend.startPromotedApp(spinner());
    expect(tls.restore).toHaveBeenCalledWith(expect.objectContaining({ ip: STANDBY_IP }));

    await backend.startAddons(spinner(), { oldPrimaryStillWriting: false });
    expect(sshCalls).toContainEqual({
      ip: STANDBY_IP,
      command: expect.stringMatching(/^cd \/opt\/myapp && sh vc-compose up -d --no-deps .*\bn8n\b/),
    });

    await backend.retireOldPrimary(spinner());
    expect(roleWrites).toEqual([{ ip: PRIMARY_IP, role: 'standby' }]);
    expect(acme.disarm).toHaveBeenCalledWith(expect.objectContaining({ oldPrimaryIp: PRIMARY_IP }));
    expect(acme.arm).not.toHaveBeenCalled();

    await backend.armAcme(spinner(), { dnsFlip: { ok: false } });
    expect(acme.arm).toHaveBeenCalledWith(expect.objectContaining({ promotedIp: STANDBY_IP }));
  });
});
