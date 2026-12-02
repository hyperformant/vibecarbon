/**
 * scripts/check-env-e2e-leak.js against real git: a temp repository with a
 * made-up tests/.env.e2e, run as the pre-commit hook runs it.
 *
 *   - a credential in a tracked file, or in a file staged for the first time,
 *     stops the commit, naming the key and the file and never the value;
 *   - an untracked file, a value shorter than 12 characters, or a public
 *     value under a key that names no credential, does not;
 *   - no tests/.env.e2e: silent, exit 0 (CI);
 *   - a linked worktree, which has no tests/.env.e2e of its own, checks the
 *     main checkout's, and the union when it has one;
 *   - `git commit -- <path>` (the form this repo commits with) checks the
 *     temporary index git builds for it, so an unstaged edit committed that
 *     way is caught too.
 *
 * The real tests/.env.e2e is never read: every value here is made up and
 * lives in the temp directory.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitScrubbedEnv } from '../../_shared/git-env.js';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const SCRIPT = join(REPO_ROOT, 'scripts', 'check-env-e2e-leak.js');
const TOKEN = 'vctest-made-up-token-6f2e9a';
const SHORT = 'eleven-char';
const PUBLIC_ORG = 'vctest-public-org-name';
const WT_TOKEN = 'vctest-worktree-only-token-3c1d';

const ENV = {
  ...gitScrubbedEnv({ isolateConfig: true }),
  GIT_AUTHOR_NAME: 'Leak Test',
  GIT_AUTHOR_EMAIL: 'leak@example.test',
  GIT_COMMITTER_NAME: 'Leak Test',
  GIT_COMMITTER_EMAIL: 'leak@example.test',
  GIT_TERMINAL_PROMPT: '0',
};

describe('the tests/.env.e2e leak check, on a real repository', () => {
  let repo: string;

  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const must = (...args: string[]) => {
    const r = git(...args);
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.out}`);
  };
  const write = (path: string, text: string) => {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const check = () => {
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: repo, env: ENV, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };

  beforeEach(() => {
    repo = realpathSync(createTempDir('vctest-env-leak-'));
    must('init', '-q', '-b', 'main');
    write('.gitignore', 'tests/.env.e2e\n');
    write('README.md', 'a project\n');
    must('add', '.');
    must('commit', '-q', '-m', 'base');
    write(
      'tests/.env.e2e',
      `HETZNER_API_TOKEN=${TOKEN}\nHETZNER_API_SECRET=${SHORT}\nDOCKER_HUB_USERNAME=${PUBLIC_ORG}\n`,
    );
  });

  const worktrees: string[] = [];
  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    for (const wt of worktrees.splice(0)) rmSync(wt, { recursive: true, force: true });
  });

  /** A linked worktree of `repo`, with no tests/.env.e2e of its own. */
  const addWorktree = () => {
    const wt = realpathSync(createTempDir('vctest-env-leak-wt-'));
    worktrees.push(wt);
    must('worktree', 'add', '-q', '-b', 'side', wt);
    return wt;
  };
  const checkIn = (cwd: string) => {
    const r = spawnSync(process.execPath, [SCRIPT], { cwd, env: ENV, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const gitIn = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, env: ENV, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  };

  it('a clean index passes silently', () => {
    expect(check()).toEqual({ status: 0, out: '' });
  });

  it('a tracked file holding a value stops the commit, naming the key and the file only', () => {
    write('docs/notes.md', `token: ${TOKEN}\n`);
    must('add', 'docs/notes.md');
    must('commit', '-q', '-m', 'notes');
    const r = check();
    expect(r.status).toBe(1);
    expect(r.out).toContain('  HETZNER_API_TOKEN is in docs/notes.md');
    expect(r.out).not.toContain(TOKEN);
  });

  it('a file staged for the first time is checked', () => {
    write('src/fixture.ts', `export const t = '${TOKEN}';\n`);
    must('add', 'src/fixture.ts');
    const r = check();
    expect(r.status).toBe(1);
    expect(r.out).toContain('  HETZNER_API_TOKEN is in src/fixture.ts');
    expect(r.out).not.toContain(TOKEN);
  });

  it('an untracked file is not (it is not in the commit)', () => {
    write('scratch.txt', `${TOKEN}\n`);
    expect(check().status).toBe(0);
  });

  it('a value shorter than 12 characters is never looked for', () => {
    write('config.txt', `secret: ${SHORT}\n`);
    must('add', 'config.txt');
    expect(check()).toEqual({ status: 0, out: '' });
  });

  it('a public value under a key that names no credential is never looked for', () => {
    write('docs/images.md', `docker.io/${PUBLIC_ORG}/app\n`);
    must('add', 'docs/images.md');
    expect(check()).toEqual({ status: 0, out: '' });
  });

  it('a linked worktree checks the main checkout’s env file', () => {
    const wt = addWorktree();
    writeFileSync(join(wt, 'fixture.ts'), `export const t = '${TOKEN}';\n`);
    gitIn(wt, 'add', 'fixture.ts');
    const r = checkIn(wt);
    expect(r.status).toBe(1);
    expect(r.out).toContain('  HETZNER_API_TOKEN is in fixture.ts');
    expect(r.out).not.toContain(TOKEN);
  });

  it('a linked worktree with its own env file checks the union, each key and file once', () => {
    const wt = addWorktree();
    mkdirSync(join(wt, 'tests'), { recursive: true });
    writeFileSync(
      join(wt, 'tests', '.env.e2e'),
      `HETZNER_API_TOKEN=${TOKEN}\nVULTR_ACCESS_KEY=${WT_TOKEN}\n`,
    );
    writeFileSync(join(wt, 'both.ts'), `'${TOKEN}', '${WT_TOKEN}'\n`);
    gitIn(wt, 'add', 'both.ts');
    const r = checkIn(wt);
    expect(r.status).toBe(1);
    const lines = r.out.split('\n').filter((l) => l.startsWith('  '));
    expect(lines).toEqual([
      '  HETZNER_API_TOKEN is in both.ts',
      '  VULTR_ACCESS_KEY is in both.ts',
    ]);
    expect(r.out).not.toContain(TOKEN);
    expect(r.out).not.toContain(WT_TOKEN);
  });

  it('no tests/.env.e2e: silent, whatever the index holds', () => {
    write('src/fixture.ts', `export const t = '${TOKEN}';\n`);
    must('add', 'src/fixture.ts');
    rmSync(join(repo, 'tests', '.env.e2e'));
    expect(check()).toEqual({ status: 0, out: '' });
  });

  it('as the pre-commit hook: `git commit -- <path>` of an unstaged edit is refused', () => {
    const hooks = join(repo, '.vctest-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh\nexec "${process.execPath}" "${SCRIPT}"\n`);
    chmodSync(join(hooks, 'pre-commit'), 0o755);
    must('config', 'core.hooksPath', hooks);
    // Tracked, then edited in the worktree and never staged: only the
    // temporary index git builds for `commit -- README.md` holds the value.
    write('README.md', `a project\n${TOKEN}\n`);
    const refused = git('commit', '-q', '-m', 'readme', '--', 'README.md');
    expect(refused.status).toBe(1);
    expect(refused.out).toContain('  HETZNER_API_TOKEN is in README.md');
    expect(refused.out).not.toContain(TOKEN);
    expect(git('log', '--oneline').out.trim().split('\n')).toHaveLength(1);
    // The fix goes through.
    write('README.md', 'a project, edited\n');
    expect(git('commit', '-q', '-m', 'readme', '--', 'README.md').status).toBe(0);
  });
});
