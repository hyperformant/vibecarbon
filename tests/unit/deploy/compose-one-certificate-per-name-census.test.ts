/**
 * FAMILY CENSUS: one certificate per name on compose.
 *
 * (k8s twin: one-certificate-per-name-census.test.ts.) A router with its own
 * `tls.certresolver` orders a second certificate for a name the default
 * store certificate (renderTraefikDefaultCert) already covers.
 *
 * Only the app's apex router has a resolver (the apex is outside the default
 * certificate); every other HTTPS router has `tls` and takes the default by
 * SNI. Checked on renderTraefikRoutes' output with every add-on on, and on
 * every compose file under carbon/ and services/<name>/compose/.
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
