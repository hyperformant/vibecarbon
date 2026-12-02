/**
 * Every Traefik the template runs sets the edge options Traefik warns about.
 *
 * Why. Traefik 3.8 logs a warning at every start for each of these left
 * unset, and each one guards a request before any backend sees it:
 *
 * - `global.aliasHeadersStrategy=delete`. Go keeps `X-User-Id`, `X_User_Id`
 *   and `X.User.Id` apart, while CGI, PHP and NGINX style backends read all
 *   three as one variable. ForwardAuth overwrites only the canonical
 *   `X-User-Id`, so a client's `X_User_Id` could stand in for it. Delete drops
 *   every header whose name is not letters, digits and dashes; no backend we
 *   ship reads such a header. The global option covers every entry point,
 *   the internal `traefik` one included, so no entry point sets its own.
 * - Encoded characters in the path. `%2F`, `%5C`, `%00` and `%25` are refused
 *   with a 400 on every entry point: none appears in a real path we serve
 *   (object keys are kind/userId/uuid.ext, auth tokens are url-safe), and the
 *   Metabase add-on's own server already refuses all four. `%3B`, `%3F` and
 *   `%23` stay allowed: Metabase puts the text typed into a dashboard or
 *   question filter search in the path (/api/dashboard/:id/params/:param/
 *   search/:query), its server takes those three, and refusing them would
 *   break a filter search for a value such as "C#". The check never reads
 *   the query string, so OAuth codes and callback URLs pass as sent.
 * - `providers.kubernetescrd.safeNaming=true`. Collision-safe names for what
 *   the CRD provider generates. Nothing we ship refers to a generated name
 *   (no cross-provider `@kubernetescrd` reference, no dashboard or alert on
 *   router names), so the new names change nothing but the names.
 *
 * How. A census over every compose service and k8s container in carbon/ and
 * services/ whose image is Traefik: its flags must carry these values.
 * tests/integration/docker/traefik-socket-proxy.test.ts runs the compose
 * flags on the bundled Traefik and checks what they do to a request.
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
