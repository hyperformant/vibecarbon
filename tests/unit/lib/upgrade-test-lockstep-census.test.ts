/**
 * Census: a template test `vibecarbon upgrade` ships moves with what it reads.
 *
 * Template tests are the project's own by default (upgrade-policy.js leaves
 * tests/** alone). One that checks files upgrade does ship has to ship with
 * them: tests/structural/security-invariants.test.ts lets in exactly the k8s
 * workloads each installed add-on declares in
 * k8s/base/<add-on>/addon-workloads.json, which upgrade refreshes as the
 * add-on's file, so an old test beside a new declaration (or the reverse)
 * fails the project's pre-push hook and its build. Two rules:
 *
 * 1. a shipped template test that reads an add-on's addon-workloads.json is
 *    safe to upgrade;
 * 2. every file a safe template test imports, directly or through another
 *    import (its helpers under tests/_helpers/), is safe too: a new test
 *    beside an old helper breaks the same way.
 *
 * TEMPLATE_ONLY_TESTS (src/create.js) never reach a project, so they are left
 * out.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TEMPLATE_ONLY_TESTS } from '../../../src/create.js';
import { projectPathFor } from '../../../src/lib/template-paths.js';
import { getFilePolicy } from '../../../src/lib/upgrade-policy.js';
import { gitScrubbedEnv } from '../../_shared/git-env.js';
import { REPO_ROOT } from '../../_shared/source-files.js';

const CARBON = join(REPO_ROOT, 'carbon');

/** The template's test files as git sees them, relative to carbon/. */
const testFiles = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
  cwd: join(CARBON, 'tests'),
  encoding: 'utf-8',
  env: gitScrubbedEnv(),
})
  .split('\n')
  .filter(Boolean)
  .map((rel) => posix.join('tests', rel))
  .filter((rel) => !TEMPLATE_ONLY_TESTS.includes(basename(rel)));

/** Every relative module specifier in `text`: imports, re-exports, dynamic imports, require, vi.mock. */
function relativeImports(text: string): string[] {
  const specifier =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\bvi\.(?:mock|doMock|importActual)\s*\(\s*)(['"])(\.{1,2}\/[^'"]*)\1/g;
  return [...text.matchAll(specifier)].map((m) => m[2]);
}

/** The template file (relative to carbon/) a specifier in `from` resolves to, or null. */
function resolveImport(from: string, spec: string): string | null {
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  const stem = base.replace(/\.(?:js|mjs|cjs)$/, '');
  const candidates = [
    base,
    ...['.ts', '.tsx', '.js', '.mjs'].map((ext) => `${stem}${ext}`),
    ...['index.ts', 'index.js'].map((index) => posix.join(base, index)),
  ];
  return (
    candidates.find((rel) => statSync(join(CARBON, rel), { throwIfNoEntry: false })?.isFile()) ??
    null
  );
}

/**
 * What breaks rule 2 for the safe file `file` (relative to carbon/): each
 * import, followed through every file it reaches, that upgrade would not ship
 * with it. `read` and `policy` are injectable so the check can be tested.
 */
function importsNotShipped(
  file: string,
  read: (rel: string) => string = (rel) => readFileSync(join(CARBON, rel), 'utf-8'),
  policy: (rel: string) => string = (rel) => getFilePolicy(projectPathFor(rel)),
  resolve: (from: string, spec: string) => string | null = resolveImport,
): string[] {
  const problems: string[] = [];
  const seen = new Set([file]);
  const queue = [file];
  while (queue.length > 0) {
    const from = queue.shift() as string;
    for (const spec of relativeImports(read(from))) {
      const target = resolve(from, spec);
      if (target === null) {
        problems.push(`${from} imports ${spec}, which resolves to no template file`);
        continue;
      }
      if (seen.has(target)) continue;
      seen.add(target);
      if (policy(target) !== 'safe') {
        problems.push(`${from} imports ${target}, which upgrade classifies ${policy(target)}`);
      }
      queue.push(target);
    }
  }
  return problems;
}

const policyOf = (rel: string) => getFilePolicy(projectPathFor(rel));
const readsDeclarations = testFiles.filter((rel) =>
  readFileSync(join(CARBON, rel), 'utf-8').includes('addon-workloads.json'),
);
const safeTests = testFiles.filter((rel) => policyOf(rel) === 'safe');

describe('template tests upgrade ships move with what they read', () => {
  it('finds the test that reads the add-on declarations, and its helper (never vacuously green)', () => {
    expect(readsDeclarations).toContain('tests/structural/security-invariants.test.ts');
    expect(safeTests).toEqual(
      expect.arrayContaining([
        'tests/structural/security-invariants.test.ts',
        'tests/_helpers/k8s-workloads.ts',
      ]),
    );
  });

  it("every template test that reads an add-on's addon-workloads.json is safe to upgrade", () => {
    const notSafe = readsDeclarations.filter((rel) => policyOf(rel) !== 'safe');
    expect(
      notSafe,
      'upgrade refreshes the add-on declarations, so the test that reads them has to move ' +
        'with them: add it to SAFE_PATTERNS in src/lib/upgrade-policy.js',
    ).toEqual([]);
  });

  it('every file a safe template test imports is safe too', () => {
    expect(
      safeTests.flatMap((rel) => importsNotShipped(rel)),
      'a test upgrade ships runs against what it imports: add the helper to SAFE_PATTERNS ' +
        'in src/lib/upgrade-policy.js, or stop importing it',
    ).toEqual([]);
  });
});

describe('what the census reads as an import upgrade would not ship', () => {
  const files: Record<string, string> = {
    'tests/structural/a.test.ts': "import { x } from '../_helpers/shipped';\n",
    'tests/_helpers/shipped.ts': "export { y } from './left-behind.js';\n",
    'tests/_helpers/left-behind.ts': 'export const y = 1;\n',
  };
  const read = (rel: string) => files[rel] ?? '';
  const resolve = (from: string, spec: string) => {
    const base = posix.normalize(posix.join(posix.dirname(from), spec)).replace(/\.js$/, '');
    return files[`${base}.ts`] === undefined ? null : `${base}.ts`;
  };

  it('a helper reached through another helper', () => {
    const policy = (rel: string) => (rel.endsWith('left-behind.ts') ? 'never' : 'safe');
    expect(importsNotShipped('tests/structural/a.test.ts', read, policy, resolve)).toEqual([
      'tests/_helpers/shipped.ts imports tests/_helpers/left-behind.ts, which upgrade classifies never',
    ]);
  });

  it('nothing, when every file it reaches is shipped', () => {
    expect(importsNotShipped('tests/structural/a.test.ts', read, () => 'safe', resolve)).toEqual(
      [],
    );
  });

  it('the real helpers a never-shipped test uses, were that test made safe', () => {
    // tests/integration tests import tests/_helpers/app.ts, which stays the project's.
    const withApp = testFiles.find((rel) =>
      relativeImports(readFileSync(join(CARBON, rel), 'utf-8')).some((s) =>
        s.endsWith('_helpers/app'),
      ),
    );
    expect(withApp).toBeDefined();
    expect(importsNotShipped(withApp as string).join('\n')).toContain('tests/_helpers/app.ts');
  });
});
