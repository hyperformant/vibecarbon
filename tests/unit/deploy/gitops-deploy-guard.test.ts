/**
 * `vibecarbon deploy` on a cluster Flux runs: it reads that from the cluster
 * (readGitOps, gitops-cluster.test.ts), then builds, delivers and patches in
 * no app image, and applies only what Flux leaves to the CLI
 * (k3s-apply-manifests-ordering.test.ts, "on a cluster Flux runs"). Infra
 * runs as always. Here: the image plan and the apply gate under GitOps, and
 * the wiring of deployK3s, which cannot be unit-driven (its source, in
 * order).
 *
 * Proof run 2 (2026-12-01): a deploy on a cluster Flux ran started the early
 * docker build, then stopped it 7 s later once it read the cluster (logged as
 * `image.localBuild ... (failed)`), and recorded a deployedCommit it never
 * shipped. A cluster on record is now asked before the build starts
 * (fluxRunsBeforeBuild), and the deploy records no commit there
 * (shippedCodeRecord).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planImageDelivery } from '../../../src/lib/deploy/k8s/image-delivery.js';
import {
  earlyBuildAfterFluxProbe,
  fluxRunsBeforeBuild,
  shouldSkipK3sApply,
} from '../../../src/lib/deploy/k8s/k3s.js';
import { shippedCodeRecord } from '../../../src/lib/deploy/orchestrator.js';
import { StateTracker } from '../../../src/lib/deploy/state.js';
import { readRepoFile, stripComments } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const K3S = readRepoFile('src/lib/deploy/k8s/k3s.js');
const deployBody = K3S.slice(
  K3S.indexOf('async function deployK3sSteps('),
  K3S.indexOf('\n}\n', K3S.indexOf('async function deployK3sSteps(')),
);

describe('the image plan on a cluster Flux runs', () => {
  it('builds, delivers and waits for nothing, whatever the role', () => {
    for (const role of [undefined, 'primary', 'standby'] as const) {
      expect(planImageDelivery({ role, gitops: true }), String(role)).toEqual({
        build: false,
        deliver: false,
        awaitPeerImage: false,
      });
    }
    expect(planImageDelivery({ role: 'primary' }).deliver).toBe(true);
  });
});

describe('the apply gate on a cluster Flux runs', () => {
  afterEach(() => vi.restoreAllMocks());

  it('skips on the inputs alone: there is no delivered image to look for', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(createTempDir('vc-gitops-gate-'));
    const state = new StateTracker('quorum', 'e4');
    const inputs = { imageTag: null };
    state.startStep('k3s-apply', inputs);
    state.completeStep('k3s-apply');
    const imageInRegistry = vi.fn(async () => false);
    await expect(
      shouldSkipK3sApply({
        state,
        applyInputs: inputs,
        role: 'primary',
        imageInRegistry,
        gitops: true,
      }),
    ).resolves.toBe(true);
    expect(imageInRegistry).not.toHaveBeenCalled();
  });
});

describe('deployK3s reads the cluster before the image, and threads what it read', () => {
  it('reads Flux after the kubeconfig and before the image, and stops the early build', () => {
    const kubeconfig = deployBody.indexOf("s.stop('Kubeconfig saved')");
    const read = deployBody.indexOf('readGitOps({');
    const image = deployBody.indexOf('deliverAppImage({');
    expect(kubeconfig).toBeGreaterThan(-1);
    expect(read).toBeGreaterThan(kubeconfig);
    expect(image).toBeGreaterThan(read);
    const branch = deployBody.slice(read, image);
    expect(branch).toMatch(/if \(gitops\) \{\s*earlyBuild\.abort\(\);/);
    expect(branch).toContain('gitopsDeployNotice(options.operatorEnv ?? options.environment)');
    expect(deployBody).toMatch(/const imageTag = gitops\s+\? null\s+: await perfAsync/);
  });

  it('hands it to the apply gate, the apply and the result', () => {
    const code = stripComments(deployBody);
    /** The argument text of the first call to `name`, parens balanced. */
    const argsOf = (name: string) => {
      const start = code.indexOf(`${name}(`);
      expect(start, name).toBeGreaterThan(-1);
      let depth = 0;
      for (let i = start + name.length; i < code.length; i++) {
        if (code[i] === '(') depth++;
        else if (code[i] === ')' && --depth === 0) return code.slice(start, i);
      }
      throw new Error(`${name}( never closes`);
    };
    // A `gitops` key in any form (shorthand or `gitops: ...`), in any position.
    const gitopsKey = /[{,]\s*gitops\s*[,:}]/;
    expect(argsOf('shouldSkipK3sApply')).toMatch(gitopsKey);
    expect(argsOf('applyK3sManifests')).toMatch(gitopsKey);
    expect(code.slice(code.lastIndexOf('return {'))).toMatch(gitopsKey);
  });

  it('infra runs whatever the cluster says: the read comes after provisioning', () => {
    const code = stripComments(deployBody);
    const provisioned = code.indexOf("state.completeStep('k3s-infra'");
    expect(provisioned).toBeGreaterThan(-1);
    expect(code.indexOf('readGitOps(')).toBeGreaterThan(provisioned);
  });
});

describe('a deploy on a cluster Flux runs starts no docker build', () => {
  const KUBECONFIG = '/project/.vibecarbon/kubeconfig-prod';
  /** A cluster's answers to readGitOps's two reads, and every kubectl asked. */
  const cluster = (flux: boolean) => {
    const asked: Array<{ args: string[]; opts: Record<string, unknown> }> = [];
    const runCommandAsync = vi.fn(async (argv: string[], opts: Record<string, unknown>) => {
      asked.push({ args: argv, opts });
      if (argv.includes('crd')) return flux ? 'customresourcedefinition/kustomizations\n' : '';
      return flux ? '{"spec":{}}' : '';
    });
    return { asked, runCommandAsync };
  };

  it('asks a cluster on record whose kubeconfig is here: once per read, bounded, silent', async () => {
    const { asked, runCommandAsync } = cluster(true);
    await expect(
      fluxRunsBeforeBuild({
        priorCluster: true,
        kubeconfigPath: KUBECONFIG,
        deps: { existsSync: () => true, runCommandAsync },
      }),
    ).resolves.toBe(true);
    expect(asked.length).toBe(2);
    for (const { args, opts } of asked) {
      expect(args[0]).toBe('kubectl');
      expect(opts).toMatchObject({ silent: true, timeout: 8000 });
      expect((opts.env as NodeJS.ProcessEnv).KUBECONFIG).toBe(KUBECONFIG);
    }
  });

  it('builds as before wherever it cannot tell: no cluster yet, no kubeconfig, no Flux, no answer', async () => {
    const quiet = cluster(true);
    expect(
      await fluxRunsBeforeBuild({
        priorCluster: false,
        kubeconfigPath: KUBECONFIG,
        deps: { existsSync: () => true, runCommandAsync: quiet.runCommandAsync },
      }),
    ).toBe(false);
    expect(
      await fluxRunsBeforeBuild({
        priorCluster: true,
        kubeconfigPath: KUBECONFIG,
        deps: { existsSync: () => false, runCommandAsync: quiet.runCommandAsync },
      }),
    ).toBe(false);
    expect(quiet.asked).toEqual([]);
    expect(
      await fluxRunsBeforeBuild({
        priorCluster: true,
        kubeconfigPath: KUBECONFIG,
        deps: { existsSync: () => true, runCommandAsync: cluster(false).runCommandAsync },
      }),
    ).toBe(false);
    const timedOut = vi.fn(async () => {
      throw Object.assign(new Error('Command timed out'), { stderr: 'i/o timeout' });
    });
    expect(
      await fluxRunsBeforeBuild({
        priorCluster: true,
        kubeconfigPath: KUBECONFIG,
        deps: { existsSync: () => true, runCommandAsync: timedOut },
      }),
    ).toBe(false);
    expect(timedOut).toHaveBeenCalledTimes(1);
  });

  it('-full forgets the cluster here, so a build starts and 5d stops it, and the docs say so', () => {
    // -full clears the resume state, k3s-infra with it, so the probe has no
    // cluster on record and answers no (above).
    expect(readRepoFile('src/lib/deploy/orchestrator.js')).toMatch(
      /if \(args\.full\) \{\s*state\.clear\(\);/,
    );
    expect(deployBody).toContain('priorCluster: Boolean(priorInfra),');
    expect(readRepoFile('carbon/content/docs/cli.mdx').replace(/\s+/g, ' ')).toContain(
      'so no build starts, unless `-full` cleared what this machine knows of the cluster: then ' +
        'a build starts, and stops once the deploy reads Flux on the cluster.',
    );
  });

  it('deployK3s asks before the early build, alongside step 2 and Pulumi, and leaves 5d to decide', () => {
    const wrap = deployBody.indexOf('const earlyBuild = earlyBuildAfterFluxProbe({');
    const probe = deployBody.indexOf('fluxRunsBeforeBuild({');
    const build = deployBody.indexOf('startAppImageBuild({');
    expect(wrap).toBeGreaterThan(-1);
    expect(probe).toBeGreaterThan(wrap);
    expect(build).toBeGreaterThan(probe);
    // Only a role that builds asks.
    expect(deployBody.slice(wrap, probe)).toMatch(
      /planImageDelivery\(\{ role: options\.role \}\)\.build &&\s*\(await perfAsync\(\s*`deploy\.\$\{perfPrefix\}\.gitops\.probe`/,
    );
    // Nothing waits on it before step 2: the wrapper is not awaited, and a
    // failed deploy reaps it.
    expect(deployBody).not.toMatch(/await earlyBuildAfterFluxProbe/);
    expect(deployBody).toContain('inFlight.early = earlyBuild;');
    expect(deployBody.indexOf('// 2. SSH key')).toBeGreaterThan(build);
    // 5d still reads the cluster, and decides: stop it there, or take it.
    const read = deployBody.indexOf('readGitOps({');
    expect(read).toBeGreaterThan(build);
    expect(deployBody.slice(read)).toMatch(/if \(gitops\) \{\s*earlyBuild\.abort\(\);/);
    expect(deployBody).toContain('const early = gitops ? null : await earlyBuild.settled;');
  });
});

describe('earlyBuildAfterFluxProbe: the probe runs beside provisioning, and the build starts only on its no', () => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  it('returns at once, before the probe answers; on a no, starts the build and settles to it', async () => {
    const answer = deferred<boolean>();
    const build = { build: Promise.resolve('built'), inputs: {}, abort: vi.fn() };
    const start = vi.fn(() => build);
    const handle = earlyBuildAfterFluxProbe({ probe: () => answer.promise, start });
    // What follows (step 2, Pulumi) runs while the probe waits.
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    answer.resolve(false);
    await expect(handle.settled).resolves.toBe(build);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('on a yes, starts no build and settles to null', async () => {
    const start = vi.fn();
    const handle = earlyBuildAfterFluxProbe({ probe: async () => true, start });
    await expect(handle.settled).resolves.toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it('a probe that throws counts as no: the build starts as it always has', async () => {
    const start = vi.fn(() => null);
    const handle = earlyBuildAfterFluxProbe({
      probe: async () => {
        throw new Error('kubectl: i/o timeout');
      },
      start,
    });
    await expect(handle.settled).resolves.toBeNull();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('a deploy that stops before the probe answers starts no build after it', async () => {
    const answer = deferred<boolean>();
    const start = vi.fn();
    const handle = earlyBuildAfterFluxProbe({ probe: () => answer.promise, start });
    handle.abort();
    answer.resolve(false);
    await expect(handle.settled).resolves.toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it('abort after the start stops that build', async () => {
    const build = { build: null, inputs: {}, abort: vi.fn() };
    const handle = earlyBuildAfterFluxProbe({ probe: async () => false, start: () => build });
    await handle.settled;
    handle.abort();
    expect(build.abort).toHaveBeenCalledTimes(1);
  });

  it('a start that throws rejects for its awaiter at 5d, and is no unhandled rejection before then', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const handle = earlyBuildAfterFluxProbe({
        probe: async () => false,
        start: () => {
          throw new Error('cannot read the build context');
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
      await expect(handle.settled).rejects.toThrow('cannot read the build context');
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('a deploy on a cluster Flux runs records no commit it did not ship', () => {
  const git = { readHead: () => 'a'.repeat(40), readDirty: () => false };

  it('k8s and k8s-ha clusters Flux runs: nothing recorded, and the caller drops an older one', () => {
    expect(shippedCodeRecord({ tier: 'k8s', deployResult: { gitops: true }, ...git })).toBeNull();
    expect(
      shippedCodeRecord({
        tier: 'k8s-ha',
        deployResult: { gitops: true },
        ...git,
      }),
    ).toBeNull();
    const orchestrator = readRepoFile('src/lib/deploy/orchestrator.js');
    expect(orchestrator).toContain('const shipped = shippedCodeRecord({ tier, deployResult });');
    // The final save records what it shipped through the one helper, after
    // the record is built and before it is saved; nothing else writes them.
    const save = orchestrator.indexOf('recordShippedCode(nextEnv, shipped);');
    expect(save).toBeGreaterThan(orchestrator.indexOf('const nextEnv = {'));
    expect(orchestrator.indexOf('const finalConfig = {')).toBeGreaterThan(save);
    expect(orchestrator).not.toMatch(/\.deployedCommit\b|\bcicd:|\.cicd\b|CICD_FIELD/);
  });

  it('a deploy that shipped the code records its commit and whether the tree was dirty', () => {
    expect(shippedCodeRecord({ tier: 'k8s', deployResult: { gitops: false }, ...git })).toEqual({
      deployedCommit: 'a'.repeat(40),
      deployedDirty: false,
    });
    expect(
      shippedCodeRecord({
        tier: 'compose',
        deployResult: {},
        readHead: () => null,
        readDirty: () => null,
      }),
    ).toEqual({ deployedCommit: null, deployedDirty: null });
  });
});
