/**
 * A fake cluster for the Flux handover's readiness read
 * (readFluxHandoverBlockers): the vibecarbon namespace's Deployments, with
 * their managedFields, and the app Secret. `ready` is a cluster this
 * version deployed: the app reads SITE_URL from the app Secret, which holds
 * https://<domain>, and every count is written under flux-client-side-apply.
 * `old` is one an earlier vibecarbon deployed last: the app reads SITE_URL
 * from the shared ConfigMap, the Secret holds .env.local's localhost address,
 * and kubectl owns the counts (a k8s-ha standby at zero).
 */

type Owner = { manager: string; replicas: boolean };

interface FakeDeployment {
  name: string;
  replicas: number;
  owners: Owner[];
  siteUrlFrom?: 'secret' | 'configmap';
}

export interface FakeHandoverCluster {
  deployments: FakeDeployment[] | null;
  siteUrl: string | null;
}

function deploymentJson(d: FakeDeployment) {
  const env =
    d.siteUrlFrom === undefined
      ? []
      : [
          {
            name: 'SITE_URL',
            valueFrom:
              d.siteUrlFrom === 'secret'
                ? { secretKeyRef: { name: 'vibecarbon-app-secrets', key: 'SITE_URL' } }
                : { configMapKeyRef: { name: 'vibecarbon-config', key: 'SITE_URL' } },
          },
        ];
  return {
    metadata: {
      name: d.name,
      managedFields: d.owners.map((o) => ({
        manager: o.manager,
        operation: 'Update',
        fieldsV1: o.replicas
          ? { 'f:spec': { 'f:replicas': {}, 'f:template': {} } }
          : { 'f:spec': { 'f:template': {} } },
      })),
    },
    spec: { replicas: d.replicas, template: { spec: { containers: [{ name: d.name, env }] } } },
  };
}

export function readyHandoverCluster(domain = 'shop.example.com'): FakeHandoverCluster {
  return {
    deployments: [
      {
        name: 'app',
        replicas: 2,
        siteUrlFrom: 'secret',
        owners: [
          { manager: 'kubectl-client-side-apply', replicas: false },
          { manager: 'flux-client-side-apply', replicas: true },
        ],
      },
      // At the default through the first new deploy, so still kubectl's:
      // Flux removing it changes nothing.
      {
        name: 'redis',
        replicas: 1,
        owners: [{ manager: 'kubectl-client-side-apply', replicas: true }],
      },
      // The CLI applies Traefik (stripped from Flux's build): its count is
      // never Flux's.
      {
        name: 'traefik',
        replicas: 2,
        owners: [{ manager: 'kubectl-client-side-apply', replicas: true }],
      },
    ],
    siteUrl: `https://${domain}`,
  };
}

export function oldHandoverCluster(): FakeHandoverCluster {
  return {
    deployments: [
      {
        name: 'app',
        replicas: 0,
        siteUrlFrom: 'configmap',
        owners: [
          { manager: 'kubectl-client-side-apply', replicas: false },
          { manager: 'kubectl-patch', replicas: true },
        ],
      },
      { name: 'n8n', replicas: 0, owners: [{ manager: 'kubectl', replicas: true }] },
    ],
    siteUrl: 'http://localhost:5173',
  };
}

/**
 * runKubectlWithRetry's shape over a fake cluster: the two reads the
 * handover makes, and null for anything else (the caller's own fake answers
 * those).
 */
export function handoverKubectl(cluster: FakeHandoverCluster) {
  return async (argv: string[]): Promise<string | undefined> => {
    if (argv.includes('deployments') && argv.includes('--show-managed-fields')) {
      return cluster.deployments === null
        ? JSON.stringify({ items: [] })
        : JSON.stringify({ items: cluster.deployments.map(deploymentJson) });
    }
    if (
      argv.includes('secret') &&
      argv.includes('vibecarbon-app-secrets') &&
      argv.includes('jsonpath={.data.SITE_URL}')
    ) {
      return cluster.siteUrl === null ? '' : Buffer.from(cluster.siteUrl).toString('base64');
    }
    return undefined;
  };
}
