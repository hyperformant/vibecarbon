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
 * The writes, in order, on a cluster every check already passed for. The key
 * comes after the install, which makes the flux-system namespace its Secret
 * goes in, and before the root, so the first fetch already has it. The pull
 * Secret also comes before the root, so the app pods the first sync starts
 * pull with it. The sync then proves GitHub takes the new key: Flux is asked
 * to fetch with it. Last, the counts Flux's first apply reset are put back
 * (settleCountsAfterHandover).
 *
 * @param {{ projectDir: string, envName: string, kubeconfigPath: string,
 *   owner: string, repo: string,
 *   ghcrPull: import('../ghcr-pull.js').GhcrPull,
 *   role?: 'primary' | 'standby', kubectl?: typeof runKubectlWithRetry,
 *   warn?: (line: string) => void }} args - envName names the cluster in what
 *   the operator reads (`prod`, `prod-standby`) and in its key's title;
 *   kubeconfigPath is that cluster's kubeconfig; owner/repo is the repo Flux
 *   clones; ghcrPull is the pull credential deployK8sGitOps resolved once for
 *   every cluster of the environment; warn takes what a step says and carries
 *   on past (an old deploy key it could not remove), for the caller to print
 *   once its spinner is done; role is this cluster's in a k8s-ha pair (a
 *   standby's counts are held at zero after the first sync)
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
 * base: the deploy's own, a standby's app and add-ons at zero and a serving
 * cluster's raised to their floor (never lowered), each a patch of
 * `spec.replicas` alone under the manager Flux leaves alone (replicas.js).
 *
 * Why after the first apply: the branch's base (built from main's commit
 * or later, assertDeployBranchBuilt) declares no count, and Flux
 * removes a field it or kubectl owned that its manifests leave out, so a
 * count goes back to the default, 1. That is every count on a cluster an
 * older `configure cicd` handed to Flux following main (its base declared
 * `replicas:`, so Flux's own manager owned each count, and no deploy can
 * move one while that Flux keeps applying it), and a count kubectl wrote by
 * hand. Written after the apply, each one that changes moves to the kept
 * manager, and Flux leaves it from then on. A cluster this version deployed
 * already has its counts there, and this changes nothing. The one moment
 * between is a k8s-ha standby's app and add-ons at 1 pod, and a serving
 * app's at 1 until this raise or the autoscaler.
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
