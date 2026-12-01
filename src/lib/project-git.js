/**
 * The commits and pushes vibecarbon makes in a project, through the project's
 * own git hooks.
 *
 * `configure cicd <env>` commits the k8s/ tree and pushes it, and a compose
 * deploy in push mode commits and pushes the build workflow. Both go through
 * the hooks `vibecarbon create` wrote (src/lib/project-hooks.js) or ones the
 * builder added: the pre-commit hook lints, and the pre-push hook runs the
 * project's whole test suite. Never `--no-verify`: those hooks
 * are the builder's gate, and they stay the builder's.
 *
 * So each git here runs with what git and the hooks print captured, off the
 * CLI's spinner lines, and shown only when the step fails, followed by one
 * line that says which step stopped and what to do next (gitStepFailure).
 * A push origin already has is skipped (originRelation), so a rerun that
 * changed nothing does not sit through the test suite again (docs/history.md,
 * 2026-11-30). A commit names its paths, so nothing else the builder staged
 * rides along.
 */

import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gitSafeEnv } from './command.js';
import { detectPackageManager } from './project.js';
import { makeTempDir, removeTempDir } from './temp-dir.js';

/** How long a look at origin's branch may take before the push goes ahead anyway. */
const LS_REMOTE_TIMEOUT_MS = 20_000;

/** A git step (a commit or a push) that stopped, with what git and its hook printed. */
export class GitStepError extends Error {
  /**
   * @param {string} message - the one line to show
   * @param {string} output - what git and the hook printed, in order
   */
  constructor(message, output) {
    super(message);
    this.name = 'GitStepError';
    this.output = output;
  }
}

/**
 * Run git in `cwd` with stdout and stderr captured together, in the order
 * they were written (one file for both), so the hook's lines and git's read
 * as they would in a terminal.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @returns {{ ok: boolean, output: string }}
 */
function runGit(cwd, args) {
  const dir = makeTempDir('vc-git-output-');
  let result;
  let output;
  try {
    const file = join(dir, 'output');
    const fd = openSync(file, 'w', 0o600);
    try {
      result = spawnSync('git', args, {
        cwd,
        env: gitSafeEnv(),
        stdio: ['ignore', fd, fd],
      });
    } finally {
      closeSync(fd);
    }
    const failedToStart = result.error ? `${result.error.message}\n` : '';
    output = `${readFileSync(file, 'utf-8')}${failedToStart}`;
  } finally {
    removeTempDir(dir);
  }
  // A Ctrl-C reaches git and its hook too (one process group): that is the
  // builder stopping the command, not a step that failed, so it exits the
  // way runCommand does (command.js), with no "fix what it names" line.
  if (result.signal === 'SIGINT' || result.status === 130) process.exit(130);
  return { ok: !result.error && result.status === 0, output };
}

/**
 * The hook git would run for `name` in this repo (core.hooksPath honored),
 * when it is there and executable; null otherwise.
 *
 * @param {string} cwd
 * @param {'pre-commit'|'pre-push'} name
 * @returns {string|null} the hook's text
 */
function hookText(cwd, name) {
  const result = spawnSync('git', ['rev-parse', '--git-path', `hooks/${name}`], {
    cwd,
    env: gitSafeEnv(),
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.status !== 0) return null;
  const path = resolve(cwd, result.stdout.trim());
  try {
    if (!existsSync(path) || (statSync(path).mode & 0o111) === 0) return null;
    return readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * The one line for a commit or push that stopped. It names the step and the
 * hook that ran in it, and ends with the command to run once it is fixed.
 *
 * A pre-commit hook that lints with no node_modules guard (every project made
 * before 2026-11-30, since `create` installs nothing) fails on a missing
 * tool, so a project without node_modules is told to install its packages.
 *
 * @param {object} o
 * @param {string} o.cwd - the project
 * @param {'commit'|'push'} o.step
 * @param {string} o.rerun - the command that does this again, e.g. `vibecarbon configure cicd prod`
 * @param {string} [o.target] - where a push went, e.g. `origin main`
 * @returns {string}
 */
function gitStepFailure({ cwd, step, rerun, target }) {
  const hookName = step === 'commit' ? 'pre-commit' : 'pre-push';
  const hook = hookText(cwd, hookName);
  const what = step === 'commit' ? 'git commit' : `git push to ${target}`;
  if (hook === null) {
    return `${what} failed, and what git printed is above. fix what it names, then rerun ${rerun}`;
  }
  const guarded = /\[\s+!?\s*-d\s+node_modules\s+\]/.test(hook);
  if (!guarded && !existsSync(join(cwd, 'node_modules'))) {
    const pm = detectPackageManager(cwd);
    return (
      `${what} stopped at your ${hookName} hook, which runs tools from node_modules, and this ` +
      `project has none yet. run ${pm} install in it, then rerun ${rerun}`
    );
  }
  const gate = step === 'commit' ? 'lint and the secret scan' : 'the tests';
  return (
    `${what} stopped, and what git and your ${hookName} hook (${gate}) printed is above. ` +
    `fix what it names, then rerun ${rerun}`
  );
}

/**
 * Commit `paths` as they are in the working tree, through the pre-commit
 * hook. Only those paths: whatever else the builder has staged stays staged
 * and out of this commit (`git commit -- <paths>`). Each path must be
 * tracked or staged.
 *
 * @param {string} cwd
 * @param {string} message
 * @param {{ rerun: string, paths: string[] }} o
 * @throws {GitStepError} when the commit stopped
 */
export function commitThroughHooks(cwd, message, { rerun, paths }) {
  const { ok, output } = runGit(cwd, ['commit', '-m', message, '--', ...paths]);
  if (!ok) throw new GitStepError(gitStepFailure({ cwd, step: 'commit', rerun }), output);
}

/**
 * Push HEAD to origin's `branch`, through the pre-push hook.
 *
 * @param {string} cwd
 * @param {string} branch - the branch on origin, e.g. 'main'
 * @param {{ rerun: string }} o
 * @throws {GitStepError} when the push stopped
 */
export function pushThroughHooks(cwd, branch, { rerun }) {
  const { ok, output } = runGit(cwd, ['push', 'origin', `HEAD:refs/heads/${branch}`]);
  if (!ok) {
    const target = `origin ${branch}`;
    throw new GitStepError(gitStepFailure({ cwd, step: 'push', rerun, target }), output);
  }
}

/**
 * The branch HEAD is on, or null when HEAD is detached.
 *
 * @param {string} cwd
 * @returns {string|null}
 */
export function currentBranch(cwd) {
  const result = spawnSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    cwd,
    env: gitSafeEnv(),
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.status === 0 ? result.stdout.trim() || null : null;
}

/**
 * The line to show after a commit or push that went through, when the hooks
 * that ran let it through without lint or the tests because the project has
 * no node_modules yet; null otherwise. Read from the project (no
 * node_modules, and a hook that steps aside without it), never from what the
 * hooks printed.
 *
 * @param {string} cwd
 * @param {{ committed: boolean }} o - whether a commit ran (and with it the pre-commit hook)
 * @returns {string|null}
 */
export function hooksSkippedNote(cwd, { committed }) {
  if (existsSync(join(cwd, 'node_modules'))) return null;
  const guarded = (name) => hookText(cwd, name)?.includes('node_modules') ?? false;
  const lint = committed && guarded('pre-commit');
  const tests = guarded('pre-push');
  if (!lint && !tests) return null;
  const skipped = lint && tests ? 'lint and the tests' : lint ? 'lint' : 'the tests';
  const pm = detectPackageManager(cwd);
  return (
    `your git hooks skipped ${skipped}, because this project has no node_modules yet. ` +
    `turn ${lint && !tests ? 'it' : 'them'} on with ${pm} install`
  );
}

/**
 * What a look at origin sets so it never asks for anything: no git
 * credential prompt, and ssh in batch mode, with the builder's own ssh
 * command and its options kept and ours added after (as
 * .claude/hooks/ff-main.sh does). A look that would have to ask fails, and
 * the push asks as it always did.
 *
 * @param {string} cwd
 * @returns {{ GIT_TERMINAL_PROMPT: string, GIT_SSH_COMMAND: string }}
 */
function noPromptVars(cwd) {
  const configured = spawnSync('git', ['config', '--get', 'core.sshCommand'], {
    cwd,
    env: gitSafeEnv(),
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const ssh = process.env.GIT_SSH_COMMAND || configured.stdout?.trim() || 'ssh';
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: `${ssh} -o BatchMode=yes -o ConnectTimeout=10`,
  };
}

/** Whether git exits 0 for `args` in `cwd`, with nothing printed. */
function gitSucceeds(cwd, args) {
  return spawnSync('git', args, { cwd, env: gitSafeEnv(), stdio: 'ignore' }).status === 0;
}

/**
 * Where origin's `branch` stands against HEAD, read from origin's push URL
 * itself (a remote-tracking ref can be stale: the repo recreated, the branch
 * reset), and where the push would go: a remote can fetch from a mirror
 * (pushurl, pushInsteadOf) that already has HEAD when the repo Flux and CI
 * read does not.
 *
 * - `same`: origin's branch is HEAD.
 * - `ahead`: HEAD is ahead of it, so a push fast-forwards it.
 * - `absent`: origin has no such branch, so a push creates it.
 * - `behind`: it is ahead of HEAD, so a push would be refused.
 * - `diverged`: each has commits the other lacks, so a push would be refused.
 * - `unknown`: it is at a commit this checkout lacks (behind or diverged,
 *   which only a fetch can tell), so a push would be refused.
 * - null: the look failed (no origin, no network, a login it would have to
 *   ask for, the time limit), and the push decides.
 *
 * @param {string} cwd
 * @param {string} branch
 * @returns {'same'|'ahead'|'absent'|'behind'|'diverged'|'unknown'|null}
 */
export function originRelation(cwd, branch) {
  const head = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    cwd,
    env: gitSafeEnv(),
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (head.status !== 0) return null;
  // stale-deploy-ignore: git remote get-url's own flag, not the retired deploy --push
  const pushUrl = spawnSync('git', ['remote', 'get-url', '--push', 'origin'], {
    cwd,
    env: gitSafeEnv(),
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (pushUrl.status !== 0 || !pushUrl.stdout.trim()) return null;
  const ref = `refs/heads/${branch}`;
  const remote = spawnSync('git', ['ls-remote', pushUrl.stdout.trim(), ref], {
    cwd,
    env: gitSafeEnv({ ...process.env, ...noPromptVars(cwd) }),
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: LS_REMOTE_TIMEOUT_MS,
  });
  if (remote.status !== 0) return null;
  const line = remote.stdout.split('\n').find((l) => l.split('\t')[1] === ref);
  if (!line) return 'absent';
  const tip = line.split('\t')[0];
  if (tip === head.stdout.trim()) return 'same';
  if (!gitSucceeds(cwd, ['cat-file', '-e', `${tip}^{commit}`])) return 'unknown';
  if (gitSucceeds(cwd, ['merge-base', '--is-ancestor', tip, 'HEAD'])) return 'ahead';
  if (gitSucceeds(cwd, ['merge-base', '--is-ancestor', 'HEAD', tip])) return 'behind';
  return 'diverged';
}

/**
 * Whether origin's `branch` is HEAD already (originRelation). A look that
 * fails answers false, and the push goes ahead.
 *
 * @param {string} cwd
 * @param {string} branch
 * @returns {boolean}
 */
export function originHasHead(cwd, branch) {
  return originRelation(cwd, branch) === 'same';
}
