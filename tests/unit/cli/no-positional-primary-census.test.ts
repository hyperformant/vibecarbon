/**
 * Census of the "servers[0] means the primary" class (backup/restore integrity H4).
 *
 * A failover exchanges ha.primary and ha.standby and leaves servers[] order
 * alone, so after one, index 0 is the RETIRED node. Backup, destroy, status,
 * restore and the compose scale each read servers[0] as "the primary" and
 * acted on that node. Fixing each site would leave the next one open, so this
 * walks all of src/ and fails on any positional index-0 read of a servers list
 * that is not on the reason-tagged allowlist. Everything else asks
 * resolvePrimary.
 *
 * The second census holds the pair to its one reader: outside the files that
 * write it, nothing reads ha.primary / ha.standby but resolvePair.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

/**
 * The ways to pick "the primary" out of a servers list by hand:
 *   - `servers[0]`, `servers?.[0]`, `envConfig.servers?.[0]`
 *   - `servers.at(0)`
 *   - `servers.find(...)` whose predicate tests role === 'primary' | 'standby'
 *     or name === 'primary' | 'master' (also `resizableServers` and the like):
 *     no servers[] entry carries an HA role, so such a find reads nothing
 */
const POSITIONAL_PRIMARY_RE = /\bservers\s*\??\.?\s*\[\s*0\s*\]/i;
const AT_ZERO_RE = /\bservers\s*\??\.at\(\s*0\s*\)/i;
const FIND_PRIMARY_RE =
  /servers\s*\??\.find\([^\n]*(role\s*===\s*('primary'|'standby'|PRIMARY\b)|name\s*===\s*'(primary|master)')/i;
const PATTERNS = [POSITIONAL_PRIMARY_RE, AT_ZERO_RE, FIND_PRIMARY_RE];

/** Files allowed to pick a server by hand, each with why that is not "find the primary". */
const ALLOWED: Record<string, string> = {
  'src/lib/cli/resolve-primary.js':
    'the resolver itself: single-node modes (compose, kubernetes) have exactly one master, so index 0 is the only server by definition',
  'src/lib/cloudflare-dns.js':
    'setupHA receives an explicit [primary, standby] list from the deploy effect that just provisioned them; it is a target list, not a lookup',
  'src/lib/dns-backend-helpers.js':
    'setupHaRecords (the setupHA of every backend but Cloudflare) receives an explicit [primary, standby] list from the deploy effect that just provisioned them; it is a target list, not a lookup',
};

const isComment = (line: string) => /^\s*(\/\/|\*|\/\*)/.test(line);

function hits(file: string): number[] {
  return readFileSync(file, 'utf-8')
    .split('\n')
    .flatMap((line, i) =>
      !isComment(line) && PATTERNS.some((re) => re.test(line)) ? [i + 1] : [],
    );
}

describe('no positional servers[0] primary under src/', () => {
  const files = sourceFiles(join(REPO_ROOT, 'src'), { exts: ['.js'] });

  it('walks a real tree', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it('every servers[0] read is on the allowlist', () => {
    const offenders = files.flatMap((f) => {
      const rel = relative(REPO_ROOT, f);
      return ALLOWED[rel] ? [] : hits(f).map((n) => `${rel}:${n}`);
    });
    expect(offenders, 'ask resolvePrimary(envConfig) instead of servers[0]').toEqual([]);
  });

  it('the allowlist does not rot: every entry exists and still reads servers[0]', () => {
    for (const rel of Object.keys(ALLOWED)) {
      expect(existsSync(join(REPO_ROOT, rel)), `${rel} exists`).toBe(true);
      expect(hits(join(REPO_ROOT, rel)).length, `${rel} still needs its entry`).toBeGreaterThan(0);
    }
  });
});

/**
 * A hand read of the pair's records: `envConfig.ha.primary`, `ha?.standby`,
 * a local `ha.primary`, `.ha[role]`. Prose in a string literal
 * (`'state.json ha.standby.masterServerType'`) is not one, so a line's quoted
 * text is dropped first; a `.ha.primary` read is caught anywhere, a template
 * literal's `${envConfig.ha.primary}` included.
 */
const DOTTED_PAIR_RE = /\.ha\??\.(primary|standby)\b|\.ha\??\.?\[\s*\w+\s*\]/;
const BARE_PAIR_RE = /(^|[^\w$.])ha\??\.(primary|standby)\b/;
const QUOTED = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
const readsPair = (line: string) =>
  DOTTED_PAIR_RE.test(line) || BARE_PAIR_RE.test(line.replace(QUOTED, "''"));

/** Files that touch the pair's records by hand, each with why. */
const PAIR_ALLOWED: Record<string, string> = {
  'src/lib/cli/resolve-primary.js': 'resolvePair itself, the one reader',
  'src/lib/deploy/failover-guard.js': 'swapHaRoles, the one role swap: it writes the records',
  'src/lib/deploy/effects/k8s-ha.js':
    "writer: the early DNS save records each cluster's ingress under its role before the final save",
  'src/scale.js': "writer: a k8s-ha type scale records each side's new sizes on its record",
  'src/destroy.js':
    'teardownPair: when the roles are ambiguous it reads the raw records, so destroy stays the way out',
  'src/status.js': 'isHaConfigured: a presence check that must never throw',
};

describe('the HA pair is read through resolvePair', () => {
  const files = sourceFiles(join(REPO_ROOT, 'src'), { exts: ['.js'] });
  const pairHits = (file: string) =>
    readFileSync(file, 'utf-8')
      .split('\n')
      .flatMap((line, i) => (!isComment(line) && readsPair(line) ? [i + 1] : []));

  it('the pattern sees a hand read, and not prose', () => {
    expect(readsPair('const ip = envConfig.ha?.primary?.masterIp;')).toBe(true);
    expect(readsPair('if (ha?.standby) return;')).toBe(true);
    expect(readsPair('const stack = ha.primary.stack;')).toBe(true);
    expect(readsPair('const side = envConfig.ha?.[role];')).toBe(true);
    expect(readsPair(['log(`at $', '{envConfig.ha.standby.masterIp}`);'].join(''))).toBe(true);
    expect(readsPair("source: '.vibecarbon/state.json ha.standby.masterServerType',")).toBe(false);
    expect(readsPair('const pair = resolvePair(envConfig)?.primary;')).toBe(false);
  });

  it('every hand read of ha.primary / ha.standby is on the allowlist', () => {
    const offenders = files.flatMap((f) => {
      const rel = relative(REPO_ROOT, f);
      return PAIR_ALLOWED[rel] ? [] : pairHits(f).map((n) => `${rel}:${n}`);
    });
    expect(offenders, 'read the pair with resolvePair(envConfig)').toEqual([]);
  });

  it('the allowlist does not rot: every entry exists and still touches the records', () => {
    for (const rel of Object.keys(PAIR_ALLOWED)) {
      expect(existsSync(join(REPO_ROOT, rel)), `${rel} exists`).toBe(true);
      expect(pairHits(join(REPO_ROOT, rel)).length, `${rel} still needs its entry`).toBeGreaterThan(
        0,
      );
    }
  });
});
