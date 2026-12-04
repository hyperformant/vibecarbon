/**
 * Every Traefik the template runs sets the edge options Traefik 3.8 warns
 * about: `global.aliasHeadersStrategy=delete` (it covers every entry point,
 * the internal one too); `%2F`, `%5C`, `%00`, `%25` refused in paths on every
 * entry point (`%3B`, `%3F`, `%23` stay allowed for Metabase filter search);
 * `providers.kubernetescrd.safeNaming=true`.
 * Why: docs/decisions/2026-12-01-traefik-3-8-is-the-bundled-proxy-and-the-edge-options-it.md
 *
 * A census over every compose service and k8s container in carbon/ and
 * services/ whose image is Traefik. The compose flags' effect on a request
 * is checked in tests/integration/docker/traefik-file-routes.test.ts.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

const REPO = join(__dirname, '../../..');

/** The encoded characters every entry point refuses, as Traefik's option names. */
const REFUSED = ['Slash', 'BackSlash', 'NullCharacter', 'Percent'];

/** Every Traefik in a parsed YAML document: compose services and k8s containers. */
function traefiks(doc: unknown, where: string): Array<{ where: string; flags: string[] }> {
  const found: Array<{ where: string; flags: string[] }> = [];
  const isTraefik = (image: unknown) => typeof image === 'string' && /traefik/i.test(image);
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    if (obj.services && typeof obj.services === 'object' && !Array.isArray(obj.services)) {
      for (const [name, svc] of Object.entries(
        obj.services as Record<string, Record<string, unknown>>,
      )) {
        if (svc && isTraefik(svc.image))
          found.push({ where: `${where}:${name}`, flags: (svc.command as string[]) ?? [] });
      }
    }
    if (Array.isArray(obj.containers)) {
      for (const c of obj.containers as Array<Record<string, unknown>>) {
        if (isTraefik(c.image))
          found.push({ where: `${where}:${c.name}`, flags: (c.args as string[]) ?? [] });
      }
    }
    for (const v of Object.values(obj)) visit(v);
  };
  visit(doc);
  return found;
}

/** What is wrong with one Traefik's flags; empty when it sets every edge option. */
function edgeProblems(flags: string[]): string[] {
  const lower = flags.map((f) => f.toLowerCase());
  const problems: string[] = [];
  if (!lower.includes('--global.aliasheadersstrategy=delete')) {
    problems.push('no --global.aliasHeadersStrategy=delete');
  }
  for (const f of lower.filter((f) =>
    /^--entrypoints\.[^.]+\.http\.(alias|underscore)headersstrategy/.test(f),
  )) {
    problems.push(`an entry point sets its own header strategy: ${f}`);
  }
  const entryPoints = lower.flatMap((f) => f.match(/^--entrypoints\.([^.]+)\.address=/)?.[1] ?? []);
  for (const ep of entryPoints) {
    const set = lower
      .filter((f) => f.startsWith(`--entrypoints.${ep}.http.encodedcharacters.`))
      .sort();
    const want = REFUSED.map(
      (c) => `--entrypoints.${ep}.http.encodedcharacters.allowencoded${c.toLowerCase()}=false`,
    ).sort();
    if (JSON.stringify(set) !== JSON.stringify(want)) {
      problems.push(`entry point ${ep} encoded characters: ${JSON.stringify(set)}`);
    }
  }
  if (
    lower.some(
      (f) => f === '--providers.kubernetescrd' || f.startsWith('--providers.kubernetescrd='),
    ) &&
    !lower.includes('--providers.kubernetescrd.safenaming=true')
  ) {
    problems.push('no --providers.kubernetescrd.safeNaming=true');
  }
  return problems;
}

const files = execFileSync(
  'git',
  ['ls-files', '--', 'carbon/*.yml', 'carbon/*.yaml', 'services/*.yml', 'services/*.yaml'],
  { cwd: REPO, encoding: 'utf-8' },
)
  .split('\n')
  .filter((p) => p && !p.includes('/node_modules/'));
// {{PLACEHOLDER}} tokens are not YAML; keep their names so {{TRAEFIK_IMAGE}} still reads as Traefik.
const all = files.flatMap((p) =>
  parseAllDocuments(
    readFileSync(join(REPO, p), 'utf-8').replace(/\{\{([A-Z_]+)\}\}/g, '$1'),
  ).flatMap((d) => traefiks(d.toJS(), p)),
);

describe('every Traefik sets the edge options it warns about', () => {
  it('finds every Traefik the template runs', () => {
    expect(all.map((t) => t.where).sort()).toEqual([
      'carbon/docker-compose.prod.yml:traefik',
      'carbon/docker-compose.yml:traefik',
      'carbon/k8s/base/traefik/deployment.yaml:traefik',
    ]);
  });

  it.each(all.map((t) => [t.where, t.flags] as const))('%s', (_where, flags) => {
    expect(edgeProblems(flags)).toEqual([]);
  });

  it('bites: each missing or loosened option is reported', () => {
    expect(
      edgeProblems([
        '--providers.kubernetescrd',
        '--entrypoints.web.address=:80',
        '--entrypoints.web.http.aliasHeadersStrategy=keep',
        '--entrypoints.web.http.encodedCharacters.allowEncodedSlash=false',
        '--entrypoints.web.http.encodedCharacters.allowEncodedQuestionMark=false',
      ]),
    ).toEqual([
      'no --global.aliasHeadersStrategy=delete',
      'an entry point sets its own header strategy: --entrypoints.web.http.aliasheadersstrategy=keep',
      'entry point web encoded characters: ["--entrypoints.web.http.encodedcharacters.allowencodedquestionmark=false","--entrypoints.web.http.encodedcharacters.allowencodedslash=false"]',
      'no --providers.kubernetescrd.safeNaming=true',
    ]);
  });
});
