/**
 * A fake cluster for the Flux handover: the app Secret's address, which the
 * readiness read checks (readFluxHandoverBlockers), and the vibecarbon
 * namespace's Deployments with the manager that owns each one's count, which
 * Flux's first apply and the handover's count step change
 * (settleCountsAfterHandover).
 *
 * - `ready`: a cluster this version deployed, no Flux yet. The Secret holds
 *   https://<domain>, and the deploy wrote the counts it changed under
 *   flux-client-side-apply.
 * - `old`: an older vibecarbon deployed it last, no Flux. The Secret holds
 *   .env.local's address, and kubectl owns the counts.
 * - `oldFlux`: an older `configure cicd` handed it to Flux following main,
 *   whose base declared `replicas:`, so Flux's own manager owns every count
 *   (a standby's zero undone, back at 2). The app still reads SITE_URL from
 *   the ConfigMap, which the readiness read does not look at.
 */

/** The manager Flux leaves alone (replicas.js). */
const KEPT = 'flux-client-side-apply';
/** The HPA writes through the scale subresource; Flux never removes its count. */
const HPA = 'kube-controller-manager';

interface FakeDeployment {
  name: string;
  replicas: number;
  /** The manager that owns `spec.replicas`, or null for the API's default. */
  owner: string | null;
  /** False for what the cluster files strip (Traefik, the registry): the CLI applies those. */
  inFluxBuild?: boolean;
}

export interface FakeHandoverCluster {
  deployments: FakeDeployment[];
  siteUrl: string | null;
}

export function readyHandoverCluster(domain = 'shop.example.com'): FakeHandoverCluster {
  return {
    deployments: [
      { name: 'app', replicas: 2, owner: KEPT },
      // At the default through the first new deploy, so still kubectl's.
      { name: 'redis', replicas: 1, owner: 'kubectl-client-side-apply' },
      { name: 'traefik', replicas: 2, owner: 'kubectl-client-side-apply', inFluxBuild: false },
    ],
    siteUrl: `https://${domain}`,
  };
}

export function oldHandoverCluster(): FakeHandoverCluster {
  return {
    deployments: [
      { name: 'app', replicas: 2, owner: 'kubectl-client-side-apply' },
      { name: 'n8n', replicas: 0, owner: 'kubectl' },
    ],
    siteUrl: 'http://localhost:5173',
  };
}

export function oldFluxHandoverCluster(): FakeHandoverCluster {
  return {
    deployments: [
      { name: 'app', replicas: 2, owner: 'kustomize-controller' },
      { name: 'redis', replicas: 1, owner: 'kustomize-controller' },
      { name: 'n8n', replicas: 1, owner: 'kustomize-controller' },
      { name: 'traefik', replicas: 2, owner: 'kubectl-client-side-apply', inFluxBuild: false },
    ],
    siteUrl: 'http://localhost:5173',
  };
}

/**
 * What one `vibecarbon deploy` with this version leaves that the readiness
 * read sees: the app Secret's address. It writes the Secret whether Flux
 * runs the cluster or not; on an `oldFlux` cluster it moves no count for
 * good, since the old Flux puts each declared one back.
 */
export function deployWithThisVersion(cluster: FakeHandoverCluster, domain = 'shop.example.com') {
  cluster.siteUrl = `https://${domain}`;
}

/**
 * The handover's first sync: Flux applies the branch's base, which declares
 * no count, and removes every count a manager other than the kept one or the
 * HPA owned (its own, or kubectl's it took over), so each goes back to the
 * API's default. What the cluster files strip is not in its build.
 */
export function fluxAppliesTheBranch(cluster: FakeHandoverCluster) {
  for (const d of cluster.deployments) {
    if (d.inFluxBuild === false || d.owner === KEPT || d.owner === HPA) continue;
    d.replicas = 1;
    d.owner = null;
  }
}

/**
 * runKubectlWithRetry's shape over a fake cluster: the reads and patches
 * the handover makes, and undefined for anything else (the caller's own fake
 * answers those). A patch that changes a count moves it to the patch's
 * manager, as the API does; one that writes the same count moves nothing.
 */
export function handoverKubectl(cluster: FakeHandoverCluster) {
  return async (argv: string[]): Promise<string | undefined> => {
    const at = (word: string) => argv.indexOf(word);
    if (argv.includes('secret') && argv.includes('jsonpath={.data.SITE_URL}')) {
      return cluster.siteUrl === null ? '' : Buffer.from(cluster.siteUrl).toString('base64');
    }
    // raiseReplicasTo's read: every Deployment's name and count.
    if (at('deployments') !== -1 && argv.some((w) => w.startsWith('jsonpath={range'))) {
      return cluster.deployments.map((d) => `${d.name}=${d.replicas}\n`).join('');
    }
    // The standby step's lookup: `get deployment <name> --ignore-not-found -o name`.
    if (at('get') !== -1 && argv[at('get') + 1] === 'deployment') {
      const name = argv[at('get') + 2];
      return cluster.deployments.some((d) => d.name === name) ? `deployment.apps/${name}\n` : '';
    }
    if (at('patch') !== -1) {
      const name = String(argv[at('patch') + 1]).replace(/^deployment\//, '');
      const replicas = JSON.parse(argv[at('-p') + 1]).spec.replicas;
      const manager =
        argv.find((w) => w.startsWith('--field-manager='))?.slice(16) ?? 'kubectl-patch';
      const d = cluster.deployments.find((x) => x.name === name);
      if (d && d.replicas !== replicas) {
        d.replicas = replicas;
        d.owner = manager;
      }
      return '';
    }
    return undefined;
  };
}

/** Each Deployment's count and the manager that owns it, as `name=count@owner`. */
export function countsOf(cluster: FakeHandoverCluster): string[] {
  return cluster.deployments.map((d) => `${d.name}=${d.replicas}@${d.owner ?? 'default'}`);
}
