/**
 * A compose deploy in push mode commits the build workflow and pushes it
 * (commitAndPushWorkflow, src/lib/ci-setup.js), through the project's own
 * hooks. The commit used to ignore a failure ("already-committed or empty is
 * fine"), so a pre-commit hook that stopped it went unseen: the push then
 * sent nothing, and the deploy waited for a CI build that never started. Now
 * the commit and the push go through src/lib/project-git.js like
 * `configure cicd`'s (tests/unit/deploy/gitops-push-through-hooks.test.ts):
 * the hooks' output is shown only when a step stops, above one line naming
 * the step and the rerun.
 *
 * Real git and a local bare origin; the package manager the hooks call is a
 * stub on PATH.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error — JS module without types
import { commitAndPushWorkflow, installCiFiles } from '../../../src/lib/ci-setup.js';
import { gitSafeEnv } from '../../../src/lib/command.js';
import { preCommitHook, prePushHook } from '../../../src/lib/project-hooks.js';
import { createTempDir } from '../../_shared/temp-dir.js';

vi.mock('@clack/prompts', async (orig) =>
  (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['info', 'success', 'warn', 'error', 'message'],
  }),
);

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: gitSafeEnv(), encoding: 'utf-8', stdio: 'pipe' }).trim();

let bin: string;
let savedPath: string | undefined;
let shown: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  bin = createTempDir('vc-ci-push-bin-');
  savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  shown = vi.spyOn(p.log, 'message');
});
afterEach(() => {
  process.env.PATH = savedPath;
  shown.mockRestore();
});

/** The hooks' package manager: prints, and exits `lint` for lint and 0 for the tests. */
function stubNpm(lint: number) {
  writeFileSync(
    join(bin, 'npm'),
    `#!/bin/sh\necho "HOOK-NOISE from npm $*"\n[ "$2" = lint ] && exit ${lint}\nexit 0\n`,
  );
  chmodSync(join(bin, 'npm'), 0o755);
}

/** A project on main, tracking a bare origin, with create's hooks and node_modules in place. */
function project() {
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
  mkdirSync(join(dir, 'node_modules'));
  installCiFiles(dir);
  return { dir, origin };
}

describe('commitAndPushWorkflow goes through the project hooks', () => {
  it('commits and pushes the workflow, with what the hooks print kept off the terminal', () => {
    stubNpm(0);
    const { dir, origin } = project();
    const written: string[] = [];
    const keep = (chunk: unknown) => {
      written.push(String(chunk));
      return true;
    };
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(keep);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(keep);
    try {
      commitAndPushWorkflow(dir, true, 'vibecarbon deploy prod');
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    expect(git(dir, 'log', '-1', '--format=%s')).toBe('chore: add vibecarbon build workflow');
    expect(git(origin, 'rev-parse', 'main')).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(written.join('')).not.toContain('HOOK-NOISE');
    expect(shown).not.toHaveBeenCalled();
  });

  it('a pre-commit hook that stops the commit stops the deploy, and nothing is pushed', () => {
    stubNpm(1);
    const { dir, origin } = project();
    const before = git(origin, 'rev-parse', 'main');
    expect(() => commitAndPushWorkflow(dir, true, 'vibecarbon deploy prod')).toThrow(
      'git commit stopped, and what git and your pre-commit hook (lint and the secret scan) ' +
        'printed is above. fix what it names, then rerun vibecarbon deploy prod',
    );
    expect(String(shown.mock.calls[0]?.[0])).toContain('HOOK-NOISE from npm run lint');
    expect(git(origin, 'rev-parse', 'main')).toBe(before);
  });

  it('a workflow already committed is pushed with no new commit', () => {
    stubNpm(0);
    const { dir, origin } = project();
    commitAndPushWorkflow(dir, true, 'vibecarbon deploy prod');
    const head = git(dir, 'rev-parse', 'HEAD');
    commitAndPushWorkflow(dir, true, 'vibecarbon deploy prod');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(origin, 'rev-parse', 'main')).toBe(head);
  });
});
