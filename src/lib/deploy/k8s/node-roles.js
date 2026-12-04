/**
 * Which cluster nodes are workers: by label, never by name.
 *
 * A node's name is not ours to keep: Linode cuts a long label and adds a
 * hash (squeezeLinodeInstanceLabel), and autoscaler workers are named
 * `<cluster>-ca-<random>`, so a `-worker-` name match misses workers.
 * The k3s server carries node-role.kubernetes.io/control-plane (set by k3s);
 * the database node carries dedicated=db (set by its agent at join,
 * AGENT_ROLES in src/lib/iac/cloud-init.js, and required by the db
 * StatefulSet). Every other node is a worker.
 *
 * tests/unit/deploy/node-roles-census.test.ts keeps every worker lookup on
 * this selector.
 */
export const WORKER_NODE_SELECTOR = '!node-role.kubernetes.io/control-plane,dedicated!=db';

/**
 * WORKER_NODE_SELECTOR for a node already read (`kubectl get nodes -o json`).
 *
 * @param {Record<string, string> | undefined} labels the node's metadata.labels
 * @returns {boolean}
 */
export function isWorkerNode(labels) {
  const l = labels ?? {};
  return !('node-role.kubernetes.io/control-plane' in l) && l.dedicated !== 'db';
}
