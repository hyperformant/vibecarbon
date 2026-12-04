/**
 * The git hooks `vibecarbon create` writes (src/lib/project-hooks.js), run as
 * git runs them, in a temp repo shaped like a new project: no node_modules,
 * the template's secret scanner in scripts/, and the project's package
 * manager stubbed on PATH so a test sees which script a hook ran.
 *
 * `create` installs nothing, and vibecarbon's own commits go through these
 * hooks (`configure cicd` commits the k8s/ tree), so a hook that needs
 * node_modules stopped the CLI on a project made the default way
 * (docs/decisions/2026-11-30-a-project-made-the-default-way-commits-and-pushes-through.md). Each hook steps aside until node_modules
 * exists, and the secret scan, which needs nothing installed, always runs.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { preCommitHook, prePushHook } from '../../../src/lib/project-hooks.js';
import { gitScrubbedEnv } from '../../_shared/git-env.js';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

type PM = 'npm' | 'pnpm' | 'bun';

/** A project repo with both hooks for `pm`, and a stub `pm` that records its argv and exits `pmExit`. */
function project(pm: PM, { modules = false, pmExit = 0 } = {}) {
  const dir = createTempDir('vc-project-hooks-');
  const bin = createTempDir('vc-project-hooks-bin-');
  const hookEnv = {
    ...gitScrubbedEnv({ isolateConfig: true }),
    PATH: `${bin}:${process.env.PATH}`,
  };
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@test.invalid', ...args], {
      cwd: dir,
      env: hookEnv,
      encoding: 'utf-8',
    });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), preCommitHook(pm));
  writeFileSync(join(dir, '.git', 'hooks', 'pre-push'), prePushHook(pm));
  chmodSync(join(dir, '.git', 'hooks', 'pre-commit'), 0o755);
  chmodSync(join(dir, '.git', 'hooks', 'pre-push'), 0o755);
  mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true });
  copyFileSync(
    join(REPO_ROOT, 'carbon/scripts/secret-scan.mjs'),
    join(dir, 'scripts/secret-scan.mjs'),
  );
  copyFileSync(
    join(REPO_ROOT, 'carbon/scripts/lib/secret-scan-rules.js'),
    join(dir, 'scripts/lib/secret-scan-rules.js'),
  );
  if (modules) mkdirSync(join(dir, 'node_modules'));
  const calls = join(bin, 'calls');
  writeFileSync(join(bin, pm), `#!/bin/sh\necho "$@" >> "${calls}"\nexit ${pmExit}\n`);
  chmodSync(join(bin, pm), 0o755);
  const ran = () => {
    try {
      return readFileSync(calls, 'utf-8').trim().split('\n');
    } catch {
      return [];
    }
  };
  const commit = (file: string, text: string) => {
    writeFileSync(join(dir, file), text);
    git('add', file);
    return git('commit', '-q', '-m', `add ${file}`);
  };
  /** The pre-push hook as git runs it: from the work tree's root, with the remote's name and url. */
  const prePush = () =>
    spawnSync(join(dir, '.git', 'hooks', 'pre-push'), ['origin', 'git@example.invalid:o/r.git'], {
      cwd: dir,
      env: hookEnv,
      encoding: 'utf-8',
      input: '',
    });
  return { dir, commit, prePush, ran };
}

describe('the pre-commit hook a new project gets', () => {
  it('lets a commit through before node_modules exists, and says how to arm lint', () => {
    const p = project('npm');
    const r = p.commit('notes.md', '# notes\n');
    expect(r.status).toBe(0);
    // One line in the CLI's voice, the command ending it.
    expect(r.stdout + r.stderr).toContain(
      'pre-commit: lint skipped, this project has no node_modules yet. turn it on with npm install\n',
    );
    expect(p.ran()).toEqual([]);
  });

  it('still runs the secret scan before node_modules exists', () => {
    const p = project('npm');
    // An obviously fake token, assembled here; never issued by a provider.
    const r = p.commit('leak.txt', `DIGITALOCEAN_TOKEN=dop_v1_${'ab'.repeat(32)}\n`);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('[digitalocean-token]');
  });

  it.each([
    ['npm', 'run lint'],
    ['pnpm', 'lint'],
    ['bun', 'run lint'],
  ] as const)(
    'runs lint with %s once node_modules exists, and a lint failure stops the commit',
    (pm, args) => {
      const passing = project(pm, { modules: true });
      expect(passing.commit('a.ts', 'export const a = 1;\n').status).toBe(0);
      expect(passing.ran()).toEqual([args]);

      const failing = project(pm, { modules: true, pmExit: 1 });
      expect(failing.commit('a.ts', 'export const a = 1;\n').status).not.toBe(0);
      expect(failing.ran()).toEqual([args]);
    },
  );
});

describe('the pre-push hook a new project gets', () => {
  it('steps aside before node_modules exists, and says how to arm the tests', () => {
    const p = project('npm');
    const r = p.prePush();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      'pre-push: tests skipped, this project has no node_modules yet. turn them on with npm install\n',
    );
    expect(p.ran()).toEqual([]);
  });

  it.each([
    ['npm', 'run test:prepush'],
    ['pnpm', 'test:prepush'],
    ['bun', 'run test:prepush'],
  ] as const)(
    'runs test:prepush with %s once node_modules exists, and a failure stops the push',
    (pm, args) => {
      const passing = project(pm, { modules: true });
      expect(passing.prePush().status).toBe(0);
      expect(passing.ran()).toEqual([args]);

      const failing = project(pm, { modules: true, pmExit: 1 });
      expect(failing.prePush().status).not.toBe(0);
      expect(failing.ran()).toEqual([args]);
    },
  );
});
