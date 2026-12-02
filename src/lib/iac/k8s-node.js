/**
 * What every k8s Pulumi program gives each node it creates: its labels (tags,
 * through encodeLabels, on providers that take a list) and its boot user data.
 */
import * as pulumi from '@pulumi/pulumi';

/** The labels each node role adds to the stack's own. */
const ROLE_LABELS = {
  master: { role: 'master' },
  db: { role: 'db', 'node-pool': 'db-pool' },
  // 'cluster-autoscaler/node': 'static' marks the program's workers apart
  // from the ones the autoscaler creates, which destroy's sweep relies on.
  worker: { role: 'worker', 'node-pool': 'worker-pool', 'cluster-autoscaler/node': 'static' },
};

const USER_DATA = {
  master: 'getK8sMasterUserData',
  worker: 'getK8sWorkerUserData',
  db: 'getK8sDbUserData',
};

/**
 * A k8s node's labels and rendered user data. Every node carries `cluster`,
 * the cluster's name: DigitalOcean's firewall attaches by it, and destroy
 * finds the autoscaler's workers by it.
 * @param {typeof import('../providers/base.js').BaseProvider} Provider
 * @param {{ clusterName: string, labels: Record<string, string>, k3sVersion: string, k3sToken: string }} cluster
 * @param {'master' | 'worker' | 'db'} role
 * @param {Record<string, pulumi.Input<string>>} [vars] the role's own template
 *   vars beyond k3s_version and k3s_token (master_ip, floating_ip, ...).
 *   Outputs among them are awaited.
 * @returns {{ labels: Record<string, string>, userData: pulumi.Output<string> }}
 */
export function k8sNode(Provider, { clusterName, labels, k3sVersion, k3sToken }, role, vars = {}) {
  return {
    labels: { ...labels, ...ROLE_LABELS[role], cluster: clusterName },
    userData: pulumi
      .output(vars)
      .apply((v) =>
        Provider[USER_DATA[role]]({ k3s_version: k3sVersion, k3s_token: k3sToken, ...v }),
      ),
  };
}
