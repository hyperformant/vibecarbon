/**
 * Census: DNS-provider dispatch goes through the registry (DNS_PROVIDERS,
 * getDnsProvider, hasAutomatedDns, resolveDnsToken), never a hand-rolled
 * branch. Twin of no-hardcoded-provider-dispatch.test.ts.
 *
 * Two-armed `=== 'cloudflare'` / `=== 'hetzner'` branches once assumed the
 * other provider in their else-arm, so a third backend would drive the wrong
 * cloud's API. Rules over src/:
 *  - no dnsProvider value compared to a backend id outside the registry file
 *    ('manual' is allowed: it is the non-backend sentinel);
 *  - no backend module imported outside the registry, the backends and each
 *    backend's guided-setup module.
 */
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DNS_PROVIDERS } from '../../../src/lib/dns-provider.js';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

const SRC_DIR = join(REPO_ROOT, 'src');

const BACKEND_IDS = Object.keys(DNS_PROVIDERS);

// Strip // line comments and /* */ blocks so prose ABOUT the old pattern
// (RCA notes, decision records) can't trip the code sweep. Good enough for
// this census: string literals containing `//` (URLs) lose their tails,
// which only ever REMOVES potential matches inside strings we don't police.
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

// Files allowed to name backend ids / import backend modules directly.
const DISPATCH_ALLOWLIST = new Set([
  'lib/dns-provider.js', // the registry itself
]);
const IMPORT_ALLOWLIST = new Set([
  'lib/dns-provider.js', // registry rows
  'lib/cloudflare-guided-setup.js', // verifyToken from its own backend
  // External-domain onboarding primitives from its own backend — the same
  // "a guided-setup module may reach into the backend it onboards" exception
  // as cloudflare above, and the reason the rule is scoped to OTHER backends:
  // neither module can reach a second cloud this way.
  'lib/scaleway-guided-setup.js',
  ...BACKEND_IDS.map((id) => `lib/${id}-dns.js`), // backends import nothing DNS, but keep self-refs legal
]);

describe('no hand-rolled DNS-provider dispatch in src/', () => {
  const files = sourceFiles(SRC_DIR, { exts: ['.js'] });

  it('no literal dnsProvider comparison against a backend id outside the registry', () => {
    const pattern = new RegExp(
      `(?:dnsProvider|dns\\??\\.provider|dns_provider)\\s*[!=]==?\\s*'(${BACKEND_IDS.join('|')})'`,
    );
    const offenders: string[] = [];
    for (const file of files) {
      const rel = relative(SRC_DIR, file);
      if (DISPATCH_ALLOWLIST.has(rel)) continue;
      const src = stripComments(readFileSync(file, 'utf-8'));
      const match = src.match(pattern);
      if (match) offenders.push(`${rel}: ${match[0]}`);
    }
    expect(
      offenders,
      'Route these through hasAutomatedDns / DNS_PROVIDERS[...] / getDnsProvider instead of a ' +
        'literal branch — the else-arm of a hand-branch silently assumes some OTHER backend.',
    ).toEqual([]);
  });

  it('no direct backend-module import outside the registry and guided-setup', () => {
    const pattern =
      /from\s+'[^']*\/(?:[a-z]+-dns)\.js'|import\(\s*'[^']*\/(?:[a-z]+-dns)\.js'\s*\)/;
    const offenders: string[] = [];
    for (const file of files) {
      const rel = relative(SRC_DIR, file);
      if (IMPORT_ALLOWLIST.has(rel)) continue;
      const src = stripComments(readFileSync(file, 'utf-8'));
      const match = src.match(pattern);
      if (match) offenders.push(`${rel}: ${match[0]}`);
    }
    expect(
      offenders,
      'Dispatch via getDnsProvider(id) — a direct backend import pins the caller to one cloud ' +
        'and hides it from the other four.',
    ).toEqual([]);
  });
});
