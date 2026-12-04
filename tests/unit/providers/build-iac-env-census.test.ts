/**
 * Census: BaseProvider.buildIacEnv is the one way to build an IaC or
 * provider-CLI env bag (single-token providers give `{ [CLI_TOKEN_ENV]:
 * token }`, Scaleway its SCW_* triple). A hand-written
 * `env[Provider.CLI_TOKEN_ENV] = token` sets one var, which breaks a
 * multi-credential provider mid-`up` with an opaque auth error.
 *
 * Bans the `[<expr>.CLI_TOKEN_ENV]` computed-key construction outside
 * base.js; reading `Provider.CLI_TOKEN_ENV` for text stays legal.
 */
import { readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

const SRC_ROOT = join(REPO_ROOT, 'src');
const EXEMPT_FILE = join(SRC_ROOT, 'lib', 'providers', 'base.js');

// The env-construction idiom: a computed member access used as an object
// key or assignment target — `env[Provider.CLI_TOKEN_ENV] =` or
// `{ [Provider.CLI_TOKEN_ENV]: token }`. Plain reads
// (`Provider.CLI_TOKEN_ENV` in template strings/comparisons) don't match.
const CONSTRUCTION_PATTERN = /\[\s*[\w.]+\.CLI_TOKEN_ENV\s*\]/;

describe('no direct [X.CLI_TOKEN_ENV] env construction outside base.js', () => {
  it('every src/ file routes provider subprocess env through Provider.buildIacEnv', () => {
    const files = sourceFiles(SRC_ROOT, { exts: ['.js'] }).filter((f) => f !== EXEMPT_FILE);
    expect(files.length).toBeGreaterThan(50); // sanity: the walk found the tree

    const offenders: Array<{ file: string; match: string }> = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf-8');
      const match = content.match(CONSTRUCTION_PATTERN);
      if (match) {
        offenders.push({ file: file.split(sep).join('/'), match: match[0] });
      }
    }

    expect(
      offenders,
      'Direct `[X.CLI_TOKEN_ENV]` env construction found — merge ' +
        '`Provider.buildIacEnv(token)` instead (see BaseProvider.buildIacEnv).',
    ).toEqual([]);
  });

  it('base.js itself still carries the sanctioned construction (census not vacuous)', () => {
    const base = readFileSync(EXEMPT_FILE, 'utf-8');
    expect(CONSTRUCTION_PATTERN.test(base)).toBe(true);
  });

  // Positive controls: the pattern catches both construction shapes and
  // ignores plain reads.
  it('pattern control: matches computed-key and index-assignment shapes, not reads', () => {
    expect(CONSTRUCTION_PATTERN.test('env[Provider.CLI_TOKEN_ENV] = token;')).toBe(true);
    expect(CONSTRUCTION_PATTERN.test('{ [this.CLI_TOKEN_ENV]: token }')).toBe(true);
    expect(CONSTRUCTION_PATTERN.test('{ [ProviderClass.CLI_TOKEN_ENV]: t }')).toBe(true);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: sample source string fed to the regex as INPUT — the point is that it must not match
    expect(CONSTRUCTION_PATTERN.test('`${Provider.CLI_TOKEN_ENV}=<set>`')).toBe(false);
    expect(CONSTRUCTION_PATTERN.test('Provider.CLI_TOKEN_ENV === name')).toBe(false);
  });
});
