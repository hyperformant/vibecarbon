import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  renderBundle,
  renderTraefikRoutes,
  TRAEFIK_ROUTES_FILE,
} from '../../../src/lib/deploy/bundle.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const routers = (text: string) => JSON.parse(text.replace(/^#.*$/gm, '')).http.routers;

describe('renderTraefikRoutes', () => {
  it('routes only the enabled add-ons, each to its compose service', () => {
    const text = renderTraefikRoutes({ domain: 'example.com', features: { n8n: true } });
    const r = routers(text);
    expect(Object.keys(r).sort()).toEqual(
      [
        'app',
        'app-http',
        'app-internal-deny',
        'dashboard',
        'dashboard-http',
        'n8n',
        'n8n-http',
      ].sort(),
    );
    expect(r.n8n.rule).toBe('Host(`n8n.example.com`)');
    expect(JSON.parse(text.replace(/^#.*$/gm, '')).http.services.n8n.loadBalancer.servers).toEqual([
      { url: 'http://n8n:5678' },
    ]);
  });

  it('falls back to localhost without a domain, as the compose labels did', () => {
    const r = routers(renderTraefikRoutes({}));
    expect(r.app.rule).toBe('Host(`localhost`)');
    expect(r.dashboard.rule).toBe('Host(`traefik.localhost`)');
  });
});

describe('renderBundle volumes/traefik', () => {
  const cwd = process.cwd();
  let dir = '';
  afterEach(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it("ships the project's own route files, never the dev-only ones, and writes the routes over a project copy", () => {
    dir = createTempDir('vc-bundle-traefik-');
    writeFileSync(join(dir, '.env'), '');
    const traefik = join(dir, 'volumes', 'traefik');
    mkdirSync(traefik, { recursive: true });
    for (const f of [
      'middlewares.yml',
      'middlewares.dev.yml',
      'vite-dev.yml',
      'mine.yml',
      TRAEFIK_ROUTES_FILE,
    ]) {
      writeFileSync(join(traefik, f), '# project copy\n');
    }
    process.chdir(dir);

    const stage = renderBundle('myproj', { domain: 'example.com' });
    try {
      const shipped = readdirSync(join(stage, 'volumes', 'traefik')).sort();
      expect(shipped).toEqual(
        ['middlewares.yml', 'mine.yml', 'tls-default.yml', TRAEFIK_ROUTES_FILE].sort(),
      );
      expect(
        readFileSync(join(stage, 'volumes', 'traefik', TRAEFIK_ROUTES_FILE), 'utf8'),
      ).toContain('Host(`example.com`)');
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });
});
