/**
 * Remote container/pod health for `vibecarbon status`.
 *
 * Every deployed server (compose) or cluster master (k8s) gets a table built
 * from the platform's own verdicts — `docker ps -a` status strings or pod
 * container statuses — mapped onto the same row shape the local Docker block
 * uses, so "exited", "CrashLoopBackOff" and "starting" read the same
 * everywhere. Collection is over SSH (the deployed app's internal services
 * endpoint needs a super_admin browser session the CLI does not have),
 * best-effort and hard-bounded per server: a server that cannot be read
 * yields a row that says why (`error`, no rows), never a thrown check and
 * never an unhealthy verdict.
 *
 * One read per server: compose is one `docker ps -a`; a k8s cluster is the
 * run's one cluster snapshot (cluster-snapshot.js), shared with the backup
 * and replication rows.
 */

import { existsSync as fsExistsSync } from 'node:fs';
import { resolvePrimary } from '../cli/resolve-primary.js';
import { tierOrNull } from '../deploy/tier-registry.js';
import {
  ADDON_STATUS_READ_CMD,
  backgroundAddons,
  resolveAddonStates,
} from '../services/addon-start.js';
import { enabledAddonNames } from '../services/standby-policy.js';
import {
  sshKeyPathFor as defaultGetKey,
  sshKubectl as defaultKubectl,
  sshRun as defaultSsh,
} from '../ssh.js';
import { createClusterSnapshots, describeSshError, withTimeout } from './cluster-snapshot.js';
import { containerStatusRows } from './container-rows.js';

const APP_NAMESPACE = 'vibecarbon';

/**
 * Pick the primary and standby entries of an HA `servers[]`.
 *
 * The primary is whatever resolvePrimary names (k8s-ha: `ha.primary.masterIp`;
 * compose-ha: the `role: 'primary'` entry), so this block can never disagree
 * with backup, restore or failover about which node is live. The standby is
 * the `ha.standby.masterIp` entry, else the `role: 'standby'` one. No
 * name or position fallback: with the primary resolved from recorded roles, a
 * standby that carries neither an address nor a role is unknown, and guessing
 * one is how a status row ends up reporting the retired node. The
 * returned entries keep their own `name`, so the Servers block can still find
 * its rollup by name.
 *
 * @param {object} envConfig
 * @returns {object[]} `[primary, standby]`, minus any side that could not be resolved
 */
function pickHaPair(envConfig, env) {
  const servers = envConfig.servers || [];
  const primaryIp = resolvePrimary(envConfig, { env })?.ip;
  const standbyIp = envConfig.ha?.standby?.masterIp;
  const primary = servers.find((s) => s.ip === primaryIp);
  const standby =
    (standbyIp && servers.find((s) => s.ip === standbyIp)) ||
    servers.find((s) => s.role === 'standby');
  return [primary, standby].filter(Boolean);
}

/**
 * Which servers to query, and how, for one environment.
 *
 * compose → its single server; compose-ha → primary + standby; kubernetes →
 * the master (workers and the dedicated database node are nodes, not stacks —
 * their pods show up in the cluster table); kubernetes-ha → the primary and
 * standby cluster masters.
 *
 * @param {{deployMode?: string, servers?: Array<{name?: string, ip?: string, role?: string}>, ha?: {primary?: {masterIp?: string}, standby?: {masterIp?: string}}}} envConfig
 * @returns {Array<{serverName: string, ip: string, kind: 'compose'|'k8s'}>}
 */
export function planContainerTargets(envConfig, { env } = {}) {
  const servers = envConfig?.servers || [];
  if (servers.length === 0) return [];
  // The recorded shape, read through the tier registry: k8s-ha is
  // `kubernetes` plus `ha.enabled`, and a record with no mode is compose.
  const tier = envConfig.deployMode ? tierOrNull(envConfig) : 'compose';
  const target = (s, kind) => ({ serverName: s.name || s.ip || '', ip: s.ip || '', kind });

  if (tier === 'compose') return [target(resolvePrimary(envConfig, { env }) ?? {}, 'compose')];
  if (tier === 'compose-ha') return pickHaPair(envConfig, env).map((s) => target(s, 'compose'));
  if (tier === 'k8s-ha') return pickHaPair(envConfig, env).map((s) => target(s, 'k8s'));
  // kubernetes: the control plane, which resolvePrimary names (the master
  // entry, or the only server for configs that never recorded roles).
  return [target(resolvePrimary(envConfig, { env }) ?? {}, 'k8s')];
}

// Waiting reasons a pod passes through on its way up (not a retry
// classifier: nothing here decides to retry anything). They are the pod
// still rolling, so they read `starting` (retried by the e2e verify-status
// poll) rather than a verdict. Back-offs (CrashLoopBackOff,
// ImagePullBackOff) and config errors are verdicts and stay unhealthy.
const STARTUP_WAITING_REASONS = new Set(['ContainerCreating', 'PodInitializing', 'ErrImagePull']);

/**
 * Pod → row health, from phase + container statuses.
 *
 * @param {object} pod a `kubectl get pods -o json` item
 * @returns {{health: string, label: string, detail: string}}
 */
export function classifyPod(pod) {
  const phase = pod?.status?.phase || 'Unknown';
  const statuses = pod?.status?.containerStatuses || [];
  // Terminal phases first: a Succeeded one-shot can keep a stale waiting
  // status on a sidecar, and that must not turn a finished job red.
  if (phase === 'Succeeded') return { health: 'done', label: 'done', detail: '' };
  if (phase === 'Failed') {
    const terminated = statuses.find((cs) => cs.state?.terminated?.reason);
    return {
      health: 'unhealthy',
      label: 'failed',
      detail: terminated?.state.terminated.reason || '',
    };
  }
  const waiting = statuses.find((cs) => cs.state?.waiting?.reason);
  if (waiting) {
    const reason = waiting.state.waiting.reason;
    const restarts = statuses.reduce((n, cs) => n + (cs.restartCount || 0), 0);
    return {
      health: STARTUP_WAITING_REASONS.has(reason) ? 'starting' : 'unhealthy',
      label: reason,
      detail: restarts > 0 ? `restarts ${restarts}` : '',
    };
  }
  if (phase === 'Pending') {
    const sched = (pod.status?.conditions || []).find(
      (cd) => cd.type === 'PodScheduled' && cd.status === 'False',
    );
    return { health: 'starting', label: 'pending', detail: sched?.message || '' };
  }
  if (phase === 'Running') {
    const ready = statuses.filter((cs) => cs.ready).length;
    if (statuses.length > 0 && ready === statuses.length)
      return { health: 'healthy', label: 'healthy', detail: '' };
    return { health: 'starting', label: 'starting', detail: `ready ${ready}/${statuses.length}` };
  }
  return { health: 'unknown', label: 'unknown', detail: '' };
}

// Kubernetes encodes the pod-template hash with a vowel-free alphabet
// (rand.SafeEncodeString), not hex — so prefer the exact label and fall
// back to that alphabet when the label is missing.
const POD_TEMPLATE_HASH_RE = /-[bcdfghjklmnpqrstvwxz0-9]{5,10}$/;

/**
 * Name a pod by its controller: Deployment pods drop the ReplicaSet hash
 * (`app-7d9f8b5c6-abcde` → `app`), StatefulSet pods keep their ordinal
 * (`db-0`), everything else is the pod name.
 *
 * @param {object} pod
 * @returns {string}
 */
export function podDisplayName(pod) {
  const name = pod?.metadata?.name || '';
  const owner = pod?.metadata?.ownerReferences?.[0];
  if (owner?.kind !== 'ReplicaSet') return name;
  const hash = pod?.metadata?.labels?.['pod-template-hash'];
  if (hash && owner.name.endsWith(`-${hash}`)) {
    return owner.name.slice(0, -(hash.length + 1));
  }
  return owner.name.replace(POD_TEMPLATE_HASH_RE, '');
}

/**
 * Split the cluster's pods (every namespace) into app rows (vibecarbon
 * namespace) and per-namespace rollups for everything else. A rollup keeps `healthy` and
 * `total` and names each pod that is not healthy, by workload, with the reason
 * classifyPod worked out (`unhealthy: [{name, reason, detail, health}]`).
 *
 * @param {{items?: object[]}} podsJson
 * @returns {{app: Array<{name: string, container: string, health: string, label: string, detail: string, latencyMs: number}>, platform: Record<string, {healthy: number, total: number, unhealthy: Array<{name: string, reason: string, detail: string, health: string}>}>}}
 */
export function rowsFromPods(podsJson) {
  const app = [];
  const platform = {};
  for (const pod of podsJson?.items || []) {
    const ns = pod?.metadata?.namespace || '';
    const verdict = classifyPod(pod);
    if (ns === APP_NAMESPACE) {
      const name = podDisplayName(pod);
      app.push({ name, container: name, ...verdict, latencyMs: 0 });
      continue;
    }
    if (verdict.health === 'done') continue;
    if (!platform[ns]) {
      platform[ns] = { healthy: 0, total: 0, unhealthy: [] };
    }
    const bucket = platform[ns];
    bucket.total += 1;
    if (verdict.health === 'healthy') bucket.healthy += 1;
    else {
      // Name what is short, so "kube-system 6/7" says which pod and why.
      bucket.unhealthy.push({
        name: podDisplayName(pod),
        reason: verdict.label,
        detail: verdict.detail,
        health: verdict.health,
      });
    }
  }
  for (const bucket of Object.values(platform))
    bucket.unhealthy.sort((a, b) => a.name.localeCompare(b.name));
  app.sort((a, b) => a.name.localeCompare(b.name));
  return { app, platform };
}

/**
 * @param {{items?: object[]}} nodesJson the cluster's nodes
 * @returns {{ready: number, total: number}}
 */
export function nodeReadiness(nodesJson) {
  const items = nodesJson?.items || [];
  const ready = items.filter((n) =>
    (n?.status?.conditions || []).some((cd) => cd.type === 'Ready' && cd.status === 'True'),
  ).length;
  return { ready, total: items.length };
}
// re-exported so Task 3 can build compose rows without a second import site

function dockerPsArgv(projectName) {
  return [
    'docker',
    'ps',
    '-a',
    '--filter',
    `name=^${projectName}-`,
    '--format',
    '{{.Names}}\t{{.State}}\t{{.Status}}',
  ];
}

/**
 * The background add-ons' states on one compose server: the job's status file
 * when it names the env's last attempt (deploy, scale or failover:
 * envConfig.lastAttemptId), else the add-ons' own
 * containers (resolveAddonStates). A promoted node that never ran the job, or
 * a file left from before a failback, is read from the containers.
 */
async function collectAddons(target, projectName, keyPath, deps, expected, rows, attemptId) {
  let text = '';
  try {
    text = await withTimeout(
      deps.sshRun(target.ip, keyPath, ['sh', '-c', ADDON_STATUS_READ_CMD(projectName)], {
        silent: true,
        timeout: deps.timeoutMs,
        transportRetry: false,
      }),
      deps.timeoutMs,
    );
  } catch {
    // Unreadable: the containers decide.
  }
  const containers = new Map(rows.map((r) => [r.container, r]));
  return resolveAddonStates({ text, expected, attemptId, containers });
}

async function collectCompose(
  target,
  projectName,
  keyPath,
  deps,
  expectedAddons = [],
  attemptId = null,
) {
  const argv = dockerPsArgv(projectName);
  const listing = await withTimeout(
    deps.sshRun(target.ip, keyPath, argv, {
      silent: true,
      timeout: deps.timeoutMs,
      transportRetry: false,
    }),
    deps.timeoutMs,
  );
  const rows = containerStatusRows(listing, projectName);
  // A compose-ha standby runs its add-ons in its whole-stack up (no job): only
  // the role primary (or the single server) has a status file to read.
  if (expectedAddons.length) {
    const addons = await collectAddons(
      target,
      projectName,
      keyPath,
      deps,
      expectedAddons,
      rows,
      attemptId,
    );
    return { kind: 'compose', ip: target.ip, rows, addons };
  }
  return { kind: 'compose', ip: target.ip, rows };
}

async function collectK8s(target, deps) {
  const snapshot = await deps.snapshots.get(target.ip);
  const { app, platform } = rowsFromPods({ items: snapshot.pods });
  return {
    kind: 'k8s',
    ip: target.ip,
    rows: app,
    platform,
    nodes: nodeReadiness({ items: snapshot.nodes }),
  };
}

/**
 * Per-server container/pod tables for one environment. Best-effort and
 * bounded: every server resolves to a `ServerContainers`, with `error` set
 * instead of rows when it could not be read (unreadable, not unhealthy).
 * Null when there is nothing to query (no servers, no project name).
 *
 * @param {string} envName
 * @param {object} envConfig
 * @param {string|undefined} projectName
 * @param {{sshRun?: typeof defaultSsh, sshKubectl?: typeof defaultKubectl, sshKeyPathFor?: typeof defaultGetKey, existsSync?: typeof fsExistsSync, timeoutMs?: number, snapshots?: ReturnType<typeof createClusterSnapshots>}} [deps]
 *   `snapshots`: the run's cluster snapshots, shared with the other rows; one of its own otherwise
 * @returns {Promise<Record<string, {kind: 'compose'|'k8s', ip: string, rows: object[], platform?: object, nodes?: object, error?: string}>|null>}
 */
export async function checkRemoteContainers(envName, envConfig, projectName, deps = {}) {
  const d = {
    sshRun: deps.sshRun || defaultSsh,
    sshKubectl: deps.sshKubectl || defaultKubectl,
    sshKeyPathFor: deps.sshKeyPathFor || defaultGetKey,
    existsSync: deps.existsSync || fsExistsSync,
    timeoutMs: deps.timeoutMs ?? 10_000,
  };
  d.snapshots = deps.snapshots ?? createClusterSnapshots(envName, d);
  if (!projectName) return null;
  const targets = planContainerTargets(envConfig, { env: envName });
  if (targets.length === 0) return null;

  const keyPath = d.sshKeyPathFor(envName);
  const haveKey = !!keyPath && d.existsSync(keyPath);
  // The add-ons this env starts in the background, whose states the job records.
  const expectedAddons = backgroundAddons(enabledAddonNames(envConfig)).map((a) => ({
    name: a.name,
    services: a.services,
  }));
  // The status file is current only for the env's last attempt (deploy, scale
  // or failover), by id.
  const attemptId = envConfig.lastAttemptId ?? null;

  const results = await Promise.all(
    targets.map(async (t) => {
      const empty = (error) => [t.serverName, { kind: t.kind, ip: t.ip, rows: [], error }];
      if (!t.ip) return empty('no ip recorded');
      if (!haveKey) return empty('no ssh key');
      try {
        const value =
          t.kind === 'k8s'
            ? await collectK8s(t, d)
            : await collectCompose(
                t,
                projectName,
                keyPath,
                d,
                // planContainerTargets lists a compose-ha pair primary first.
                tierOrNull(envConfig) === 'compose-ha' && t !== targets[0] ? [] : expectedAddons,
                attemptId,
              );
        return [t.serverName, value];
      } catch (err) {
        return empty(describeSshError(err));
      }
    }),
  );
  // Keyed by `name || ip` (planContainerTargets). Every config writer sets
  // `name`, and a server with no ip is reported before we get here, so keys
  // are distinct in practice; two name-less, ip-less entries would collapse
  // to one row.
  return Object.fromEntries(results);
}
