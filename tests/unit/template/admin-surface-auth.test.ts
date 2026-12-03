import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
