import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderTraefikRoutes } from '../../../src/lib/deploy/bundle.js';

/**
 * Single-origin routing contract (2026-07-23): production serves ONE public
 * origin, and on compose the app owns all of it — auth (/api/auth), the API
 * and the SPA's /auth/callback landing page, which any /auth prefix rule
 * would swallow and break every login. No database gateway path is routed.
 * The retired api.<domain> host must never come back: the app server treats
 * SITE_URL as the site origin (billing return URLs, newsletter links, CSP),
 * and a split-origin regression re-breaks all of those at once.
 */

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf-8');

describe('single-origin routing: compose prod', () => {
  // The compose file and the routes the deploy renders, every add-on on.
  const rendered = renderTraefikRoutes({
    domain: 'example.com',
    features: { observability: true, n8n: true, metabase: true },
  });
  const compose = read('carbon/docker-compose.prod.yml') + rendered;
  const routers = JSON.parse(rendered.replace(/^#.*$/gm, '')).http.routers;

  it('routes no database gateway prefix, versioned or bare', () => {
    // Auth runs in the app, data goes through the app's /api, and uploads go
    // browser -> S3 via app-issued presigned URLs.
    for (const prefix of ['/rest', '/realtime', '/auth', '/storage']) {
      expect(compose).not.toContain(`${prefix}/v1`);
      expect(compose).not.toMatch(new RegExp(`PathPrefix\\(\`${prefix}\`\\)`));
    }
  });

  it('has no api.<domain> host router', () => {
    expect(compose).not.toContain('Host(`api.');
  });

  it('the app catch-all keeps an explicit lowest priority', () => {
    expect(routers.app.priority).toBe(1);
    expect(routers['app-http'].priority).toBe(1);
  });

  it('never exposes a database-admin path (/pg) publicly', () => {
    expect(compose).not.toMatch(/PathPrefix\(`\/pg/);
  });

  it('every router is on the apex: no admin subdomain', () => {
    for (const r of Object.values(routers) as { rule: string }[]) {
      expect(r.rule).toMatch(/^Host\(`example\.com`\)( && PathPrefix\(`[^`]+`\))?$/);
    }
  });

  it('routes nothing under /api but the app (the verify-role deny goes to the app)', () => {
    for (const r of Object.values(routers) as { rule: string; service: string }[]) {
      if (r.rule.includes('PathPrefix(`/api')) expect(r.service).toBe('app');
    }
  });
});

describe('single-origin routing: k8s ingress', () => {
  const ingress = read('carbon/k8s/base/traefik/ingressroute.yaml');

  it('routes no database gateway prefix: every public path is the app', () => {
    for (const prefix of ['/rest', '/realtime', '/auth', '/storage']) {
      expect(ingress).not.toContain(`${prefix}/v1`);
    }
    // Both entrypoints keep their app catch-all.
    expect(ingress.split('PathPrefix(`/`)').length - 1).toBe(2); // websecure + web(redirect)
  });

  it('routes no admin console from the chart', () => {
    expect(ingress).not.toMatch(/PathPrefix\(`\/(_next|project|admin\/studio)`\)/);
  });

  it('never uses bare (unversioned) gateway prefixes — the SPA owns /auth/callback', () => {
    for (const bare of ['/auth', '/rest', '/realtime', '/storage']) {
      expect(ingress).not.toMatch(new RegExp(`PathPrefix\\(\`${bare}\`\\)`));
    }
  });

  it('never exposes a database-admin path (/pg) publicly', () => {
    expect(ingress).not.toMatch(/PathPrefix\(`\/pg/);
  });

  it("routes nothing under /api to Traefik's own API (it lives under /admin/traefik)", () => {
    expect(ingress).not.toMatch(/PathPrefix\(`\/api\/(?!_internal\/verify-role)/);
  });
});

describe('single-origin routing: server CSP', () => {
  it('the server never derives an api. origin from SITE_URL', () => {
    const server = read('carbon/src/server/index.ts');
    expect(server).not.toContain("https://api.'");
    expect(server).not.toContain('https://api.`');
  });
});
