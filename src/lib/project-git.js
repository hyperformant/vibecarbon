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
 * A push origin already has is skipped (originHasHead), so a rerun that changed
 * nothing does not sit through the test suite again (docs/history.md,
 * 2026-11-30).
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
  try {
    const file = join(dir, 'output');
    const fd = openSync(file, 'w', 0o600);
    let result;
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
    return {
      ok: !result.error && result.status === 0,
      output: `${readFileSync(file, 'utf-8')}${failedToStart}`,
    };
  } finally {
    removeTempDir(dir);
  }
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
 * @returns {string}
 */
function gitStepFailure({ cwd, step, rerun }) {
  const hookName = step === 'commit' ? 'pre-commit' : 'pre-push';
  const hook = hookText(cwd, hookName);
  const what = step === 'commit' ? 'git commit' : 'git push to origin main';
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
 * Commit what is staged, through the pre-commit hook.
 *
 * @param {string} cwd
 * @param {string} message
 * @param {{ rerun: string }} o
 * @throws {GitStepError} when the commit stopped
 */
export function commitThroughHooks(cwd, message, { rerun }) {
  const { ok, output } = runGit(cwd, ['commit', '-m', message]);
  if (!ok) throw new GitStepError(gitStepFailure({ cwd, step: 'commit', rerun }), output);
}

/**
 * Push, through the pre-push hook.
 *
 * @param {string} cwd
 * @param {string[]} args - what follows `git push`, e.g. ['origin', 'HEAD:main']
 * @param {{ rerun: string }} o
 * @throws {GitStepError} when the push stopped
 */
export function pushThroughHooks(cwd, args, { rerun }) {
  const { ok, output } = runGit(cwd, ['push', ...args]);
  if (!ok) throw new GitStepError(gitStepFailure({ cwd, step: 'push', rerun }), output);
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

/**
 * Whether origin's `branch` is HEAD already, read from origin itself (a
 * remote-tracking ref can be stale: the repo recreated, the branch reset).
 * Anything that stops the look (no origin, no network, a login it would
 * have to ask for, the time limit) answers false, and the push goes ahead.
 *
 * @param {string} cwd
 * @param {string} branch
 * @returns {boolean}
 */
export function originHasHead(cwd, branch) {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd,
    env: gitSafeEnv(),
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (head.status !== 0) return false;
  const remote = spawnSync('git', ['ls-remote', 'origin', `refs/heads/${branch}`], {
    cwd,
    env: gitSafeEnv({ ...process.env, ...noPromptVars(cwd) }),
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: LS_REMOTE_TIMEOUT_MS,
  });
  if (remote.status !== 0) return false;
  return remote.stdout.split(/\s+/)[0] === head.stdout.trim();
}
