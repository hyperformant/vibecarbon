/**
 * `vibecarbon deploy` on a cluster Flux runs: it reads that from the cluster
 * (readGitOps, gitops-cluster.test.ts), then builds, delivers and patches in
 * no app image, and applies only what Flux leaves to the CLI
 * (k3s-apply-manifests-ordering.test.ts, "on a cluster Flux runs"). Infra
 * runs as always. Here: the image plan and the apply gate under GitOps, and
 * the wiring of deployK3s, which cannot be unit-driven (its source, in
 * order).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planImageDelivery } from '../../../src/lib/deploy/k8s/image-delivery.js';
import { shouldSkipK3sApply } from '../../../src/lib/deploy/k8s/k3s.js';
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
