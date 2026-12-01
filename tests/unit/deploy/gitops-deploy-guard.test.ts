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
import { fluxRunsBeforeBuild, shouldSkipK3sApply } from '../../../src/lib/deploy/k8s/k3s.js';
import { shippedCodeRecord } from '../../../src/lib/deploy/orchestrator.js';
import { StateTracker } from '../../../src/lib/deploy/state.js';
import { readRepoFile } from '../../_shared/source-files.js';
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
    expect(branch).toMatch(/if \(gitops\) \{\s*early\?\.abort\?\.\(\);/);
    expect(branch).toContain('gitopsDeployNotice(options.operatorEnv ?? options.environment)');
    expect(deployBody).toMatch(/const imageTag = gitops\s+\? null\s+: await perfAsync/);
  });

  it('hands it to the apply gate, the apply and the result', () => {
    expect(deployBody).toMatch(/shouldSkipK3sApply\(\{[^}]*gitops: Boolean\(gitops\)/);
    const apply = deployBody.slice(deployBody.indexOf('applyK3sManifests({'));
    expect(apply.slice(0, apply.indexOf('})'))).toMatch(/\n\s+gitops,\n/);
    expect(deployBody).toMatch(/gitops: Boolean\(gitops\),\n\s+tlsRestoredAt,/);
  });

  it('infra runs whatever the cluster says: the read comes after provisioning', () => {
    const up = deployBody.search(/k3s-infra|runPulumi|pulumiUp/);
    expect(up).toBeGreaterThan(-1);
    expect(deployBody.indexOf('readGitOps({')).toBeGreaterThan(up);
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

  it('deployK3s asks before the early build, starts none when Flux runs, and leaves 5d to decide', () => {
    const probe = deployBody.indexOf('fluxRunsBeforeBuild({');
    const build = deployBody.indexOf('startAppImageBuild({');
    expect(probe).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(probe);
    expect(deployBody).toMatch(/const early = fluxRanBefore\s+\? null\s+: startAppImageBuild\(\{/);
    // Only a role that builds asks.
    expect(deployBody.slice(0, probe)).toMatch(
      /planImageDelivery\(\{ role: options\.role \}\)\.build &&\s*\(await perfAsync\(\s*`deploy\.\$\{perfPrefix\}\.gitops\.probe`/,
    );
    // 5d still reads the cluster after the build would have started, and decides.
    expect(deployBody.indexOf('readGitOps({')).toBeGreaterThan(build);
  });
});

describe('a deploy on a cluster Flux runs records no commit it did not ship', () => {
  const git = { readHead: () => 'a'.repeat(40), readDirty: () => false };

  it('k8s and k8s-ha clusters Flux runs: nothing recorded, and the caller drops an older one', () => {
    expect(shippedCodeRecord({ tier: 'k8s', deployResult: { gitops: true }, ...git })).toBeNull();
    expect(
      shippedCodeRecord({
        tier: 'k8s-ha',
        deployResult: { primary: { gitops: true }, standby: { gitops: true } },
        ...git,
      }),
    ).toBeNull();
    const orchestrator = readRepoFile('src/lib/deploy/orchestrator.js');
    expect(orchestrator).toMatch(
      /if \(!shipped\) \{\s*delete nextEnv\.deployedCommit;\s*delete nextEnv\.deployedDirty;\s*\}/,
    );
    expect(orchestrator).toContain('const shipped = shippedCodeRecord({ tier, deployResult });');
    // The one place a deploy records them.
    expect(orchestrator.match(/deployedCommit: shipped\.deployedCommit/g)).toHaveLength(1);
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
