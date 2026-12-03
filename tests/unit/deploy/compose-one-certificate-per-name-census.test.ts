/**
 * FAMILY CENSUS: one certificate per name on compose.
 *
 * The k8s member of this class (the observability add-on's grafana-tls for
 * the app domain, see one-certificate-per-name-census.test.ts) let Traefik
 * serve either of two certificates for one name. On compose the same shape
 * is a router with its own `tls.certresolver`: Traefik's ACME resolver then
 * orders a certificate for that router's Host() on top of the default store
 * certificate (renderTraefikDefaultCert in src/lib/deploy/bundle.js), which
 * already covers every enabled add-on subdomain (its names are explicit, so
 * HTTP-01 can validate each). Two certificates for grafana.${DOMAIN}, and
 * a second ACME order per add-on on every fresh server.
 *
 * The rule: the app's apex router is the only router with a resolver (the
 * apex is deliberately outside the default store certificate). Every other
 * HTTPS router has `tls` and takes the default store certificate by SNI.
 *
 * Server routes are the file renderTraefikRoutes renders, read here with
 * every add-on on. Compose labels are local dev only (Traefik reads no Docker
 * API on servers), and every compose file under carbon/ and
 * services/<name>/compose/ is walked so none of them orders a certificate.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { renderTraefikRoutes } from '../../../src/lib/deploy/bundle.js';
import { REPO_ROOT } from '../../_shared/source-files.js';

const composeFiles = [
  ...readdirSync(join(REPO_ROOT, 'carbon'))
    .filter((f) => /^docker-compose.*\.ya?ml$/.test(f))
    .map((f) => join('carbon', f)),
  ...readdirSync(join(REPO_ROOT, 'services'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(REPO_ROOT, 'services', e.name, 'compose')))
    .flatMap((e) =>
      readdirSync(join(REPO_ROOT, 'services', e.name, 'compose'))
        .filter((f) => /^docker-compose.*\.ya?ml$/.test(f))
        .map((f) => join('services', e.name, 'compose', f)),
    ),
];

type Router = { file: string; service: string; name: string; labels: Map<string, string> };

// Template placeholders ({{PROJECT_NAME}}) are not valid unquoted YAML, and
// Compose's merge tags (`!reset`, `!override`) are not YAML core.
const readYamlText = (path: string) =>
  readFileSync(path, 'utf8')
    .replace(/\{\{[^}]*\}\}/g, 'x')
    .replace(/!(reset|override)\b/g, '');

function routers(): Router[] {
  const out: Router[] = [];
  for (const file of composeFiles) {
    const doc = load(readYamlText(join(REPO_ROOT, file))) as {
      services?: Record<string, { labels?: string[] | Record<string, string> }>;
    };
    for (const [service, def] of Object.entries(doc?.services ?? {})) {
      const raw = def?.labels ?? [];
      const pairs: [string, string][] = Array.isArray(raw)
        ? raw.map((l) => {
            const at = String(l).indexOf('=');
            return [String(l).slice(0, at), String(l).slice(at + 1)];
          })
        : Object.entries(raw);
      const byRouter = new Map<string, Map<string, string>>();
      for (const [k, v] of pairs) {
        const m = /^traefik\.http\.routers\.([^.]+)\.(.+)$/.exec(k);
        if (!m) continue;
        if (!byRouter.has(m[1])) byRouter.set(m[1], new Map());
        byRouter.get(m[1])?.set(m[2], v);
      }
      for (const [name, labels] of byRouter) out.push({ file, service, name, labels });
    }
  }
  return out;
}

const all = routers();

const rendered = JSON.parse(
  renderTraefikRoutes({
    domain: 'example.com',
    features: { observability: true, n8n: true, metabase: true },
  }).replace(/^#.*$/gm, ''),
).http.routers as Record<string, { entryPoints: string[]; tls?: { certResolver?: string } }>;

describe('one certificate per name (compose)', () => {
  it('walks the base and the add-on compose files', () => {
    expect(composeFiles).toContain('carbon/docker-compose.prod.yml');
    expect(composeFiles.some((f) => f.startsWith('services/observability/'))).toBe(true);
    expect(all.length).toBeGreaterThan(0);
  });

  it('no compose label orders a certificate', () => {
    const withResolver = all
      .filter((r) => r.labels.has('tls.certresolver'))
      .map((r) => `${r.file}: ${r.service}/${r.name}`);
    expect(withResolver).toEqual([]);
  });

  it("only the app's apex router orders its own certificate", () => {
    const withResolver = Object.entries(rendered)
      .filter(([, r]) => r.tls?.certResolver)
      .map(([name]) => name);
    expect(withResolver).toEqual(['app']);
  });

  it('every other HTTPS router takes the default store certificate (tls)', () => {
    const offenders = Object.entries(rendered)
      .filter(([, r]) => r.entryPoints.includes('websecure') && !r.tls)
      .map(([name]) => name);
    expect(offenders).toEqual([]);
  });
});
