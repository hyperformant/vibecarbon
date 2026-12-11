/**
 * The rows on the admin Services Status panel, and restarts.
 *
 * The panel lists the containers this environment runs and no others:
 * - app, db and traefik everywhere;
 * - app-docker-proxy only where it runs: a production compose deployment,
 *   which sets DOCKER_API_PROXY, and it is pinged. Local dev talks to the
 *   host socket and k8s has no Docker API, so neither lists it;
 * - s3 (Garage, the dev object store) only when Docker reports it running.
 *
 * Restarts need the docker CLI and compose files next to the API, which only
 * local dev has, so production and k8s offer none. Neither proxy is ever
 * restartable, and restart-all never restarts `app`: that is the
 * process answering the request.
 */

import type { HonoVariables } from '@server/types';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SUPER_ADMIN } from '../../../_helpers/factories';

// These routes sit behind the aal2 gate; the MFA setting is not under test here.
vi.mock('@server/lib/mfa-settings', () => ({ isMfaGloballyEnabled: async () => false }));
vi.mock('@server/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@server/db/client', () => ({
  pingDb: vi.fn(async () => ({ ok: true as const, latencyMs: 1 })),
}));
const { exec } = vi.hoisted(() => ({
  exec: vi.fn(
    (_cmd: string, _opts: unknown, cb: (err: Error | null, out: { stdout: string }) => void) =>
      cb(null, { stdout: '' }),
  ),
}));
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  exec,
}));

vi.mock('@server/auth', () => ({
  auth: { handler: vi.fn(async () => Response.json({ ok: true })) },
}));
const { listProjectContainers } = vi.hoisted(() => ({
  listProjectContainers: vi.fn(async (): Promise<Array<Record<string, string>>> => []),
}));
vi.mock('@server/lib/docker-api', async (orig) => ({
  ...(await orig<typeof import('@server/lib/docker-api')>()),
  listProjectContainers,
}));

/** What the Docker listing returns for a running litetest dev stack. */
const DEV_STACK = ['app', 'traefik', 'db', 's3'].map((service) => ({
  id: `id-${service}`,
  name: `litetest-${service}`,
  service,
}));


/** Load the routes fresh under `env` (the runtime is read at module load). */
async function appWith(env: Record<string, string>) {
  vi.resetModules();
  vi.stubEnv('KUBERNETES_SERVICE_HOST', '');
  vi.stubEnv('DOCKER_API_PROXY', '');
  vi.stubEnv('PROJECT_NAME', '');
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 200 })),
  );
  const { servicesStatusRoutes } = await import('@server/routes/_internal/services-status');
  const app = new Hono<{ Variables: HonoVariables }>();
  app.use('*', async (c, next) => {
    // biome-ignore lint/suspicious/noExplicitAny: minimal injected user
    c.set('user', SUPER_ADMIN as any);
    await next();
  });
  app.route('/status', servicesStatusRoutes);
  return app;
}

interface Row {
  name: string;
  container: string;
  status: string;
  restartable?: boolean;
}

async function rows(env: Record<string, string>): Promise<Row[]> {
  const res = await (await appWith(env)).request('/status');
  expect(res.status).toBe(200);
  return ((await res.json()) as { services: Row[] }).services;
}

async function containers(env: Record<string, string>): Promise<string[]> {
  return (await rows(env)).map((s) => s.container);
}

afterEach(() => {
  exec.mockClear();
  listProjectContainers.mockReset();
  listProjectContainers.mockResolvedValue([]);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('services status: core rows', () => {
  it('lists app, db and traefik with no socket proxy in local dev', async () => {
    const rows = await containers({});
    expect(rows).toEqual(expect.arrayContaining(['app', 'db', 'traefik']));
    expect(rows).not.toContain('app-docker-proxy');
  });

  it('lists and pings the app proxy when DOCKER_API_PROXY is set', async () => {
    const rows = await containers({ DOCKER_API_PROXY: 'http://app-docker-proxy:2375/' });
    expect(rows).toContain('app-docker-proxy');
    expect(rows).not.toContain('docker-socket-proxy');
    const ping = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(ping).toContain('http://app-docker-proxy:2375/_ping');
  });

  it('never lists the socket proxy on k8s, even with DOCKER_API_PROXY set', async () => {
    const rows = await containers({
      KUBERNETES_SERVICE_HOST: '10.43.0.1',
      DOCKER_API_PROXY: 'http://app-docker-proxy:2375',
    });
    expect(rows).toEqual(expect.arrayContaining(['app', 'db', 'traefik']));
    expect(rows).not.toContain('app-docker-proxy');
  });

  it("the log viewer accepts the proxy's container", async () => {
    const env = { DOCKER_API_PROXY: 'http://app-docker-proxy:2375', PROJECT_NAME: 'litetest' };
    for (const proxy of ['app-docker-proxy']) {
      const res = await (await appWith(env)).request(`/status/logs?container=${proxy}`);
      expect(res.status, proxy).toBe(200);
    }
    const bogus = await (await appWith(env)).request('/status/logs?container=not-a-service');
    expect(bogus.status).toBe(400);
  });
});

describe('services status: discovered containers', () => {
  it('lists the running dev stack, Garage included, and nothing else', async () => {
    listProjectContainers.mockResolvedValue(DEV_STACK);
    const listed = await rows({ PROJECT_NAME: 'litetest' });
    expect(listed.map((r) => r.container).sort()).toEqual(['app', 'db', 's3', 'traefik']);
    expect(listed.find((r) => r.container === 's3')).toMatchObject({
      name: 'Storage (S3)',
      status: 'healthy',
    });
  });

  it('never lists s3 when no s3 container runs (production)', async () => {
    listProjectContainers.mockResolvedValue(DEV_STACK.filter((c) => c.service !== 's3'));
    expect(await containers({ PROJECT_NAME: 'litetest' })).not.toContain('s3');
  });

  it("reports s3 unhealthy when its container's healthcheck fails", async () => {
    listProjectContainers.mockResolvedValue(
      DEV_STACK.map((c) => (c.service === 's3' ? { ...c, health: 'unhealthy' } : c)),
    );
    const s3 = (await rows({ PROJECT_NAME: 'litetest' })).find((r) => r.container === 's3');
    expect(s3).toMatchObject({ status: 'unhealthy', error: 'Container not healthy' });
  });

  it('does not list env-flagged add-ons whose containers Docker says are absent', async () => {
    listProjectContainers.mockResolvedValue(DEV_STACK);
    expect(await containers({ PROJECT_NAME: 'litetest', N8N_ENABLED: 'true' })).not.toContain(
      'n8n',
    );
  });
});

// The admin pages learn which add-ons are on from `enabledAddons`, at request
// time: one app image serves every environment, so the build knows none of
// them. Enabled is the environment's own setting (<NAME>_ENABLED, written by
// `carbon8 add`), whatever the add-on's health and wherever Docker can or
// cannot be asked.
describe('services status: enabled add-ons', () => {
  async function status(env: Record<string, string>, fetchImpl?: typeof fetch) {
    const app = await appWith(env);
    if (fetchImpl) vi.stubGlobal('fetch', fetchImpl);
    const res = await app.request('/status');
    expect(res.status).toBe(200);
    return (await res.json()) as { enabledAddons: string[]; services: Row[] };
  }

  it('names none while no add-on is on', async () => {
    expect((await status({})).enabledAddons).toEqual([]);
    const off = { OBSERVABILITY_ENABLED: 'false', REDIS_ENABLED: '', N8N_ENABLED: 'TRUE' };
    expect((await status(off)).enabledAddons).toEqual([]);
  });

  it('names an enabled add-on on compose though none of its containers runs', async () => {
    listProjectContainers.mockResolvedValue(DEV_STACK);
    const body = await status({ PROJECT_NAME: 'litetest', OBSERVABILITY_ENABLED: 'true' });
    expect(body.enabledAddons).toEqual(['observability']);
    expect(body.services.map((r) => r.container)).not.toContain('grafana');
  });

  it('names an enabled add-on on k8s while it is unhealthy', async () => {
    const down = vi.fn(async () => {
      throw new Error('fetch failed');
    }) as unknown as typeof fetch;
    const env = { KUBERNETES_SERVICE_HOST: '10.43.0.1', OBSERVABILITY_ENABLED: 'true' };
    const body = await status(env, down);
    expect(body.enabledAddons).toEqual(['redis', 'observability']);
    expect(body.services.find((r) => r.container === 'grafana')?.status).toBe('unhealthy');
  });

  it('names redis on every k8s deploy, and on compose only while its flag is on', async () => {
    const k8s = { KUBERNETES_SERVICE_HOST: '10.43.0.1' };
    expect((await status(k8s)).enabledAddons).toEqual(['redis']);
    expect((await status({ ...k8s, REDIS_ENABLED: 'false' })).enabledAddons).toEqual(['redis']);
    expect((await status({ REDIS_ENABLED: 'false' })).enabledAddons).toEqual([]);
    expect((await status({ REDIS_ENABLED: 'true' })).enabledAddons).toEqual(['redis']);
  });

  it('names each add-on by the name `carbon8 add` knows it by', async () => {
    const all = {
      REDIS_ENABLED: 'true',
      N8N_ENABLED: 'true',
      METABASE_ENABLED: 'true',
      OBSERVABILITY_ENABLED: 'true',
    };
    expect((await status(all)).enabledAddons.sort()).toEqual([
      'metabase',
      'n8n',
      'observability',
      'redis',
    ]);
  });
});

// The same answer says what the operator calls this environment, which
// differs between the environments of one image. Where the panels live does
// not: /admin/<name> on the app's origin in every mode, so it is not asked.
describe('services status: the environment this app runs in', () => {
  async function answer(env: Record<string, string>) {
    const app = await appWith(env);
    const res = await app.request('/status');
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  it('says nothing about how the admin panels are routed: one rule in every mode', async () => {
    expect(await answer({})).not.toHaveProperty('adminRouting');
    expect(await answer({ KUBERNETES_SERVICE_HOST: '10.43.0.1' })).not.toHaveProperty('adminRouting');
  });

  it('names the environment the deploy gave it', async () => {
    expect((await answer({ CARBON8_ENV: 'staging' })).environment).toBe('staging');
    const k8s = { KUBERNETES_SERVICE_HOST: '10.43.0.1', CARBON8_ENV: 'qa' };
    expect((await answer(k8s)).environment).toBe('qa');
  });

  it('falls back to development on a dev host and production in a cluster', async () => {
    expect((await answer({ CARBON8_ENV: '' })).environment).toBe('development');
    const k8s = { KUBERNETES_SERVICE_HOST: '10.43.0.1', CARBON8_ENV: '' };
    expect((await answer(k8s)).environment).toBe('production');
  });
});

describe('services restart', () => {
  it('restarts every restartable service except app, the process answering', async () => {
    listProjectContainers.mockResolvedValue(DEV_STACK);
    const app = await appWith({ PROJECT_NAME: 'litetest' });
    const res = await app.request('/status/restart', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: Array<{ container: string }> };
    const restarted = body.results.map((r) => r.container).sort();
    expect(restarted).toEqual(['db', 's3', 'traefik']);
    const commands = exec.mock.calls.map(([cmd]) => cmd);
    expect(commands).not.toContain('docker compose restart app');
    expect(commands).toContain('docker compose restart db');
  });

  it('never restarts the socket proxy, alone or in restart-all', async () => {
    const env = { DOCKER_API_PROXY: 'http://app-docker-proxy:2375' };
    const listed = await rows(env);
    for (const proxy of ['app-docker-proxy']) {
      expect(listed.find((r) => r.container === proxy)?.restartable, proxy).toBe(false);

      const single = await (await appWith(env)).request(`/status/restart/${proxy}`, {
        method: 'POST',
      });
      expect(single.status, proxy).toBe(400);
    }

    const all = await (await appWith(env)).request('/status/restart', { method: 'POST' });
    const body = (await all.json()) as { results: Array<{ container: string }> };
    const commands = exec.mock.calls.map(([cmd]) => cmd);
    for (const proxy of ['app-docker-proxy']) {
      expect(body.results.map((r) => r.container)).not.toContain(proxy);
      expect(commands).not.toContain(`docker compose restart ${proxy}`);
    }
  });

  it('offers no restart in the production container, which has no docker CLI', async () => {
    const env = { NODE_ENV: 'production', DOCKER_API_PROXY: 'http://app-docker-proxy:2375' };
    expect((await rows(env)).every((r) => r.restartable === false)).toBe(true);
    const res = await (await appWith(env)).request('/status/restart/db', { method: 'POST' });
    expect(res.status).toBe(501);
    expect(exec).not.toHaveBeenCalled();
  });

  it('marks the dev stack restartable', async () => {
    listProjectContainers.mockResolvedValue(DEV_STACK);
    const listed = await rows({ PROJECT_NAME: 'litetest' });
    expect(listed.every((r) => r.restartable === true)).toBe(true);
  });
});
