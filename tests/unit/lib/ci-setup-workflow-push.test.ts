/**
 * A compose deploy in push mode needs CI's image for HEAD. ensureCIImageReady
 * (src/lib/ci-setup.js) looks for that image first, and only when CI has none
 * does it commit the CI files HEAD lacks and push, through the project's own
 * hooks, deciding from git (ciFilesPlan), never from what this run wrote.
 *
 * Two ways it went wrong (docs/decisions/2026-11-30-a-project-made-the-default-way-commits-and-pushes-through.md, #632):
 * - It gated on "this run wrote a file". A hook that stopped the commit left
 *   both files on disk, so the rerun the error asked for wrote nothing,
 *   committed nothing, pushed nothing, and waited on a build that never
 *   started. A red pre-push suite left the commit local the same way.
 * - Its first fix went too far: it pushed whenever origin's main was not
 *   HEAD, so a checkout behind origin (whose image CI had built) ran the
 *   pre-push suite and had its push refused, and it committed a CI file the
 *   builder had only edited, with the rest of their index.
 *
 * Real git and a local bare origin. The origin's post-receive hook stands in
 * for CI: every commit pushed to main gets an image. `gh` and the package
 * manager the hooks call are stubs on PATH, and `gh api` answers from that
 * list of images as GitHub does from a package's versions: the newest first,
 * 30 to a page unless `per_page` says otherwise, and only the first page
 * unless gh is told `--paginate`.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error JS module without types
import { ensureCIImageReady } from '../../../src/lib/ci-setup.js';
import { gitSafeEnv } from '../../../src/lib/command.js';
import { preCommitHook, prePushHook } from '../../../src/lib/project-hooks.js';
import { readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

vi.mock('@clack/prompts', async (orig) =>
  (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['info', 'success', 'warn', 'error', 'message'],
  }),
);

const WORKFLOW = '.github/workflows/vibecarbon-build.yml';
const NVMRC = '.nvmrc';
const RERUN = 'vibecarbon deploy prod';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: gitSafeEnv(), encoding: 'utf-8', stdio: 'pipe' }).trim();

let bin: string;
let images: string;
let savedPath: string | undefined;
let shown: ReturnType<typeof vi.spyOn>;
let warned: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  bin = createTempDir('vc-ci-push-bin-');
  images = join(bin, 'images');
  writeFileSync(images, '');
  savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  shown = vi.spyOn(p.log, 'message');
  warned = vi.spyOn(p.log, 'warn');
  // gh: authenticated, the repo is acme/shop, and a tag exists when a commit
  // it abbreviates is in the pages of the image list gh was asked to read.
  // A dispatched build publishes the images in `on-dispatch`, when a test
  // wrote that file.
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
case "$1" in
  auth) exit 0 ;;
  repo) echo '{"owner":{"login":"acme"},"name":"shop"}' ;;
  api)
    tag=$(printf '%s' "$4" | sed 's/.*== "\\(.*\\)").*/\\1/')
    per=$(printf '%s' "$2" | sed -n 's/.*per_page=\\([0-9][0-9]*\\).*/\\1/p')
    case " $* " in
      *" --paginate "*) cat "${images}" ;;
      *) tail -n "\${per:-30}" "${images}" ;;
    esac | grep -q "^$tag" && echo "$tag"
    exit 0 ;;
  workflow)
    echo "dispatch $*" >> "${join(bin, 'calls')}"
    [ -f "${join(bin, 'on-dispatch')}" ] && cat "${join(bin, 'on-dispatch')}" >> "${images}"
    exit 0 ;;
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
const calls = () => {
  try {
    return readFileSync(join(bin, 'calls'), 'utf-8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

/**
 * A project on main, tracking a bare origin whose pushes to main CI "builds",
 * with create's hooks; node_modules unless told otherwise.
 */
function project({ modules = true } = {}) {
  const origin = createTempDir('vc-ci-push-origin-');
  const dir = createTempDir('vc-ci-push-project-');
  git(origin, 'init', '--bare', '-q', '-b', 'main');
  writeFileSync(
    join(origin, 'hooks', 'post-receive'),
    `#!/bin/sh
while read old new ref; do
  [ "$ref" = refs/heads/main ] && echo "$new" >> "${images}"
done
exit 0
`,
  );
  chmodSync(join(origin, 'hooks', 'post-receive'), 0o755);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'ci-push@test.invalid');
  git(dir, 'config', 'user.name', 'ci-push-test');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'initial');
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  // A project whose first deploy is ahead of it: CI has nothing for HEAD.
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'the app');
  const hooks = join(dir, '.git', 'hooks');
  writeFileSync(join(hooks, 'pre-commit'), preCommitHook('npm'));
  writeFileSync(join(hooks, 'pre-push'), prePushHook('npm'));
  chmodSync(join(hooks, 'pre-commit'), 0o755);
  chmodSync(join(hooks, 'pre-push'), 0o755);
  if (modules) mkdirSync(join(dir, 'node_modules'));
  return { dir, origin };
}

/** A second checkout of origin that pushes a commit to main, as a teammate would. */
function teammatePushes(origin: string) {
  const other = createTempDir('vc-ci-push-teammate-');
  execFileSync('git', ['clone', '-q', origin, other], { env: gitSafeEnv(), stdio: 'pipe' });
  git(other, 'config', 'user.email', 'teammate@test.invalid');
  git(other, 'config', 'user.name', 'teammate');
  git(other, 'commit', '-q', '--allow-empty', '-m', "a teammate's change");
  git(other, 'push', '-q', 'origin', 'main');
  return git(other, 'rev-parse', 'HEAD');
}

const deploy = (dir: string) => ensureCIImageReady({ yes: true, cwd: dir, rerun: RERUN });
const originMain = (origin: string) => git(origin, 'rev-parse', 'main');
const filesIn = (dir: string, rev: string) =>
  git(dir, 'show', '--name-only', '--format=', rev).split('\n').filter(Boolean).sort();

describe('ensureCIImageReady commits and pushes only what HEAD needs for an image', () => {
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
    // CI built the pushed commit, so nothing was dispatched.
    expect(calls()).toEqual(['run lint', 'run test:prepush']);
    expect(written.join('')).not.toContain('HOOK-NOISE');
    expect(shown).not.toHaveBeenCalled();
  });

  it('a pre-commit hook stops the first run; the rerun it asks for commits and pushes', async () => {
    stubNpm({ lint: 1 });
    const { dir, origin } = project();
    const before = originMain(origin);
    await expect(deploy(dir)).rejects.toThrow(
      'git commit stopped, and what git and your pre-commit hook (lint and the secret scan) ' +
        `printed is above. fix what it names, then rerun ${RERUN}`,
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
        `is above. fix what it names, then rerun ${RERUN}`,
    );
    const local = git(dir, 'rev-parse', 'HEAD');
    expect(git(dir, 'log', '-1', '--format=%s')).toBe('chore: add vibecarbon build workflow');
    expect(originMain(origin)).toBe(before);

    stubNpm();
    await expect(deploy(dir)).resolves.toBeDefined();
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(local);
    expect(originMain(origin)).toBe(local);
  });

  it('with an image for HEAD, a deploy touches nothing: no hook, no commit, no push', async () => {
    stubNpm();
    const { dir, origin } = project();
    await deploy(dir);
    const head = git(dir, 'rev-parse', 'HEAD');
    const before = calls().length;
    await expect(deploy(dir)).resolves.toMatchObject({
      imageTag: git(dir, 'rev-parse', '--short', 'HEAD'),
    });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(originMain(origin)).toBe(head);
    expect(calls()).toHaveLength(before);
  });

  it('a checkout behind origin whose image CI built deploys as it is: no hook, no push', async () => {
    stubNpm();
    const { dir, origin } = project();
    await deploy(dir);
    const head = git(dir, 'rev-parse', 'HEAD');
    const theirs = teammatePushes(origin);
    git(dir, 'fetch', '-q', 'origin');
    const before = calls().length;
    await expect(deploy(dir)).resolves.toMatchObject({
      imageTag: git(dir, 'rev-parse', '--short', 'HEAD'),
    });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(originMain(origin)).toBe(theirs);
    expect(calls()).toHaveLength(before);
  });

  it('origin at HEAD with no image: nothing to commit or push, so it dispatches the build and waits for it', async () => {
    stubNpm();
    const { dir, origin } = project();
    await deploy(dir);
    const head = git(dir, 'rev-parse', 'HEAD');
    // CI has nothing for HEAD though origin's main is HEAD: its build failed,
    // or the package was deleted. The dispatched build publishes it.
    writeFileSync(images, '');
    writeFileSync(join(bin, 'on-dispatch'), `${head}\n`);
    const before = calls().length;

    await expect(deploy(dir)).resolves.toMatchObject({
      imageTag: git(dir, 'rev-parse', '--short', 'HEAD'),
    });
    // No hook ran, so nothing was committed or pushed: the one call is the dispatch, on main.
    expect(calls().slice(before)).toEqual([
      'dispatch workflow run vibecarbon-build.yml --ref main',
    ]);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(originMain(origin)).toBe(head);
  });

  it('finds an image CI built long ago, past the first page of versions, and dispatches no build', async () => {
    stubNpm();
    const { dir, origin } = project();
    await deploy(dir);
    const head = git(dir, 'rev-parse', 'HEAD');
    // 100 versions newer than HEAD's: past the first page at any size GitHub
    // allows. Read as missing, the deploy dispatched a build nobody needed
    // (which this then publishes, so the wait ends and the test can say so).
    appendFileSync(images, Array.from({ length: 100 }, (_, i) => `newer-version-${i}\n`).join(''));
    writeFileSync(join(bin, 'on-dispatch'), `${head}\n`);
    const before = calls().length;

    await expect(deploy(dir)).resolves.toMatchObject({
      imageTag: git(dir, 'rev-parse', '--short', 'HEAD'),
    });
    expect(calls().slice(before)).toEqual([]);
    expect(originMain(origin)).toBe(head);
  });

  it("an edited CI file is the builder's: the deploy pushes their commit and leaves the edit alone", async () => {
    stubNpm();
    const { dir, origin } = project();
    await deploy(dir);
    appendFileSync(join(dir, WORKFLOW), '# a change in progress\n');
    writeFileSync(join(dir, 'app.txt'), 'new\n');
    git(dir, 'add', 'app.txt');
    git(dir, 'commit', '-q', '--no-verify', '-m', 'the next app change');
    const head = git(dir, 'rev-parse', 'HEAD');

    await expect(deploy(dir)).resolves.toBeDefined();
    // No commit of the edit: HEAD is the builder's commit, now on origin.
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(originMain(origin)).toBe(head);
    expect(git(dir, 'status', '--porcelain', '--', WORKFLOW)).toBe(`M ${WORKFLOW}`);
  });

  it('commits only the CI files: whatever else is staged stays staged and out of the commit', async () => {
    stubNpm();
    const { dir, origin } = project();
    writeFileSync(join(dir, 'notes.txt'), 'not for this commit\n');
    git(dir, 'add', 'notes.txt');

    await expect(deploy(dir)).resolves.toBeDefined();
    expect(filesIn(dir, 'HEAD')).toEqual([NVMRC, WORKFLOW].sort());
    expect(git(dir, 'diff', '--cached', '--name-only')).toBe('notes.txt');
    expect(originMain(origin)).toBe(git(dir, 'rev-parse', 'HEAD'));
  });

  it('a checkout diverged from origin stops with what to do, and runs no hook and pushes nothing', async () => {
    stubNpm();
    const { dir, origin } = project();
    await deploy(dir);
    const theirs = teammatePushes(origin);
    git(dir, 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'my change');
    const tag = git(dir, 'rev-parse', '--short', 'HEAD');
    const before = calls().length;

    // Before a fetch, origin's tip is a commit this checkout lacks.
    await expect(deploy(dir)).rejects.toThrow(
      `CI has no image for ${tag}, and origin main has commits this checkout does not. ` +
        `pull origin main, then rerun ${RERUN}`,
    );
    git(dir, 'fetch', '-q', 'origin');
    await expect(deploy(dir)).rejects.toThrow(
      `CI has no image for ${tag}, and this checkout and origin main have diverged, so git would ` +
        `refuse the push. pull origin main (merge or rebase), then rerun ${RERUN}`,
    );
    expect(originMain(origin)).toBe(theirs);
    expect(calls()).toHaveLength(before);
  });

  it('on a branch CI does not build, it says to deploy from main and pushes nothing', async () => {
    stubNpm();
    const { dir, origin } = project();
    await deploy(dir);
    git(dir, 'checkout', '-q', '-b', 'feat');
    git(dir, 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'a feature');
    const tag = git(dir, 'rev-parse', '--short', 'HEAD');
    const before = calls().length;

    await expect(deploy(dir)).rejects.toThrow(
      `CI builds images only from pushes to main, so pushing feat would not build one for ${tag}. ` +
        `check out main, merge feat, then rerun ${RERUN}`,
    );
    expect(git(origin, 'branch', '--list', 'feat')).toBe('');
    expect(calls()).toHaveLength(before);
  });

  it('CI builds main, as the shipped build workflow and the dispatch both say', () => {
    // The plan stops on any other branch (CI_BUILD_BRANCH in ci-setup.js);
    // a workflow that built more would make that line false.
    const shipped = readRepoFile('carbon', '.github', 'workflows', 'vibecarbon-build.yml');
    expect(shipped).toMatch(/^on:\n {2}push:\n {4}branches: \[main\]\n/m);
    const src = readRepoFile('src', 'lib', 'ci-setup.js');
    expect(src).toMatch(/^const CI_BUILD_BRANCH = 'main';$/m);
    expect(src).toContain("['workflow', 'run', 'vibecarbon-build.yml', '--ref', CI_BUILD_BRANCH]");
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
    expect(calls()).toEqual([]);
    expect(originMain(origin)).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(warned).toHaveBeenCalledWith(
      'your git hooks skipped lint and the tests, because this project has no node_modules yet. ' +
        'turn them on with npm install',
    );
  });

  it('a push with no commit says only the tests were skipped: no commit ran the lint hook', async () => {
    stubNpm();
    const { dir, origin } = project({ modules: false });
    await deploy(dir);
    git(dir, 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'the next app change');
    warned.mockClear();

    await expect(deploy(dir)).resolves.toBeDefined();
    expect(originMain(origin)).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(warned).toHaveBeenCalledWith(
      'your git hooks skipped the tests, because this project has no node_modules yet. ' +
        'turn them on with npm install',
    );
  });
});
