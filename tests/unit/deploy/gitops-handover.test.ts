/**
 * `configure cicd <env>` hands each cluster to Flux from the operator's
 * machine (handOverCluster) instead of dispatching a GitHub workflow that
 * would reach the cluster from a runner the firewall never lets in. The push
 * comes first: Flux's first sync reads the branch the push's build makes,
 * and nothing is copied to GitHub. Runs deployK8sGitOps for real (a real git
 * repo and a local bare origin) with the GitHub checks, the lock and the
 * handover faked (tests/_shared/gitops-handover-fakes.ts), and its spinner
 * and git's push lines kept off the terminal.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CICD_WORKFLOW_FILES } from '../../../src/lib/ci-setup.js';
import { gitSafeEnv } from '../../../src/lib/command.js';
import { readProjectConfigFile } from '../../../src/lib/config.js';
import { createdK8sProject, withGitOrigin } from '../../_shared/gitops-project.js';
import { recordedEnv } from '../../_shared/recorded-env.js';

vi.mock('@clack/prompts', async (orig) =>
  (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['info', 'success', 'warn', 'error'],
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

const github = await import('../../../src/lib/github-environments.js');
const { handOverCluster } = await import('../../../src/lib/deploy/k8s/flux-handover.js');
const { handoverSteps, recordHandover, resetHandoverSteps } = await import(
  '../../_shared/gitops-handover-fakes.js'
);
const { BUILD_WORKFLOW, deployK8sGitOps, gitopsTargets, refuseUnreadyGitopsProject } = await import(
  '../../../src/lib/deploy/k8s/gitops-deploy.js'
);
const { FLUX_CLUSTER_FILE } = await import(
  '../../../src/lib/deploy/k8s/unrendered-placeholders.js'
);

/** Every call made at GitHub, by function: the push is all that goes there. */
const githubCalls = () =>
  Object.entries(github).flatMap(([name, fn]) =>
    vi.isMockFunction(fn) ? fn.mock.calls.map((call) => [name, call]) : [],
  );

/** Whether the bare origin has a main branch yet. */
const hasMain = (origin: string) => {
  try {
    execFileSync('git', ['rev-parse', '--verify', '-q', 'refs/heads/main'], {
      cwd: origin,
      env: gitSafeEnv(),
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
};

function gitopsProject() {
  const made = withGitOrigin(createdK8sProject());
  writeFileSync(
    join(made.project, '.vibecarbon.json'),
    `${JSON.stringify({ projectName: 'proj' })}\n`,
  );
  return made;
}

/** The pull credential the handover resolved (the fake's public package). */
const GHCR_PULL = { mode: 'public' };

const deploy = async (
  project: string,
  sides: Array<{ envName: string; role?: 'primary' | 'standby' }> = [{ envName: 'prod' }],
) => {
  // git push reports to stderr, which execFileSync passes on to ours.
  const pushLines = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    return await deployK8sGitOps({
      projectDir: project,
      environment: 'prod',
      projectName: 'proj',
      sides: sides.map((side) => ({
        ...side,
        kubeconfigPath: join(project, `kubeconfig-${side.envName}`),
      })),
      githubOwner: 'acme',
    });
  } finally {
    pushLines.mockRestore();
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  resetHandoverSteps();
  vi.mocked(handOverCluster).mockImplementation(recordHandover as never);
});

describe('deployK8sGitOps hands the cluster to Flux itself', () => {
  it('pushes first, then hands the cluster to Flux, and copies nothing to GitHub', async () => {
    const { project, origin } = gitopsProject();
    const originHadMain: boolean[] = [];
    vi.mocked(handOverCluster).mockImplementation(async (args) => {
      originHadMain.push(hasMain(origin));
      await recordHandover(args);
    });
    const result = await deploy(project);
    expect(handOverCluster).toHaveBeenCalledTimes(1);
    // The repo the deploy key goes on: the owner given, the repo the
    // project is named for (no GitHub remote to ask here).
    // The commit the push left on origin's main: the branch Flux follows
    // must be built from it or a later one.
    const originMain = execFileSync('git', ['rev-parse', 'refs/heads/main'], {
      cwd: origin,
      env: gitSafeEnv(),
      encoding: 'utf-8',
    }).trim();
    expect(handOverCluster).toHaveBeenCalledWith({
      projectDir: project,
      envName: 'prod',
      kubeconfigPath: join(project, 'kubeconfig-prod'),
      owner: 'acme',
      repo: 'proj',
      ghcrPull: GHCR_PULL,
      // No role given here; configure cicd passes each side's (gitopsTargets).
      role: 'primary',
      warn: expect.any(Function),
    });
    expect(originHadMain).toEqual([true]);
    // Every check first, then the lock, the push, the branch built from the
    // pushed commit, and only then the cluster. A fresh commit has no build
    // yet, so the branch is read once, after the push, and the pull
    // credential is asked for only once it is there (a run that stops at
    // the branch asks nothing).
    expect(handoverSteps).toEqual([
      'ready prod',
      'lock',
      'retired copies',
      'branch',
      'pull',
      'image',
      'handover prod',
    ]);
    const { assertDeployBranchBuilt } = await import(
      '../../../src/lib/deploy/k8s/ghcr-pull-secret.js'
    );
    expect(vi.mocked(assertDeployBranchBuilt).mock.calls[0][0]).toMatchObject({
      owner: 'acme',
      repo: 'proj',
      environment: 'prod',
      pushed: originMain,
    });
    // No secret, variable or kubeconfig copy, and no workflow to dispatch.
    expect(githubCalls()).toEqual([]);
    expect(result).toEqual({ committed: true, pushed: true, handed: ['prod'] });
  });

  it('a k8s-ha pair: one commit, both sides checked before either is handed over, each with its role', async () => {
    const { project } = gitopsProject();
    const result = await deploy(project, [
      { envName: 'prod-primary', role: 'primary' },
      { envName: 'prod-standby', role: 'standby' },
    ]);
    expect(result).toEqual({
      committed: true,
      pushed: true,
      handed: ['prod-primary', 'prod-standby'],
    });
    expect(handoverSteps).toEqual([
      'ready prod-primary',
      'ready prod-standby',
      'lock',
      'retired copies',
      'branch',
      'pull',
      'image',
      'handover prod-primary',
      'handover prod-standby',
    ]);
    expect(
      vi.mocked(handOverCluster).mock.calls.map(([a]) => [a.envName, a.kubeconfigPath, a.role]),
    ).toEqual([
      ['prod-primary', join(project, 'kubeconfig-prod-primary'), 'primary'],
      ['prod-standby', join(project, 'kubeconfig-prod-standby'), 'standby'],
    ]);
    // One deploy commit for the environment, named for it.
    const subject = execFileSync('git', ['log', '-1', '--format=%s'], {
      cwd: project,
      env: gitSafeEnv(),
      encoding: 'utf-8',
    });
    expect(subject).toMatch(/^deploy\(prod\): k8s\/ for flux @ /);
  });

  it("a handover failure fails the command with each side's state, then Flux's words", async () => {
    const { project } = gitopsProject();
    vi.mocked(handOverCluster).mockRejectedValue(
      Object.assign(new Error('flux did not finish'), { handoverStep: 'sync' }),
    );
    const err = await deploy(project).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe(
      'flux on prod has its new key and follows vibecarbon/deploy, but has not finished ' +
        'applying it.\nflux did not finish',
    );
  });

  it('a pair given standby first is still handed over primary first', async () => {
    const { project } = gitopsProject();
    await deploy(project, [
      { envName: 'prod-primary', role: 'standby' },
      { envName: 'prod-standby', role: 'primary' },
    ]);
    // After a failover the -standby stack is the primary: it goes first.
    expect(handoverSteps.filter((step) => step.startsWith('handover'))).toEqual([
      'handover prod-standby',
      'handover prod-primary',
    ]);
  });

  it('a rerun with nothing to push checks the branch, the credential and the image before any write, then once more after the lock', async () => {
    const { project } = gitopsProject();
    await deploy(project);
    resetHandoverSteps();
    expect(await deploy(project)).toMatchObject({ committed: false, pushed: false });
    expect(handoverSteps).toEqual([
      'ready prod',
      'branch',
      'pull',
      'image',
      'lock',
      'retired copies',
      'branch',
      'image',
      'handover prod',
    ]);
  });

  it('what the handover warns of is printed once its spinner is done, and the run goes on', async () => {
    const { project } = gitopsProject();
    const warn = vi.spyOn(p.log, 'warn');
    vi.mocked(handOverCluster).mockImplementation(async ({ warn: say }) => {
      say?.('an old key was not removed');
      // Nothing is printed while the handover (and its spinner) runs.
      expect(warn).not.toHaveBeenCalledWith('an old key was not removed');
    });
    await expect(deploy(project)).resolves.toMatchObject({ committed: true, pushed: true });
    expect(warn).toHaveBeenCalledWith('an old key was not removed');

    // A handover that fails after a warning still says it, then fails.
    warn.mockClear();
    vi.mocked(handOverCluster).mockImplementation(async ({ warn: say }) => {
      say?.('an old key was not removed');
      throw new Error('flux did not finish');
    });
    await expect(deploy(project)).rejects.toThrow('flux did not finish');
    expect(warn).toHaveBeenCalledWith('an old key was not removed');
  });

  it('a cluster file that still clones over https is refused before anything is written, naming the ssh url and upgrade', async () => {
    vi.mocked(handOverCluster).mockResolvedValue(undefined);
    const { project, origin } = gitopsProject();
    const clusterFile = join(project, FLUX_CLUSTER_FILE);
    const https = readFileSync(clusterFile, 'utf-8').replace(
      'url: ssh://git@github.com/proj/proj',
      'url: https://github.com/proj/proj.git',
    );
    writeFileSync(clusterFile, https);
    const err = await deploy(project).then(
      () => null,
      (e: Error) => e,
    );
    // The url alone is enough, and the new cluster file an `upgrade -y` may
    // have saved beside it has the ssh url too.
    expect(err?.message).toBe(
      `${FLUX_CLUSTER_FILE} still has flux read your repo over https, which needs a token github ` +
        'takes back after every workflow run. changing its url: to ' +
        'ssh://git@github.com/proj/proj is enough. the new cluster file has that url too: take it ' +
        `with vibecarbon upgrade (upgrade -y may have left it beside yours as ${FLUX_CLUSTER_FILE}.upgrade-new). ` +
        'then rerun vibecarbon configure cicd prod',
    );
    expect(refuseUnreadyGitopsProject).toBeTypeOf('function');
    expect(() => refuseUnreadyGitopsProject(project, { environment: 'prod-standby' })).toThrow(
      err?.message,
    );
    // Nothing written, pushed or handed over.
    expect(readFileSync(clusterFile, 'utf-8')).toBe(https);
    expect(readProjectConfigFile(project)).toEqual({ projectName: 'proj' });
    expect(hasMain(origin)).toBe(false);
    expect(githubCalls()).toEqual([]);
    expect(handOverCluster).not.toHaveBeenCalled();
  });
});

describe('deployK8sGitOps hands Flux the branch the build pins', () => {
  // A cluster file from before the vibecarbon/deploy branch follows main,
  // where the image line names a tag each node resolves from its own cache.
  it.each([
    ['main', '    branch: main\n', 'the main branch'],
    ['a tag', '    tag: v1.0.0\n', 'no branch'],
  ])(
    'a cluster file that follows %s is refused before anything is written',
    async (_, ref, said) => {
      vi.mocked(handOverCluster).mockResolvedValue(undefined);
      const { project, origin } = gitopsProject();
      const clusterFile = join(project, FLUX_CLUSTER_FILE);
      const text = readFileSync(clusterFile, 'utf-8');
      expect(text).toContain('    branch: vibecarbon/deploy\n');
      const off = text.replace('    branch: vibecarbon/deploy\n', ref);
      writeFileSync(clusterFile, off);
      const err = await deploy(project).then(
        () => null,
        (e: Error) => e,
      );
      expect(err?.message).toBe(
        `${FLUX_CLUSTER_FILE} has flux follow ${said}, but your app reaches a cluster through ` +
          'vibecarbon/deploy: the build of main pins each new image there. set its ref to ' +
          'branch: vibecarbon/deploy, or take the new cluster file, which has that branch, with ' +
          'vibecarbon upgrade (upgrade -y may have left it beside yours as ' +
          `${FLUX_CLUSTER_FILE}.upgrade-new). then rerun vibecarbon configure cicd prod`,
      );
      // configure cicd asks the same question before its gate.
      expect(() => refuseUnreadyGitopsProject(project, { environment: 'prod-standby' })).toThrow(
        err?.message,
      );
      expect(readFileSync(clusterFile, 'utf-8')).toBe(off);
      expect(hasMain(origin)).toBe(false);
      expect(handOverCluster).not.toHaveBeenCalled();
    },
  );

  it('a commented-out branch line is not the one flux reads', async () => {
    const { project } = gitopsProject();
    const clusterFile = join(project, FLUX_CLUSTER_FILE);
    writeFileSync(
      clusterFile,
      readFileSync(clusterFile, 'utf-8').replace(
        '    branch: vibecarbon/deploy\n',
        '    # branch: vibecarbon/deploy\n    branch: main\n',
      ),
    );
    expect(() => refuseUnreadyGitopsProject(project, { environment: 'prod' })).toThrow(
      /has flux follow the main branch/,
    );
  });
});

describe('deployK8sGitOps needs a build workflow that moves vibecarbon/deploy', () => {
  // A workflow stage 1 installed before the deploy-branch job existed, or
  // one changed by hand: its green builds never make the branch, so the
  // handover's "push, wait for the build, run this again" would loop.
  const workflowOf = (project: string) => join(project, BUILD_WORKFLOW);
  const refusal = (what: string) =>
    `${BUILD_WORKFLOW} ${what}, so a green build of main never moves vibecarbon/deploy and flux ` +
    'would have nothing to run. take the new workflow with vibecarbon upgrade (if you changed ' +
    `yours, upgrade -y leaves the new one beside it as ${BUILD_WORKFLOW}.upgrade-new to merge), ` +
    'then commit and push it to main. then rerun vibecarbon configure cicd prod';

  it('is the workflow ci-setup installs', () => {
    expect(CICD_WORKFLOW_FILES).toContain(BUILD_WORKFLOW);
  });

  it('a workflow with no deploy-branch job is refused before anything is written', async () => {
    vi.mocked(handOverCluster).mockResolvedValue(undefined);
    const { project, origin } = gitopsProject();
    const text = readFileSync(workflowOf(project), 'utf-8');
    const old = text.slice(0, text.indexOf('\n  deploy-branch:\n') + 1);
    expect(old).not.toBe(text);
    writeFileSync(workflowOf(project), old);
    const err = await deploy(project).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe(refusal('has no deploy-branch job'));
    expect(() => refuseUnreadyGitopsProject(project, { environment: 'prod' })).toThrow(
      err?.message,
    );
    expect(hasMain(origin)).toBe(false);
    expect(handOverCluster).not.toHaveBeenCalled();
  });

  it('a deploy-branch job that moves another branch is refused too', () => {
    const { project } = gitopsProject();
    const text = readFileSync(workflowOf(project), 'utf-8');
    expect(text).toContain('BRANCH: vibecarbon/deploy\n');
    writeFileSync(
      workflowOf(project),
      text.replace('BRANCH: vibecarbon/deploy\n', 'BRANCH: deploy\n'),
    );
    expect(() => refuseUnreadyGitopsProject(project, { environment: 'prod' })).toThrow(
      refusal('has no deploy-branch job'),
    );
  });

  it('a deploy-branch job that pushes without the environment key is refused, naming upgrade', () => {
    // The lock configure cicd puts on the branch lets only a deploy key
    // through, so a job pushing with the run's GITHUB_TOKEN never moves it.
    const { project } = gitopsProject();
    const text = readFileSync(workflowOf(project), 'utf-8');
    const noEnvironment = text.replace('    environment: vibecarbon-deploy\n', '');
    const noKey = text.replace(/^ {10}DEPLOY_KEY: .*\n/m, '');
    for (const stale of [noEnvironment, noKey]) {
      expect(stale).not.toBe(text);
      writeFileSync(workflowOf(project), stale);
      expect(() => refuseUnreadyGitopsProject(project, { environment: 'prod' })).toThrow(
        `${BUILD_WORKFLOW}'s deploy-branch job pushes vibecarbon/deploy with the run's ` +
          'GITHUB_TOKEN, which the lock this command puts on that branch refuses, so a green ' +
          'build of main would never move it. take the new workflow, which pushes with a key ' +
          'only a build of main can read, with vibecarbon upgrade (if you changed yours, ' +
          `upgrade -y leaves the new one beside it as ${BUILD_WORKFLOW}.upgrade-new to merge), ` +
          'then commit and push it to main. then rerun vibecarbon configure cicd prod',
      );
    }
  });

  it('no workflow at all is refused naming configure cicd, which installs it, and the shipped one passes', () => {
    const { project } = gitopsProject();
    // The shipped job runs only where configure cicd set its variable, and
    // still counts as the job that moves the branch.
    expect(readFileSync(workflowOf(project), 'utf-8')).toContain(
      "if: github.ref == 'refs/heads/main' && vars.VIBECARBON_GITOPS == 'true'\n",
    );
    expect(() => refuseUnreadyGitopsProject(project, { environment: 'prod' })).not.toThrow();
    rmSync(workflowOf(project));
    // Review of #642: upgrade adds it back only where the manifest says
    // CI/CD is on, so "take the new workflow with vibecarbon upgrade" could
    // add nothing.
    expect(() => refuseUnreadyGitopsProject(project, { environment: 'prod' })).toThrow(
      `${BUILD_WORKFLOW} is missing, so a green build of main never moves vibecarbon/deploy and ` +
        'flux would have nothing to run. configure cicd installs it again and names what to ' +
        'commit and push to main: vibecarbon configure cicd prod',
    );
  });
});

describe('deployK8sGitOps refuses a k8s/base from before the address moved', () => {
  it('one still reading SITE_URL from the config map is refused before anything is written', () => {
    const { project } = gitopsProject();
    const app = join(project, 'k8s', 'base', 'app', 'deployment.yaml');
    const text = readFileSync(app, 'utf-8');
    const old = text.replace(
      /secretKeyRef:\n(\s+)name: vibecarbon-app-secrets\n(\s+)key: SITE_URL/,
      'configMapKeyRef:\n$1name: vibecarbon-config\n$2key: SITE_URL',
    );
    expect(old).not.toBe(text);
    writeFileSync(app, old);
    expect(() => refuseUnreadyGitopsProject(project, { environment: 'prod' })).toThrow(
      /^k8s\/base\/app\/deployment\.yaml reads SITE_URL from the vibecarbon-config config map.*: vibecarbon upgrade$/,
    );
  });
});

describe('deployK8sGitOps refuses a Deployment that declares its pod count', () => {
  it('a replicas: line in a Deployment Flux applies is refused; a stripped one is not', () => {
    const { project } = gitopsProject();
    expect(() => refuseUnreadyGitopsProject(project, { environment: 'prod' })).not.toThrow();
    // Traefik declares one, but Flux strips it: the CLI applies Traefik.
    const traefik = readFileSync(
      join(project, 'k8s', 'base', 'traefik', 'deployment.yaml'),
      'utf-8',
    );
    expect(traefik).toMatch(/^ {2}replicas:/m);
    const app = join(project, 'k8s', 'base', 'app', 'deployment.yaml');
    const text = readFileSync(app, 'utf-8');
    writeFileSync(app, text.replace(/^spec:\n/m, 'spec:\n  replicas: 3\n'));
    expect(() => refuseUnreadyGitopsProject(project, { environment: 'prod' })).toThrow(
      'app (k8s/base/app/deployment.yaml) declares replicas:, and flux would put that count back ' +
        'every minute, over the autoscaler, a standby at zero and a restore. vibecarbon writes ' +
        'each count itself: remove the replicas: line, commit it, then run this again',
    );
    // A pod template's own fields are not the Deployment's count.
    writeFileSync(app, text.replace(/^spec:\n/m, 'spec:\n  # replicas: 3\n'));
    expect(() => refuseUnreadyGitopsProject(project, { environment: 'prod' })).not.toThrow();
  });
});

describe('gitopsTargets', () => {
  it('reads the roles from ha.primary.stack, so a failed-over pair hands the promoted side over as primary', () => {
    expect(gitopsTargets('prod', recordedEnv('k8s-ha'))).toEqual([
      { suffix: 'primary', envName: 'prod-primary', role: 'primary' },
      { suffix: 'standby', envName: 'prod-standby', role: 'standby' },
    ]);
    expect(
      gitopsTargets('prod', recordedEnv('k8s-ha', { ha: { primary: { stack: 'prod-standby' } } })),
    ).toEqual([
      { suffix: 'primary', envName: 'prod-primary', role: 'standby' },
      { suffix: 'standby', envName: 'prod-standby', role: 'primary' },
    ]);
    expect(gitopsTargets('dev', recordedEnv('k8s'))).toEqual([
      { suffix: null, envName: 'dev', role: 'primary' },
    ]);
  });

  it('a k8s-ha record as the deploy writes it (kubernetes plus ha.enabled) is two sides', () => {
    // The CLI records k8s-ha as `deployMode: 'kubernetes'` with `ha.enabled`;
    // a literal mode check once read that as one cluster named `prod`, so
    // configure cicd looked for kubeconfig-prod and never found either side.
    expect(
      gitopsTargets('prod', {
        deployMode: 'kubernetes',
        secondaryRegion: 'hel1',
        ha: { enabled: true },
      }).map((t) => t.envName),
    ).toEqual(['prod-primary', 'prod-standby']);
    expect(
      gitopsTargets('prod', { deployMode: 'kubernetes', ha: { enabled: false } }).map(
        (t) => t.envName,
      ),
    ).toEqual(['prod']);
  });
});
