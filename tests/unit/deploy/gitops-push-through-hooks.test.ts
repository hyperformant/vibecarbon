/**
 * `configure cicd <env>` commits the k8s/ tree and pushes it through the
 * project's own hooks (src/lib/project-git.js). On a project made the default
 * way that stopped the command cold (docs/history.md, 2026-11-30): the
 * pre-commit hook ran lint with no node_modules (`biome: not found`, a raw
 * `Error: Command failed: git commit ...`), every rerun sat through the whole
 * pre-push test suite even with nothing to push, and the hooks' output landed
 * between the spinner lines.
 *
 * Runs deployK8sGitOps for real against a local bare origin, with the hooks
 * `vibecarbon create` writes and the package manager they call stubbed on
 * PATH, so a test sees which script ran and decides whether it passes.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitSafeEnv } from '../../../src/lib/command.js';
import { preCommitHook, prePushHook } from '../../../src/lib/project-hooks.js';
import { createdK8sProject, withGitOrigin } from '../../_shared/gitops-project.js';
import { createTempDir } from '../../_shared/temp-dir.js';

vi.mock('@clack/prompts', async (orig) =>
  (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['info', 'success', 'warn', 'error', 'message'],
  }),
);
vi.mock('../../../src/lib/github-environments.js', async (orig) =>
  Object.fromEntries(
    Object.keys((await orig()) as Record<string, unknown>).map((name) => [name, vi.fn()]),
  ),
);
vi.mock('../../../src/lib/deploy/k8s/flux-handover.js', async () =>
  (await import('../../_shared/gitops-handover-fakes.js')).fluxHandoverFake(),
);
vi.mock('../../../src/lib/deploy/k8s/gitops-cluster.js', async (orig) =>
  (await import('../../_shared/gitops-handover-fakes.js')).gitopsClusterFake(orig),
);
vi.mock('../../../src/lib/deploy/ghcr-pull.js', async (orig) =>
  (await import('../../_shared/gitops-handover-fakes.js')).ghcrPullFake(orig),
);
vi.mock('../../../src/lib/deploy/k8s/ghcr-pull-secret.js', async (orig) =>
  (await import('../../_shared/gitops-handover-fakes.js')).ghcrPullSecretFake(orig),
);
vi.mock('../../../src/lib/deploy/k8s/deploy-branch-guard.js', async (orig) =>
  (await import('../../_shared/gitops-handover-fakes.js')).deployBranchGuardFake(orig),
);
vi.mock('../../../src/lib/deploy/k8s/retired-gitops-copies.js', async (orig) =>
  (await import('../../_shared/gitops-handover-fakes.js')).retiredCopiesFake(orig),
);

const { handOverCluster } = await import('../../../src/lib/deploy/k8s/flux-handover.js');
const { deployK8sGitOps } = await import('../../../src/lib/deploy/k8s/gitops-deploy.js');

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: gitSafeEnv(), encoding: 'utf-8' }).trim();

/** The package manager the hooks call, as a stub: it records its argv, prints, and exits as told. */
let bin: string;
const stubNpm = ({ lint = 0, tests = 0 } = {}) => {
  const calls = join(bin, 'calls');
  writeFileSync(
    join(bin, 'npm'),
    `#!/bin/sh
echo "$@" >> "${calls}"
echo "HOOK-NOISE from npm $*"
echo "HOOK-NOISE on stderr" >&2
case "$2" in
  lint) exit ${lint} ;;
  test:prepush) exit ${tests} ;;
esac
`,
  );
  chmodSync(join(bin, 'npm'), 0o755);
};
const npmCalls = () => {
  try {
    return readFileSync(join(bin, 'calls'), 'utf-8').trim().split('\n');
  } catch {
    return [];
  }
};

let savedPath: string | undefined;
let shown: ReturnType<typeof vi.spyOn>;
let success: ReturnType<typeof vi.spyOn>;
let warned: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  shown = vi.spyOn(p.log, 'message');
  success = vi.spyOn(p.log, 'success');
  warned = vi.spyOn(p.log, 'warn');
  vi.mocked(handOverCluster).mockResolvedValue(undefined);
  bin = createTempDir('vc-gitops-hooks-bin-');
  savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
});
afterEach(() => {
  process.env.PATH = savedPath;
  shown.mockRestore();
  success.mockRestore();
  warned.mockRestore();
});

/** A GitOps project with the hooks create writes, node_modules in place unless told otherwise. */
function hookedProject({ modules = true, preCommit = preCommitHook('npm') } = {}) {
  const made = withGitOrigin(createdK8sProject());
  writeFileSync(
    join(made.project, '.vibecarbon.json'),
    `${JSON.stringify({ projectName: 'proj' })}\n`,
  );
  const hooks = join(made.project, '.git', 'hooks');
  writeFileSync(join(hooks, 'pre-commit'), preCommit);
  writeFileSync(join(hooks, 'pre-push'), prePushHook('npm'));
  chmodSync(join(hooks, 'pre-commit'), 0o755);
  chmodSync(join(hooks, 'pre-push'), 0o755);
  if (modules) mkdirSync(join(made.project, 'node_modules'));
  return made;
}

/** Run the deploy with everything written to the terminal collected, not shown. */
async function deploy(project: string, environment = 'prod') {
  const written: string[] = [];
  const keep = (chunk: unknown) => {
    written.push(String(chunk));
    return true;
  };
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(keep);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(keep);
  try {
    const result = await deployK8sGitOps({
      projectDir: project,
      environment,
      projectName: 'proj',
      sides: [{ envName: environment, kubeconfigPath: join(project, 'kubeconfig') }],
      githubOwner: 'acme',
    }).then(
      (value) => ({ value, error: null as Error | null }),
      (error: Error) => ({ value: null, error }),
    );
    return { ...result, written: written.join('') };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

const originMain = (origin: string) => {
  try {
    return git(origin, 'rev-parse', '--verify', '-q', 'refs/heads/main');
  } catch {
    return null;
  }
};

describe('configure cicd commits and pushes through the project hooks', () => {
  it('keeps what the hooks print off the terminal when they pass', async () => {
    stubNpm();
    const { project, origin } = hookedProject();
    const run = await deploy(project);
    expect(run.error).toBeNull();
    expect(run.value).toMatchObject({ committed: true, pushed: true });
    // Both hooks ran, and git still went through them.
    expect(npmCalls()).toEqual(['run lint', 'run test:prepush']);
    expect(originMain(origin)).toBe(git(project, 'rev-parse', 'HEAD'));
    expect(run.written).not.toContain('HOOK-NOISE');
    expect(shown).not.toHaveBeenCalled();
    // The hooks ran their gates, so there is nothing to warn of.
    expect(warned).not.toHaveBeenCalled();
  });

  it('a rerun with nothing new skips the push, so the test suite does not run again', async () => {
    stubNpm();
    const { project, origin } = hookedProject();
    expect((await deploy(project)).error).toBeNull();
    const head = git(project, 'rev-parse', 'HEAD');
    success.mockClear();

    const rerun = await deploy(project);
    expect(rerun.error).toBeNull();
    expect(rerun.value).toMatchObject({ committed: false, pushed: false });
    // Only the first run's two hook calls: no commit, no push, no tests.
    expect(npmCalls()).toEqual(['run lint', 'run test:prepush']);
    expect(git(project, 'rev-parse', 'HEAD')).toBe(head);
    expect(originMain(origin)).toBe(head);
    expect(success).toHaveBeenCalledWith(
      'Tree already clean, and origin main has it, nothing to push',
    );
    // The cluster is still handed over each time.
    expect(handOverCluster).toHaveBeenCalledTimes(2);
  });

  it('commits only k8s/: whatever else the builder staged stays staged and out of the deploy commit', async () => {
    stubNpm();
    const { project, origin } = hookedProject();
    writeFileSync(join(project, 'notes.txt'), 'not for the deploy commit\n');
    git(project, 'add', 'notes.txt');

    const run = await deploy(project);
    expect(run.error).toBeNull();
    expect(run.value).toMatchObject({ committed: true, pushed: true });
    const files = git(project, 'show', '--name-only', '--format=', 'HEAD').split('\n');
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((f) => f.startsWith('k8s/'))).toBe(true);
    expect(git(project, 'diff', '--cached', '--name-only')).toBe('notes.txt');
    expect(originMain(origin)).toBe(git(project, 'rev-parse', 'HEAD'));

    // With nothing new under k8s/, the staged file alone makes no commit.
    const rerun = await deploy(project);
    expect(rerun.value).toMatchObject({ committed: false, pushed: false });
  });

  it("the skip reads origin's push URL, so a fetch mirror that has HEAD does not stop the push", async () => {
    stubNpm();
    const { project, origin } = hookedProject();
    expect((await deploy(project)).error).toBeNull();
    // origin now fetches from the repo that has HEAD and pushes to one that
    // does not: the push must still go.
    const pushTo = createTempDir('vc-gitops-hooks-pushurl-');
    git(pushTo, 'init', '--bare', '-q', '-b', 'main');
    git(project, 'config', 'remote.origin.pushurl', pushTo);
    const rerun = await deploy(project);
    expect(rerun.error).toBeNull();
    expect(rerun.value).toMatchObject({ committed: false, pushed: true });
    expect(originMain(pushTo)).toBe(git(project, 'rev-parse', 'HEAD'));
    expect(originMain(origin)).toBe(git(project, 'rev-parse', 'HEAD'));
  });

  it('an old pre-commit hook with no node_modules stops the commit with one line: install, then rerun', async () => {
    // The hook every project made before the node_modules guard has: lint
    // under set -e. Without node_modules, biome is not there.
    const unguarded = '#!/bin/sh\nset -e\nnpm run lint\n';
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho "sh: 1: biome: not found" >&2\nexit 127\n');
    chmodSync(join(bin, 'npm'), 0o755);
    const { project, origin } = hookedProject({ modules: false, preCommit: unguarded });
    const run = await deploy(project);
    expect(run.error?.message).toBe(
      // What each cluster holds first: nothing changed there.
      'nothing on prod changed: prod is not handed to flux yet.\n' +
        'git commit stopped at your pre-commit hook, which runs tools from node_modules, and this ' +
        'project has none yet. run npm install in it, then rerun vibecarbon configure cicd prod',
    );
    // What the hook printed is shown once, above the line, not under the spinner.
    expect(shown).toHaveBeenCalledTimes(1);
    expect(String(shown.mock.calls[0][0])).toContain('biome: not found');
    expect(originMain(origin)).toBeNull();
    expect(handOverCluster).not.toHaveBeenCalled();
  });

  it('the pre-commit hook create writes lets the commit through with no node_modules', async () => {
    stubNpm({ lint: 1, tests: 1 });
    const { project, origin } = hookedProject({ modules: false });
    const run = await deploy(project);
    expect(run.error).toBeNull();
    // Neither hook ran a tool: both step aside until node_modules exists,
    // and the builder is told the push went out untested.
    expect(npmCalls()).toEqual([]);
    expect(originMain(origin)).toBe(git(project, 'rev-parse', 'HEAD'));
    expect(warned).toHaveBeenCalledWith(
      'your git hooks skipped lint and the tests, because this project has no node_modules yet. ' +
        'turn them on with npm install',
    );
  });

  it('a lint failure stops the commit with one line naming the hook and the rerun', async () => {
    stubNpm({ lint: 1 });
    const { project, origin } = hookedProject();
    const run = await deploy(project);
    expect(run.error?.message).toBe(
      // What each cluster holds first: nothing changed there.
      'nothing on prod changed: prod is not handed to flux yet.\n' +
        'git commit stopped, and what git and your pre-commit hook (lint and the secret scan) ' +
        'printed is above. fix what it names, then rerun vibecarbon configure cicd prod',
    );
    const printed = String(shown.mock.calls[0]?.[0]);
    expect(printed).toContain('HOOK-NOISE from npm run lint');
    expect(printed).toContain('HOOK-NOISE on stderr');
    expect(run.written).not.toContain('HOOK-NOISE');
    expect(originMain(origin)).toBeNull();
    expect(handOverCluster).not.toHaveBeenCalled();
  });

  it('a test failure stops the push, and the rerun after the fix pushes the commit it left', async () => {
    stubNpm({ tests: 1 });
    const { project, origin } = hookedProject();
    const run = await deploy(project);
    expect(run.error?.message).toBe(
      // What each cluster holds first: nothing changed there.
      'nothing on prod changed: prod is not handed to flux yet.\n' +
        'git push to origin main stopped, and what git and your pre-push hook (the tests) printed ' +
        'is above. fix what it names, then rerun vibecarbon configure cicd prod',
    );
    expect(String(shown.mock.calls[0]?.[0])).toContain('HOOK-NOISE from npm run test:prepush');
    expect(originMain(origin)).toBeNull();
    expect(handOverCluster).not.toHaveBeenCalled();

    // Fixed: nothing new to commit, but origin lacks the commit, so it goes.
    stubNpm();
    const rerun = await deploy(project);
    expect(rerun.error).toBeNull();
    // Nothing new to commit, and the commit the first run left is pushed.
    expect(rerun.value).toMatchObject({ committed: false, pushed: true });
    expect(originMain(origin)).toBe(git(project, 'rev-parse', 'HEAD'));
    expect(handOverCluster).toHaveBeenCalledTimes(1);
  });
});
