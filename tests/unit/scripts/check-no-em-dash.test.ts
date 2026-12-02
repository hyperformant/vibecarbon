/**
 * scripts/check-no-em-dash.js: the pre-commit check that keeps em dashes out
 * of this repo's user copy. Only added or changed lines count.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findAddedEmDashes } from '../../../scripts/check-no-em-dash.js';
import { gitScrubbedEnv } from '../../_shared/git-env.js';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const EM = '—';
const EN = '–';
const SCRIPT = join(REPO_ROOT, 'scripts', 'check-no-em-dash.js');

describe('findAddedEmDashes', () => {
  it('names the added lines that hold an em dash, by their line in the new file; an en dash range passes', () => {
    const diff = [
      'diff --git a/src/a.js b/src/a.js',
      'index 1..2 100644',
      '--- a/src/a.js',
      '+++ b/src/a.js',
      '@@ -3,0 +4,2 @@',
      `+const ok = 'fine';`,
      `+const bad = 'one ${EM} two';`,
      '@@ -10 +12,2 @@',
      `-const old = 'was ${EM} here';`,
      `+const range = '1${EN}3';`,
      `+const late = 'x ${EM} y';`,
      'diff --git a/docs/b.md b/docs/b.md',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/docs/b.md',
      '@@ -0,0 +1 @@',
      `+++ a line that starts with two pluses ${EM}`,
    ].join('\n');
    expect(findAddedEmDashes(diff)).toEqual(['src/a.js:5', 'src/a.js:13', 'docs/b.md:1']);
  });

  it('a removed line, or a deleted file, is never a finding', () => {
    const diff = [
      'diff --git a/src/a.js b/src/a.js',
      '--- a/src/a.js',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      `-const gone = 'a ${EM} b';`,
    ].join('\n');
    expect(findAddedEmDashes(diff)).toEqual([]);
  });
});

describe('the hook in a real repository', () => {
  function repo() {
    const dir = createTempDir('vc-no-em-dash-');
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: dir,
        encoding: 'utf-8',
        env: gitScrubbedEnv({ isolateConfig: true }),
      });
    git('init', '-q');
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'tests'));
    writeFileSync(
      join(dir, 'src', 'old.js'),
      `// an old line ${EM} left alone\nexport const a = 1;\n`,
    );
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const check = () =>
      spawnSync(process.execPath, [SCRIPT], {
        cwd: dir,
        encoding: 'utf-8',
        env: gitScrubbedEnv({ isolateConfig: true }),
      });
    return { dir, git, check };
  }

  it('stops a commit that adds an em dash to user copy, naming the file and line', () => {
    const { dir, git, check } = repo();
    writeFileSync(join(dir, 'src', 'new.js'), `export const m = 'deploy failed ${EM} retry';\n`);
    git('add', '-A');
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('  src/new.js:1');
    expect(result.stderr).not.toMatch(/[–—]/);
  });

  it('lets through an em dash outside user copy, and one already in the tree', () => {
    const { dir, git, check } = repo();
    writeFileSync(join(dir, 'tests', 't.ts'), `const pinned = 'a ${EM} b';\n`);
    writeFileSync(
      join(dir, 'src', 'old.js'),
      `${readFileSync(join(dir, 'src', 'old.js'), 'utf-8')}export const b = 2;\n`,
    );
    git('add', '-A');
    expect(check().status).toBe(0);
  });
});
