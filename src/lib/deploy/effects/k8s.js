/**
 * k8s (single-cluster) deploy effect registry. `deployK3s` (../k8s/k3s.js) is
 * one internally state-gated pipeline that k8s-ha runs twice in parallel with
 * per-cluster isolation, so it stays ONE effect wrapping deployK3s as a black
 * box (perf span `deploy.k3s.full`); splitting it would make the two clusters
 * collide on one ctx.
 *
 * ctx inputs: `options`, the deploymentConfig deployK3s consumes, passed
 * through unchanged; `k8sDns`, the record writer (k8s/dns-record.js
 * createK8sDnsWriter). Filled in: `primaryResult`, deployK3s's return
 * { masterIp, floatingIp?, dbIp, dbPrivateIp, workerIps, networkId,
 * kubeconfig, sshKeyPath, imageTag, tlsRestoredAt? }, the cluster serving the
 * domain (no floatingIp on DigitalOcean or Vultr).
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
