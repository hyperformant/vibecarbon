/**
 * A compose deploy in push mode needs the build workflow, the .nvmrc it
 * reads, and HEAD on GitHub, or the image it waits for is never built.
 * ensureCIImageReady (src/lib/ci-setup.js) commits and pushes them through
 * the project's own hooks, and decides what to do from git (ciFilesPlan), not
 * from what this run wrote.
 *
 * It used to gate on "this run wrote a file". A hook that stopped the commit
 * left both files on disk, so the rerun the error asked for wrote nothing,
 * committed nothing, pushed nothing, and waited on a build that never started
 * (docs/history.md, 2026-11-30). A red pre-push suite left the commit local
 * the same way. These run ensureCIImageReady twice, as a builder would.
 *
 * Real git and a local bare origin; the package manager the hooks call and
 * `gh` are stubs on PATH (`gh api` answers that the image exists, so a run
 * returns as soon as the push is done).
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error JS module without types
import { ensureCIImageReady } from '../../../src/lib/ci-setup.js';
import { gitSafeEnv } from '../../../src/lib/command.js';
import { preCommitHook, prePushHook } from '../../../src/lib/project-hooks.js';
import { createTempDir } from '../../_shared/temp-dir.js';

vi.mock('@clack/prompts', async (orig) =>
  (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['info', 'success', 'warn', 'error', 'message'],
  }),
);

const WORKFLOW = '.github/workflows/vibecarbon-build.yml';
const NVMRC = '.nvmrc';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: gitSafeEnv(), encoding: 'utf-8', stdio: 'pipe' }).trim();

let bin: string;
let savedPath: string | undefined;
let shown: ReturnType<typeof vi.spyOn>;
let warned: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  bin = createTempDir('vc-ci-push-bin-');
  savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  shown = vi.spyOn(p.log, 'message');
  warned = vi.spyOn(p.log, 'warn');
  // gh: authenticated, the repo is acme/shop, and the image tag exists.
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
case "$1" in
  auth) exit 0 ;;
  repo) echo '{"owner":{"login":"acme"},"name":"shop"}' ;;
  api) echo built ;;
  *) exit 1 ;;
esac
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
});
afterEach(() => {
  process.env.PATH = savedPath;
  shown.mockRestore();
  warned.mockRestore();
});

/** The hooks' package manager: records each call, prints, and exits as told. */
function stubNpm({ lint = 0, tests = 0 } = {}) {
  writeFileSync(
    join(bin, 'npm'),
    `#!/bin/sh
echo "$@" >> "${join(bin, 'calls')}"
echo "HOOK-NOISE from npm $*"
case "$2" in
  lint) exit ${lint} ;;
  test:prepush) exit ${tests} ;;
esac
`,
  );
  chmodSync(join(bin, 'npm'), 0o755);
}
const npmCalls = () => {
  try {
    return readFileSync(join(bin, 'calls'), 'utf-8').trim().split('\n');
  } catch {
    return [];
  }
};

/** A project on main, tracking a bare origin, with create's hooks; node_modules unless told otherwise. */
function project({ modules = true } = {}) {
  const origin = createTempDir('vc-ci-push-origin-');
  const dir = createTempDir('vc-ci-push-project-');
  git(origin, 'init', '--bare', '-q', '-b', 'main');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'ci-push@test.invalid');
  git(dir, 'config', 'user.name', 'ci-push-test');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'initial');
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  const hooks = join(dir, '.git', 'hooks');
  writeFileSync(join(hooks, 'pre-commit'), preCommitHook('npm'));
  writeFileSync(join(hooks, 'pre-push'), prePushHook('npm'));
  chmodSync(join(hooks, 'pre-commit'), 0o755);
  chmodSync(join(hooks, 'pre-push'), 0o755);
  if (modules) mkdirSync(join(dir, 'node_modules'));
  return { dir, origin };
}

const deploy = (dir: string) =>
  ensureCIImageReady({ yes: true, cwd: dir, rerun: 'vibecarbon deploy prod' });
const originMain = (origin: string) => git(origin, 'rev-parse', 'main');
const filesIn = (dir: string, rev: string) =>
  git(dir, 'show', '--name-only', '--format=', rev).split('\n').sort();

describe('ensureCIImageReady commits and pushes from git state, through the hooks', () => {
  it('the first deploy commits both files and pushes, with what the hooks print kept off the terminal', async () => {
    stubNpm();
    const { dir, origin } = project();
    const written: string[] = [];
    const keep = (chunk: unknown) => {
      written.push(String(chunk));
      return true;
    };
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(keep);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(keep);
    try {
      await expect(deploy(dir)).resolves.toMatchObject({ githubOwner: 'acme', repoName: 'shop' });
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    expect(git(dir, 'log', '-1', '--format=%s')).toBe('chore: add vibecarbon build workflow');
    expect(filesIn(dir, 'HEAD')).toEqual([NVMRC, WORKFLOW].sort());
    expect(originMain(origin)).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(npmCalls()).toEqual(['run lint', 'run test:prepush']);
    expect(written.join('')).not.toContain('HOOK-NOISE');
    expect(shown).not.toHaveBeenCalled();
  });

  it('a pre-commit hook stops the first run; the rerun it asks for commits and pushes', async () => {
    stubNpm({ lint: 1 });
    const { dir, origin } = project();
    const before = originMain(origin);
    await expect(deploy(dir)).rejects.toThrow(
      'git commit stopped, and what git and your pre-commit hook (lint and the secret scan) ' +
        'printed is above. fix what it names, then rerun vibecarbon deploy prod',
    );
    expect(String(shown.mock.calls[0]?.[0])).toContain('HOOK-NOISE from npm run lint');
    expect(originMain(origin)).toBe(before);
    // Both files are on disk and staged: the state the old gate read as done.
    expect(git(dir, 'diff', '--cached', '--name-only').split('\n').sort()).toEqual(
      [NVMRC, WORKFLOW].sort(),
    );

    // The builder fixes the lint and reruns.
    stubNpm();
    await expect(deploy(dir)).resolves.toBeDefined();
    expect(git(dir, 'log', '-1', '--format=%s')).toBe('chore: add vibecarbon build workflow');
    expect(filesIn(dir, 'HEAD')).toEqual([NVMRC, WORKFLOW].sort());
    expect(originMain(origin)).toBe(git(dir, 'rev-parse', 'HEAD'));
  });

  it('a red pre-push suite leaves the commit local; the rerun pushes it without a new commit', async () => {
    stubNpm({ tests: 1 });
    const { dir, origin } = project();
    const before = originMain(origin);
    await expect(deploy(dir)).rejects.toThrow(
      'git push to origin main stopped, and what git and your pre-push hook (the tests) printed ' +
        'is above. fix what it names, then rerun vibecarbon deploy prod',
    );
    const local = git(dir, 'rev-parse', 'HEAD');
    expect(git(dir, 'log', '-1', '--format=%s')).toBe('chore: add vibecarbon build workflow');
    expect(originMain(origin)).toBe(before);

    stubNpm();
    await expect(deploy(dir)).resolves.toBeDefined();
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(local);
    expect(originMain(origin)).toBe(local);
  });

  it('with the files committed and origin at HEAD, a deploy commits and pushes nothing', async () => {
    stubNpm();
    const { dir, origin } = project();
    await deploy(dir);
    const head = git(dir, 'rev-parse', 'HEAD');
    const calls = npmCalls().length;
    await deploy(dir);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(originMain(origin)).toBe(head);
    // No hook ran: no commit, and no push for the pre-push suite to gate.
    expect(npmCalls()).toHaveLength(calls);
  });

  it('a Ctrl-C during a hook exits like any other command, with no step-failure line', async () => {
    stubNpm();
    const { dir } = project();
    // What a Ctrl-C does to git mid-hook: git dies by SIGINT. (The terminal
    // sends it to the whole process group; here the hook sends it to git.)
    writeFileSync(
      join(dir, '.git', 'hooks', 'pre-commit'),
      '#!/bin/sh\nkill -INT $PPID\nsleep 2\n',
    );
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    try {
      await expect(deploy(dir)).rejects.toThrow('exit 130');
    } finally {
      exit.mockRestore();
    }
    expect(shown).not.toHaveBeenCalled();
  });

  it('says so when the hooks let the push through untested, for want of node_modules', async () => {
    stubNpm({ lint: 1, tests: 1 });
    const { dir, origin } = project({ modules: false });
    await expect(deploy(dir)).resolves.toBeDefined();
    expect(npmCalls()).toEqual([]);
    expect(originMain(origin)).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(warned).toHaveBeenCalledWith(
      'your git hooks skipped lint and the tests, because this project has no node_modules yet. ' +
        'turn them on with npm install',
    );
  });
});
