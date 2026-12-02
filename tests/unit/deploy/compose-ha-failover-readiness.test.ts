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

const sshCalls: Array<{ ip: string; command: string }> = [];
vi.mock('../../../src/lib/deploy/compose/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  sshRun: vi.fn(async (ip: string, _k: string, command: string) => {
    sshCalls.push({ ip, command });
    return command.includes('%{http_code}') ? '200' : '';
  }),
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

const backendFor = (env: Record<string, unknown>) =>
  composeFailoverBackend({
    envName: 'prod',
    envConfig: env,
    projectConfig: { projectName: 'myapp' },
    deps: { keyExists: () => true },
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

  it('the one flow starts them after the serve gate and the old primary writer stop, before the DNS flip', () => {
    // Started before the stop, a reachable old primary and the promoted node
    // would both run the add-ons (two n8n instances firing the same cron).
    const src = readRepoFile('src/lib/deploy/failover-flow.js');
    const body = src.slice(src.indexOf('export async function runFailover('));
    const pos = (needle: string, from = 0) => {
      const at = body.indexOf(needle, from);
      expect(at, needle).toBeGreaterThan(-1);
      return at;
    };
    const walg = pos('await backend.checkWalgRole(');
    const app = pos('await backend.startPromotedApp(');
    const serving = pos('await backend.awaitServing(');
    const stop = pos('await backend.stopOldPrimary()', serving);
    const addons = pos('await backend.startAddons(');
    const retire = pos('await backend.retireOldPrimary(');
    const flip = pos('dnsFlip = await backend.flipDns(');
    const acme = pos('await backend.armAcme(');
    expect([walg, app, serving, stop, addons, retire, flip, acme]).toEqual(
      [walg, app, serving, stop, addons, retire, flip, acme].sort((a, b) => a - b),
    );
    // compose's hooks hold its own steps: the add-on start, the TLS restore
    // inside the app start, the ACME disarm before the flip, the arm after it.
    const ha = readRepoFile('src/lib/deploy/compose/ha.js');
    const hook = (name: string) => {
      const at = ha.indexOf(`async ${name}(`);
      expect(at, name).toBeGreaterThan(-1);
      return ha.slice(at, ha.indexOf('\n    },\n', at));
    };
    expect(hook('startAddons')).toContain('composeStartPrimaryOnlyCmd(');
    expect(hook('startPromotedApp')).toContain('restoreFailoverTls(');
    expect(hook('retireOldPrimary')).toContain('await disarmComposeAcme(');
    expect(hook('retireOldPrimary')).toContain('demoteComposeWalgRole(');
    expect(hook('armAcme')).toContain('await armComposeAcme(');
  });
});
