import { describe, expect, it, vi } from 'vitest';
import { APP_TIER_RESTART_SERVICES } from '../../../src/lib/deploy/compose/ha.js';
import { RECORD_TTL } from '../../../src/lib/dns-backend-helpers.js';
import { createDNSRecord as createLinodeRecord } from '../../../src/lib/linode-dns.js';
import {
  assessStatusJson,
  checkStatusHealth,
  STATUS_WINDOW_AFTER_FLIP_MS,
} from '../../e2e/checks/status-health.js';

const row = (container: string, health: string, label = health, detail = '') => ({
  name: container,
  container,
  health,
  label,
  detail,
  latencyMs: 0,
});
const green = {
  environments: {
    prod: {
      config: {},
      checks: {
        remoteHealth: { ok: true, url: 'https://x/api/health/ready' },
        tls: { state: 'trusted', expires: '2026-12-30' } as Record<string, unknown>,
        containers: {
          p: {
            kind: 'k8s',
            ip: '1.1.1.1',
            rows: [row('app', 'healthy'), row('job', 'done')],
            platform: { 'flux-system': { healthy: 4, total: 4 } },
            nodes: { ready: 3, total: 3 },
          },
        },
      },
    },
  },
};

describe('assessStatusJson', () => {
  it('passes a fully healthy environment', () => {
    expect(assessStatusJson(green, 'prod')).toEqual({ ok: true });
  });
  it('fails, non-retryable, on an unhealthy row and names it', () => {
    const j = structuredClone(green);
    j.environments.prod.checks.containers.p.rows.push(
      row('traefik', 'unhealthy', 'CrashLoopBackOff', 'restarts 3'),
    );
    expect(assessStatusJson(j, 'prod')).toEqual({
      ok: false,
      retryable: false,
      problems: ['p: traefik CrashLoopBackOff restarts 3'],
    });
  });
  it('fails, retryable, while TLS is not trusted, and names the state and reason', () => {
    const j = structuredClone(green);
    j.environments.prod.checks.tls = { state: 'pending', reason: 'self-signed certificate' };
    expect(assessStatusJson(j, 'prod')).toEqual({
      ok: false,
      retryable: true,
      problems: ['tls pending: self-signed certificate'],
    });
  });
  it('fails, non-retryable, when status -json carries no TLS row (never a hollow pass)', () => {
    const j = structuredClone(green);
    delete (j.environments.prod.checks as { tls?: unknown }).tls;
    expect(assessStatusJson(j, 'prod')).toEqual({
      ok: false,
      retryable: false,
      problems: ['no tls data for prod'],
    });
    const k = structuredClone(green);
    k.environments.prod.checks.tls = {};
    expect(assessStatusJson(k, 'prod')).toMatchObject({
      ok: false,
      problems: ['tls unknown'],
    });
  });
  it('names the unhealthy platform pods and why, not just the count', () => {
    const j = structuredClone(green);
    j.environments.prod.checks.containers.p.platform = {
      'kube-system': {
        healthy: 5,
        total: 7,
        unhealthy: [
          { name: 'cluster-autoscaler', reason: 'pending', detail: '0/2 nodes are available' },
          { name: 'metrics-server', reason: 'CrashLoopBackOff' },
        ],
      },
    } as never;
    expect(assessStatusJson(j, 'prod')).toMatchObject({
      ok: false,
      problems: [
        'p: kube-system 5/7 (cluster-autoscaler pending 0/2 nodes are available, metrics-server CrashLoopBackOff)',
      ],
    });
  });
  it('a status with no pod names still reports the count', () => {
    const j = structuredClone(green);
    j.environments.prod.checks.containers.p.platform['flux-system'].healthy = 3;
    expect(assessStatusJson(j, 'prod')).toMatchObject({ problems: ['p: flux-system 3/4'] });
  });
  it('is retryable on starting rows only', () => {
    const j = structuredClone(green);
    j.environments.prod.checks.containers.p.rows.push(
      row('app', 'starting', 'starting', 'ready 0/1'),
    );
    expect(assessStatusJson(j, 'prod')).toMatchObject({ ok: false, retryable: true });
  });
  it('fails on platform shortfall, node shortfall, probe failure, missing env', () => {
    const j1 = structuredClone(green);
    j1.environments.prod.checks.containers.p.platform['flux-system'].healthy = 3;
    const j2 = structuredClone(green);
    j2.environments.prod.checks.containers.p.nodes.ready = 2;
    const j4 = structuredClone(green);
    j4.environments.prod.checks.remoteHealth.ok = false;
    for (const j of [j1, j2, j4]) expect(assessStatusJson(j, 'prod').ok).toBe(false);
    expect(assessStatusJson(green, 'nope')).toMatchObject({ ok: false, retryable: false });
    expect(assessStatusJson({ environments: { prod: { checks: {} } } }, 'prod')).toMatchObject({
      ok: false,
      retryable: false,
      problems: ['no containers data for prod'],
    });
  });
  it('a failed probe is a verdict, unless the record just moved', () => {
    const j = structuredClone(green);
    j.environments.prod.checks.remoteHealth.ok = false;
    (j.environments.prod.checks.remoteHealth as Record<string, unknown>).status = 404;
    expect(assessStatusJson(j, 'prod')).toMatchObject({ ok: false, retryable: false });
    expect(assessStatusJson(j, 'prod', { recordJustMoved: true })).toMatchObject({
      ok: false,
      retryable: true,
      problems: ['readiness probe failed: HTTP 404'],
    });
  });
  it('a moved record excuses only the probe: an unhealthy row is still a verdict', () => {
    const j = structuredClone(green);
    j.environments.prod.checks.remoteHealth.ok = false;
    j.environments.prod.checks.containers.p.rows = [row('app', 'unhealthy', 'unhealthy')];
    expect(assessStatusJson(j, 'prod', { recordJustMoved: true })).toMatchObject({
      ok: false,
      retryable: false,
    });
  });
  // A server status could not read is no verdict: not passed, but retried
  // within the window like a starting row, never failed on first sight.
  it('an unreadable server is not a pass, and is retryable', () => {
    const j = structuredClone(green);
    // biome-ignore lint/suspicious/noExplicitAny: deliberately shaping an error-only container entry
    (j.environments.prod.checks.containers as any).p = {
      kind: 'k8s',
      ip: '',
      rows: [],
      error: 'cluster snapshot failed: ssh timeout',
    };
    expect(assessStatusJson(j, 'prod')).toEqual({
      ok: false,
      retryable: true,
      problems: ['p: unreadable (cluster snapshot failed: ssh timeout)'],
    });
  });
  it('an unreadable server beside an unhealthy one still fails at once', () => {
    const j = structuredClone(green);
    // biome-ignore lint/suspicious/noExplicitAny: deliberately shaping an error-only container entry
    (j.environments.prod.checks.containers as any).s = {
      kind: 'k8s',
      ip: '',
      rows: [],
      error: 'ssh timeout',
    };
    j.environments.prod.checks.containers.p.rows.push(row('app', 'unhealthy', 'CrashLoopBackOff'));
    expect(assessStatusJson(j, 'prod')).toMatchObject({ ok: false, retryable: false });
  });
  it('names the rejected env check when containers are absent because the env errored', () => {
    // status.js allSettled fallback: { checks: {}, error: <reason> }
    const j = { environments: { prod: { checks: {}, error: 'boom: replication probe threw' } } };
    expect(assessStatusJson(j, 'prod')).toEqual({
      ok: false,
      retryable: false,
      problems: ['no containers data for prod: boom: replication probe threw'],
    });
  });
});

describe('assessStatusJson with a retired compose-ha node', () => {
  // After a compose-ha failover the old primary keeps its app tier stopped
  // by design (ha.js failover step 2); db is recreated and must be up.
  const composeHa = () => ({
    environments: {
      prod: {
        config: {},
        checks: {
          remoteHealth: { ok: true, url: 'https://x/api/health/ready' },
          tls: { state: 'trusted' },
          containers: {
            'letsgo-prod-standby': {
              kind: 'compose',
              ip: '2.2.2.2',
              rows: [row('db', 'healthy'), row('app', 'healthy'), row('traefik', 'healthy')],
            },
            'letsgo-prod-primary': {
              kind: 'compose',
              ip: '1.1.1.1',
              rows: [
                row('db', 'healthy'),
                row('traefik', 'healthy'),
                ...APP_TIER_RESTART_SERVICES.map((svc) =>
                  row(svc, 'unhealthy', 'exited', 'Exited (0) 2 minutes ago'),
                ),
              ],
            },
          },
        },
      },
    },
  });
  const retired = { ip: '1.1.1.1', allowedExited: APP_TIER_RESTART_SERVICES };

  it('passes when exactly the allowed containers are exited on the retired node', () => {
    expect(assessStatusJson(composeHa(), 'prod', { retired })).toEqual({ ok: true });
  });
  it('matches the retired node by serverName as well as ip', () => {
    expect(
      assessStatusJson(composeHa(), 'prod', {
        retired: { serverName: 'letsgo-prod-primary', allowedExited: APP_TIER_RESTART_SERVICES },
      }),
    ).toEqual({ ok: true });
  });
  it('fails when the retired node has db exited', () => {
    const j = composeHa();
    j.environments.prod.checks.containers['letsgo-prod-primary'].rows[0] = row(
      'db',
      'unhealthy',
      'exited',
      'Exited (1) 2 minutes ago',
    );
    expect(assessStatusJson(j, 'prod', { retired })).toMatchObject({
      ok: false,
      retryable: false,
      problems: ['letsgo-prod-primary: db exited Exited (1) 2 minutes ago'],
    });
  });
  it('fails when the retired node has an unlisted container exited', () => {
    const j = composeHa();
    j.environments.prod.checks.containers['letsgo-prod-primary'].rows[1] = row(
      'traefik',
      'unhealthy',
      'exited',
      'Exited (128) 2 minutes ago',
    );
    expect(assessStatusJson(j, 'prod', { retired })).toMatchObject({
      ok: false,
      retryable: false,
      problems: ['letsgo-prod-primary: traefik exited Exited (128) 2 minutes ago'],
    });
  });
  it('an allowed container that is unhealthy but not exited still fails on the retired node', () => {
    const j = composeHa();
    const rows = j.environments.prod.checks.containers['letsgo-prod-primary'].rows;
    rows[rows.length - 1] = row('app', 'unhealthy', 'unhealthy', '');
    expect(assessStatusJson(j, 'prod', { retired })).toMatchObject({
      ok: false,
      retryable: false,
      problems: ['letsgo-prod-primary: app unhealthy'],
    });
  });
  it('the retired node is not excused a read that failed', () => {
    const j = composeHa();
    // biome-ignore lint/suspicious/noExplicitAny: deliberately shaping an error-only container entry
    (j.environments.prod.checks.containers as any)['letsgo-prod-primary'] = {
      kind: 'compose',
      ip: '1.1.1.1',
      rows: [],
      error: 'ssh timeout',
    };
    expect(assessStatusJson(j, 'prod', { retired })).toMatchObject({
      ok: false,
      retryable: true,
      problems: ['letsgo-prod-primary: unreadable (ssh timeout)'],
    });
  });
  it('a non-retired server with an app container exited fails as before', () => {
    const j = composeHa();
    j.environments.prod.checks.containers['letsgo-prod-standby'].rows[1] = row(
      'app',
      'unhealthy',
      'exited',
      'Exited (1) 1 minute ago',
    );
    expect(assessStatusJson(j, 'prod', { retired })).toMatchObject({
      ok: false,
      retryable: false,
      problems: ['letsgo-prod-standby: app exited Exited (1) 1 minute ago'],
    });
  });
});

describe('checkStatusHealth', () => {
  it('polls while retryable, then passes', async () => {
    let n = 0;
    const runCli = vi.fn(async () => {
      n += 1;
      const j = structuredClone(green);
      if (n === 1) j.environments.prod.checks.containers.p.rows.push(row('app', 'starting'));
      return { exitCode: 0, stdout: JSON.stringify(j), stderr: '' };
    });
    const r = await checkStatusHealth({
      projectDir: '/tmp/x',
      envName: 'prod',
      timeoutMs: 1000,
      pollMs: 1,
      runCli: runCli as never,
    });
    expect(r.status).toBe('pass');
    expect(runCli).toHaveBeenCalledTimes(2);
    expect(runCli.mock.calls[0][0]).toBe('status -json');
  });
  it('keeps observing a failed probe after a moved record, and fails at the deadline', async () => {
    const stale = structuredClone(green);
    stale.environments.prod.checks.remoteHealth.ok = false;
    const stdouts = [stale, green].map((j) => JSON.stringify(j));
    const recovers = vi.fn(async () => ({
      exitCode: 0,
      stdout: stdouts.shift() as string,
      stderr: '',
    }));
    await expect(
      checkStatusHealth({
        projectDir: '/x',
        envName: 'prod',
        timeoutMs: 1000,
        pollMs: 1,
        recordJustMoved: true,
        runCli: recovers as never,
      }),
    ).resolves.toMatchObject({ status: 'pass' });
    expect(recovers).toHaveBeenCalledTimes(2);

    const never = vi.fn(async () => ({
      exitCode: 0,
      stdout: JSON.stringify(stale),
      stderr: '',
    }));
    await expect(
      checkStatusHealth({
        projectDir: '/x',
        envName: 'prod',
        timeoutMs: 5,
        pollMs: 1,
        recordJustMoved: true,
        runCli: never as never,
      }),
    ).resolves.toMatchObject({ status: 'fail' });
  });

  it('the window after a compose-ha failover is past the longest TTL a provider allows', async () => {
    // Every backend stores RECORD_TTL except Linode, whose enum rounds it up;
    // read what Linode is actually sent for a record we create.
    let linodeTtlS = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') linodeTtlS = JSON.parse(String(init.body)).ttl_sec;
      const body = url.endsWith('/records')
        ? { data: [], page: 1, pages: 1, results: 0 }
        : { id: 1, domain: 'example.com' };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    try {
      await createLinodeRecord('tok', '1', { type: 'A', name: 'example.com', value: '192.0.2.1' });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(linodeTtlS, 'the Linode create was never sent').toBeGreaterThan(0);
    const longestTtlS = Math.max(RECORD_TTL, linodeTtlS);
    expect(STATUS_WINDOW_AFTER_FLIP_MS).toBeGreaterThan(longestTtlS * 1000);
  });

  it('fails immediately on a non-retryable problem', async () => {
    const j = structuredClone(green);
    j.environments.prod.checks.containers.p.rows.push(
      row('traefik', 'unhealthy', 'exited', 'Exited (1)'),
    );
    const runCli = vi.fn(async () => ({ exitCode: 0, stdout: JSON.stringify(j), stderr: '' }));
    const r = await checkStatusHealth({
      projectDir: '/tmp/x',
      envName: 'prod',
      timeoutMs: 1000,
      pollMs: 1,
      runCli: runCli as never,
    });
    expect(r.status).toBe('fail');
    expect(r.errorMessage).toContain('traefik exited Exited (1)');
    expect(runCli).toHaveBeenCalledTimes(1);
  });
  const unreadable = () => {
    const j = structuredClone(green);
    // biome-ignore lint/suspicious/noExplicitAny: deliberately shaping an error-only container entry
    (j.environments.prod.checks.containers as any).p = {
      kind: 'k8s',
      ip: '1.1.1.1',
      rows: [],
      error: 'cluster snapshot failed: ssh timeout',
    };
    return j;
  };
  it('keeps observing past a read that failed, and passes once the server reads healthy', async () => {
    let n = 0;
    const runCli = vi.fn(async () => {
      n += 1;
      return { exitCode: 0, stdout: JSON.stringify(n === 1 ? unreadable() : green), stderr: '' };
    });
    const r = await checkStatusHealth({
      projectDir: '/tmp/x',
      envName: 'prod',
      timeoutMs: 1000,
      pollMs: 1,
      runCli: runCli as never,
    });
    expect(r.status).toBe('pass');
    expect(runCli).toHaveBeenCalledTimes(2);
  });
  it('fails, naming the reason, only when the server is still unreadable at the deadline', async () => {
    const runCli = vi.fn(async () => ({
      exitCode: 0,
      stdout: JSON.stringify(unreadable()),
      stderr: '',
    }));
    const started = Date.now();
    const r = await checkStatusHealth({
      projectDir: '/tmp/x',
      envName: 'prod',
      timeoutMs: 60,
      pollMs: 10,
      runCli: runCli as never,
    });
    expect(r.status).toBe('fail');
    expect(r.errorMessage).toBe('p: unreadable (cluster snapshot failed: ssh timeout)');
    expect(runCli.mock.calls.length).toBeGreaterThan(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
  });
  it('fails when the CLI exits non-zero or emits invalid JSON', async () => {
    const bad = vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'boom' }));
    expect(
      (
        await checkStatusHealth({
          projectDir: '/tmp/x',
          envName: 'prod',
          timeoutMs: 10,
          pollMs: 1,
          runCli: bad as never,
        })
      ).status,
    ).toBe('fail');
    const junk = vi.fn(async () => ({ exitCode: 0, stdout: 'not json', stderr: '' }));
    expect(
      (
        await checkStatusHealth({
          projectDir: '/tmp/x',
          envName: 'prod',
          timeoutMs: 10,
          pollMs: 1,
          runCli: junk as never,
        })
      ).status,
    ).toBe('fail');
  });
});
