import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load, loadAll } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { renderTraefikRoutes } from '../../../src/lib/deploy/bundle.js';

/**
 * Admin-surface auth contract (2026-07-23 security audit). The platform has
 * exactly ONE elevated role: super_admin (`user.role`). There is NO
 * platform `admin` role — `admin` belongs to the org-membership axis
 * (OWNER/ADMIN/MEMBER), enforced by RLS, never by ForwardAuth. So EVERY
 * privileged dashboard is super_admin-gated, and the `admin-auth` ForwardAuth
 * middleware itself requires super_admin (parity across compose + k8s); a
 * `?role=admin` / `?roles=admin,...` gate would reference a role nothing
 * assigns and create a compose-vs-k8s asymmetry trap.
 */

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf-8');

// The compose prod routes, every add-on on (renderTraefikRoutes emits JSON).
const routes = JSON.parse(
  renderTraefikRoutes({
    domain: 'example.com',
    features: { observability: true, n8n: true, metabase: true },
  }).replace(/^#.*$/gm, ''),
).http.routers as Record<string, { rule: string; middlewares?: string[]; service: string }>;

describe('compose prod: admin surfaces are super_admin-gated', () => {
  it.each(['dashboard', 'grafana', 'n8n', 'metabase'])('%s uses super-admin-auth', (name) => {
    expect(routes[name].middlewares).toContain('super-admin-auth');
  });

  it('no shipped router uses the bare admin-auth chain', () => {
    for (const r of Object.values(routes)) expect(r.middlewares ?? []).not.toContain('admin-auth');
  });
});

describe('compose and k8s serve each admin panel the same way', () => {
  // The k8s IngressRoutes, by the path they match.
  const k8sFiles = [
    'carbon/k8s/base/traefik/ingressroute.yaml',
    'services/observability/k8s/ingressroute.yaml',
    'services/n8n/k8s/ingressroute.yaml',
    'services/metabase/k8s/ingressroute.yaml',
  ];
  type Route = { match: string; middlewares?: { name: string }[] };
  const k8s = new Map<string, string[]>();
  for (const rel of k8sFiles) {
    for (const doc of loadAll(read(rel)) as { spec?: { routes?: Route[] } }[]) {
      for (const r of doc?.spec?.routes ?? []) {
        const path = /^PathPrefix\(`(\/admin\/[a-z0-9]+)`\)$/.exec(r.match)?.[1];
        if (path)
          k8s.set(
            path,
            (r.middlewares ?? []).map((m) => m.name),
          );
      }
    }
  }
  // super-admin-auth is compose's chain of the two middlewares k8s lists.
  const compose = new Map<string, string[]>();
  for (const r of Object.values(routes)) {
    const path = /PathPrefix\(`(\/admin\/[a-z0-9]+)`\)$/.exec(r.rule)?.[1];
    if (!path) continue;
    compose.set(
      path,
      (r.middlewares ?? []).flatMap((m) =>
        m === 'super-admin-auth' ? ['strip-proxy-headers', 'admin-auth'] : [m],
      ),
    );
  }

  it('serves the same paths in both modes', () => {
    expect([...compose.keys()].sort()).toEqual(
      ['/admin/grafana', '/admin/metabase', '/admin/n8n', '/admin/traefik'].sort(),
    );
    expect([...k8s.keys()].sort()).toEqual([...compose.keys()].sort());
  });

  it.each(['/admin/traefik', '/admin/grafana', '/admin/n8n', '/admin/metabase'])(
    '%s: the same middlewares in the same order, ForwardAuth first after the header strip',
    (path) => {
      expect(k8s.get(path)).toEqual(compose.get(path));
      expect(compose.get(path)?.slice(0, 3)).toEqual([
        'strip-proxy-headers',
        'admin-auth',
        'security-headers',
      ]);
    },
  );

  it('the compose strip middlewares strip exactly the k8s prefixes', () => {
    const rendered = JSON.parse(
      renderTraefikRoutes({
        domain: 'example.com',
        features: { observability: true, n8n: true, metabase: true },
      }).replace(/^#.*$/gm, ''),
    ).http.middlewares;
    const k8sMw = loadAll(read('carbon/k8s/base/traefik/middleware.yaml')) as {
      metadata?: { name: string };
      spec?: { stripPrefix?: { prefixes: string[] } };
    }[];
    for (const name of ['strip-admin-n8n-prefix', 'strip-admin-metabase-prefix']) {
      const k = k8sMw.find((d) => d?.metadata?.name === name)?.spec?.stripPrefix;
      expect(rendered[name].stripPrefix).toEqual(k);
    }
    // Grafana serves its sub-path itself, and Traefik its dashboard under
    // --api.basePath: neither is stripped in either mode.
    expect(Object.keys(rendered)).not.toContain('strip-admin-grafana-prefix');
    expect(Object.keys(rendered)).not.toContain('strip-admin-traefik-prefix');
  });

  it('both Traefiks serve their dashboard and API under /admin/traefik', () => {
    const composeTraefik = load(
      read('carbon/docker-compose.prod.yml').replace(/!(reset|override)\b/g, ''),
    ) as { services: { traefik: { command: string[] } } };
    expect(composeTraefik.services.traefik.command).toContain('--api.basePath=/admin/traefik');
    expect(read('carbon/k8s/base/traefik/deployment.yaml')).toContain(
      '- --api.basePath=/admin/traefik',
    );
  });
});

describe('ForwardAuth gates require super_admin on every edge (no phantom admin role)', () => {
  it.each([
    'carbon/volumes/traefik/middlewares.yml',
    'carbon/volumes/traefik/middlewares.dev.yml',
    'carbon/k8s/base/traefik/middleware.yaml',
  ])('%s admin-auth gate requires role=super_admin', (rel) => {
    const mw = read(rel);
    expect(mw).toMatch(/verify-role\?role=super_admin/);
    // The phantom-admin forms must never come back.
    expect(mw).not.toContain('verify-role?role=admin');
    expect(mw).not.toContain('roles=admin,super_admin');
  });
});

describe('verify-role (ForwardAuth trust anchor) is not publicly reachable', () => {
  it('compose denies the public /api/_internal/verify-role route (internal-only)', () => {
    expect(routes['app-internal-deny'].rule).toContain('PathPrefix(`/api/_internal/verify-role`)');
    expect(routes['app-internal-deny'].middlewares).toEqual(['internal-only']);
  });

  it('k8s denies the public verify-role route via the internal-only middleware', () => {
    const ingress = read('carbon/k8s/base/traefik/ingressroute.yaml');
    expect(ingress).toMatch(/PathPrefix\(`\/api\/_internal\/verify-role`\)[\s\S]*?internal-only/);
  });

  it('the browser-facing /api/_internal/services path is NOT blanket-blocked', () => {
    // services/status + restart + logs are called by the admin panel and stay
    // public (super_admin-gated in-handler); only verify-role is denied.
    for (const r of Object.values(routes))
      expect(r.rule).not.toContain('PathPrefix(`/api/_internal`)');
  });
});
