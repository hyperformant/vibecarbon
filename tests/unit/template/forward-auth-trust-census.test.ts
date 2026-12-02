/**
 * Every ForwardAuth middleware says what it does with X-Forwarded headers, and
 * how much of the auth server's answer Traefik reads.
 *
 * Why. Since v3.7 Traefik treats `trustForwardHeader` as three states. Left
 * unset it keeps a legacy path that removes some X-Forwarded headers from the
 * auth request and passes others through as the client sent them, and it logs
 * a warning at every start (pkg/middlewares/auth/forward.go). ForwardAuth is
 * the gate on the admin tools, so its headers are never left to that path.
 * `maxResponseBodySize` left unset reads the auth server's whole body into
 * memory, however large, and logs a warning on every router that uses it.
 * verify-role answers with a few bytes (OK, Unauthorized, Forbidden or an
 * empty redirect), so 4 KiB is room to spare and still a bound; past it
 * Traefik answers 401.
 *
 * How. A census over the template's and the add-ons' dynamic config and k8s
 * manifests: each `forwardAuth:` block must set both options itself, and no
 * compose file declares a ForwardAuth through labels, where this census would
 * not see it.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = join(__dirname, '../../..');

/** What each ForwardAuth block must set, and the values it may take. */
const REQUIRED: Record<string, RegExp> = {
  trustForwardHeader: /^(true|false)$/,
  maxResponseBodySize: /^4096$/,
};

/** The forwardAuth blocks of a YAML file that do not set `option` to an allowed value. */
function forwardAuthWithout(option: string, path: string, text: string): string[] {
  const lines = text.split('\n');
  const found: string[] = [];
  lines.forEach((line, i) => {
    const open = line.match(/^(\s*)forwardAuth:\s*$/);
    if (!open) return;
    const block: string[] = [];
    for (const next of lines.slice(i + 1)) {
      if (next.trim() === '' || next.trim().startsWith('#')) continue;
      if ((next.match(/^\s*/)?.[0].length ?? 0) <= open[1].length) break;
      block.push(next);
    }
    const set = block.some((l) => {
      const m = l.match(new RegExp(`^\\s*${option}:\\s*(\\S+)\\s*$`));
      return m !== null && REQUIRED[option].test(m[1]);
    });
    if (!set) found.push(`${path}:${i + 1}`);
  });
  return found;
}

const paths = execFileSync(
  'git',
  [
    'ls-files',
    '--',
    'carbon/k8s/*.yaml',
    'carbon/volumes/traefik/*.yml',
    'carbon/docker-compose*.yml',
    'services/*.yaml',
    'services/*.yml',
  ],
  { cwd: REPO, encoding: 'utf-8' },
)
  .split('\n')
  .filter(Boolean);
const read = (p: string) => readFileSync(join(REPO, p), 'utf-8');

describe('every ForwardAuth middleware sets its options', () => {
  it('finds the template’s and the add-ons’ ForwardAuth blocks', () => {
    const withBlocks = paths.filter((p) => /forwardAuth:/.test(read(p)));
    expect(withBlocks).toEqual(
      expect.arrayContaining([
        'carbon/k8s/base/traefik/middleware.yaml',
        'carbon/volumes/traefik/middlewares.yml',
        'carbon/volumes/traefik/middlewares.dev.yml',
        'services/observability/k8s/middleware.yaml',
      ]),
    );
  });

  it.each(Object.keys(REQUIRED))('none is left without %s', (option) => {
    expect(paths.flatMap((p) => forwardAuthWithout(option, p, read(p)))).toEqual([]);
  });

  it('none is declared through compose labels, out of this census’s sight', () => {
    expect(paths.filter((p) => /middlewares\.[^.\s]+\.forwardauth\./i.test(read(p)))).toEqual([]);
  });

  it('bites: a block without the option is reported, a sibling block is not read into it', () => {
    const text = [
      'a:',
      '  forwardAuth:',
      '    address: http://app',
      'b:',
      '  forwardAuth:',
      '    address: http://app',
      '    trustForwardHeader: false',
      '    maxResponseBodySize: 4096',
      'c:',
      '  forwardAuth:',
      '    trustForwardHeader: false',
      '    maxResponseBodySize: -1',
    ].join('\n');
    expect(forwardAuthWithout('trustForwardHeader', 'probe.yml', text)).toEqual(['probe.yml:2']);
    expect(forwardAuthWithout('maxResponseBodySize', 'probe.yml', text)).toEqual([
      'probe.yml:2',
      'probe.yml:10',
    ]);
  });
});
