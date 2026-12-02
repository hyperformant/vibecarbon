/**
 * k8s (single-cluster) deploy effect registry.
 *
 * The single-cluster k3s deploy is orchestrated by `deployK3s` in ../k8s/k3s.js
 * — a cohesive, internally state-gated pipeline (preflight → Pulumi up →
 * wait-ready → kubeconfig → build → applyK3sManifests, which delivers) that k8s-ha
 * REUSES VERBATIM, running two copies in parallel with per-cluster
 * state/tracker/perfPrefix isolation. Cracking deployK3s into separate effects
 * would break that parallel isolation (two clusters would collide on one shared
 * ctx) and risk behaviour drift on a heavily-hardened path, so — per the Task 5
 * brief's "wrap the existing function rather than inlining it" — the
 * single-cluster deploy is expressed as ONE effect that wraps deployK3s as a
 * black box, preserving its `deploy.k3s.full` perf span (relocated verbatim
 * from the orchestrator's former TIER_DEPLOYERS.k8s entry). The shared
 * per-cluster block that k8s-ha reuses ×2 IS this deployK3s call.
 *
 * ── ctx contract ──
 *   Inputs (set by the orchestrator before runPlan):
 *     options = the deploymentConfig object deployK3s consumes (projectName,
 *               environment, region, master/database/worker server types,
 *               min/maxWorkers, apiToken, s3Config, state, tracker, domain,
 *               restore, dnsProvider, dnsToken, backupTarget, …)
 *               — passed through UNCHANGED so deployK3s receives byte-for-byte
 *               the same options object it got from the former dispatch table.
 *     k8sDns  = the domain's record writer (k8s/dns-record.js createK8sDnsWriter),
 *               whose onInfraReady is in options
 *   Filled in by the effect:
 *     primaryResult = deployK3s's return { masterIp, floatingIp?, dbIp,
 *                     dbPrivateIp, workerIps, networkId, kubeconfig,
 *                     sshKeyPath, imageTag, tlsRestoredAt? }: the cluster
 *                     serving the domain, as k8s-ha's role primary is, so the
 *                     shared gates read one name (no floatingIp on
 *                     DigitalOcean or Vultr, K8S_FLOATING_IP).
 */
import { perfAsync } from '../../perf.js';

/** Provision + deploy a single k3s cluster (wraps deployK3s as a black box). */
async function k8sDeployCluster(ctx) {
  const { deployK3s } = await import('../k8s/k3s.js');
  ctx.primaryResult = await perfAsync('deploy.k3s.full', () => deployK3s(ctx.options));
}

/**
 * The DNS barrier before the public probe. The dnsWarmupPromise (deploy
 * start) pointed the records at 0.0.0.0, and the probe needs them at the
 * cluster's real address, or it resolves to 0.0.0.0 and times out. The write
 * started at infra-ready: finish() awaits it (a refusal fails the deploy
 * here) and is then a gated no-op, writing only when nothing did or the IP
 * moved: the cluster's ingress IP (clusterIngressIp), its floating IP or on
 * DigitalOcean its master's own address, so a master this run replaced has
 * its record at the new address before the probe. Local-first k3s manages
 * DNS records here rather than via Flux annotations + external-dns.
 */
async function k8sUpdateDns(ctx) {
  await ctx.k8sDns.finish(ctx.primaryResult);
}

export const K8S_EFFECTS = { k8sDeployCluster, k8sUpdateDns };
