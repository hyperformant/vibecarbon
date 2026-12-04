/**
 * Hand one cluster to Flux from the operator's machine: install Flux, give it
 * this cluster's own read-only deploy key, put the app image's pull Secret in
 * place, apply the root objects, then wait for the first sync. The cluster's
 * half of `configure cicd <env>`, run once per cluster (a k8s-ha primary and
 * standby each get their own run, and their own key). The steps are
 * flux-bootstrap.js's, flux-deploy-key.js's and ghcr-pull-secret.js's.
 *
 * Every check that can refuse a handover runs before the first one starts,
 * for every cluster of the environment (deployK8sGitOps): the cluster's own
 * (assertReadyForFlux), the branch Flux follows and the image it pins. So a
 * refused run writes nothing to any cluster, and a k8s-ha pair is never left
 * with one side re-keyed and the other not.
 */

import { environmentForStack } from '../../environment-name.js';
import {
  enabledK8sAddonNames,
  k8sFailoverAddonWorkloads,
  k8sStandbyZeroedWorkloads,
} from '../../services/standby-policy.js';
import { applyFluxRoot, awaitFluxReconcile, installFluxIfAbsent } from './flux-bootstrap.js';
import { rotateFluxDeployKey } from './flux-deploy-key.js';
import { ensureGhcrPullSecretOn } from './ghcr-pull-secret.js';
import { fluxHandoverRefusal, readFluxHandoverBlockers } from './gitops-cluster.js';
import { runKubectlWithRetry } from './k3s.js';
import { ADDON_REPLICAS, APP_REPLICAS, raiseReplicasTo, replicasPatchArgv } from './replicas.js';

/**
 * Refuse a cluster whose app Secret a deploy with this version has not
 * written yet (readFluxHandoverBlockers): Flux would start its app on the
 * wrong address. Read only: nothing on the cluster or at GitHub has been
 * touched when it throws. deployK8sGitOps runs it for every side before it
 * writes anything, so a k8s-ha pair is never left half Flux's.
 *
 * @param {{ envName: string, kubeconfigPath: string, domain?: string | null,
 *   kubectl?: typeof runKubectlWithRetry }} args
 */
export async function assertReadyForFlux({
  envName,
  kubeconfigPath,
  domain = null,
  kubectl = runKubectlWithRetry,
}) {
  const env = { ...process.env, KUBECONFIG: kubeconfigPath };
  const blockers = await readFluxHandoverBlockers({ env, kubectl, domain });
  if (blockers.length > 0) {
    throw new Error(
      fluxHandoverRefusal({
        cluster: envName,
        environment: environmentForStack(envName),
        blockers,
      }),
    );
  }
}

/**
 * The writes, in order, on a cluster every check already passed for: the
 * install (it makes flux-system), then the deploy key and the pull Secret
 * before the root so the first fetch and the first pods have them, then a
 * fetch that proves GitHub takes the key, then settleCountsAfterHandover.
 *
 * @param {{ projectDir: string, envName: string, kubeconfigPath: string,
 *   owner: string, repo: string,
 *   ghcrPull: import('../ghcr-pull.js').GhcrPull,
 *   role?: 'primary' | 'standby', kubectl?: typeof runKubectlWithRetry,
 *   warn?: (line: string) => void }} args - envName (`prod`, `prod-standby`)
 *   also titles the key; ghcrPull is resolved once per environment; warn
 *   collects what a step carries on past, printed after the spinner
 */
export async function handOverCluster({
  projectDir,
  envName,
  kubeconfigPath,
  owner,
  repo,
  ghcrPull,
  role = 'primary',
  kubectl = runKubectlWithRetry,
  warn,
}) {
  const env = { ...process.env, KUBECONFIG: kubeconfigPath };
  await atStep('install', () => installFluxIfAbsent({ env }));
  await atStep('key', () =>
    rotateFluxDeployKey({ env, owner, repo, envName, ...(warn && { warn }) }),
  );
  await atStep('pull', () => ensureGhcrPullSecretOn({ env, pull: ghcrPull }));
  await atStep('root', () => applyFluxRoot({ env, projectDir }));
  await atStep('sync', () => awaitFluxReconcile({ env, envName, kubeconfigPath }));
  await atStep('counts', () => settleCountsAfterHandover({ env, projectDir, role, kubectl }));
}

/**
 * Run one handover step; an error it throws carries the step's name as
 * `handoverStep`, so the caller can say what that cluster holds now.
 *
 * @template T
 * @param {'install'|'key'|'pull'|'root'|'sync'|'counts'} step
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function atStep(step, fn) {
  try {
    return await fn();
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (!('handoverStep' in error)) Object.assign(error, { handoverStep: step });
    throw error;
  }
}

/**
 * Put back the pod counts the CLI keeps, once Flux has applied the branch's
 * base: a standby's app and add-ons at zero, a serving cluster's raised to
 * their floor (never lowered), each a `spec.replicas` patch under the
 * manager Flux leaves alone (replicas.js). It must follow the first apply:
 * the base declares no count, so Flux resets any count it or kubectl owned
 * to 1, and a write after it moves the count to the kept manager.
 * Why: docs/decisions/2026-12-01-a-push-to-main-rolls-out-on-a-gitops-cluster-and-the-cli.md
 *
 * @param {{ env: NodeJS.ProcessEnv, projectDir: string,
 *   role: 'primary' | 'standby',
 *   kubectl: (argv: string[], opts: object) => Promise<string | undefined> }} args
 */
async function settleCountsAfterHandover({ env, projectDir, role, kubectl }) {
  const addons = enabledK8sAddonNames(projectDir);
  if (role !== 'standby') {
    await raiseReplicasTo({
      env,
      kubectl,
      workloads: [
        { name: 'app', replicas: APP_REPLICAS },
        ...k8sFailoverAddonWorkloads(addons).map((w) => ({
          namespace: w.namespace,
          name: w.name,
          replicas: ADDON_REPLICAS,
        })),
      ],
    });
    return;
  }
  // A pilot standby runs nothing of the app tier (zeroWorkloadsOnStandby,
  // the deploy's own list); one that is not on this cluster is skipped.
  const workloads = [
    { kind: 'Deployment', name: 'app', namespace: 'vibecarbon' },
    ...k8sStandbyZeroedWorkloads(addons),
  ];
  for (const { kind, name, namespace } of workloads) {
    const type = kind.toLowerCase();
    const found = String(
      (await kubectl(['-n', namespace, 'get', type, name, '--ignore-not-found', '-o', 'name'], {
        env,
        captureStdout: true,
        description: `handover: look for ${namespace}/${name} (pilot standby)`,
      })) ?? '',
    ).trim();
    if (!found) continue;
    await kubectl(replicasPatchArgv({ namespace, kind: type, name, replicas: 0 }), {
      env,
      description: `handover: hold ${namespace}/${name} at zero (pilot standby)`,
    });
  }
}
