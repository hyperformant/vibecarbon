/**
 * Single-cluster k8s's domain records (apex + wildcard, setupSimple) at the
 * cluster's ingress IP (clusterIngressIp), gated on {domain, provider, ip} by
 * the `k8s-dns-update` state step. Never built for k8s-ha: writeHaRecords is
 * its one writer, and a setupSimple write would replace its TTL and checks.
 *
 * The write starts from deployK3s's onInfraReady hook so propagation overlaps
 * the image delivery and apply (it once ran 290 s in). update-dns's finish()
 * awaits it, then writes again only when the IP changed or the hook never
 * fired; the gate makes a same-IP write a no-op. Every write first persists
 * its target (`persistOwnedIp`) so destroy owns the record after a failure.
 */
import { hasAutomatedDns } from '../../dns-provider.js';
import { writeApexRecord } from '../dns-result.js';
import { clusterIngressIp } from './ingress-ip.js';

/**
 * @param {{
 *   domain: string|null|undefined,
 *   dnsProvider: string|null|undefined,
 *   dnsToken: string|undefined,
 *   dnsZoneId: string|undefined,
 *   state: import('../state.js').StateTracker,
 *   dnsWarmupPromise: Promise<unknown>,
 *   getDnsProvider: (id: string) => Promise<object>,
 *   persistOwnedIp?: ((target: {ingressIp: string, floatingIp: string|null}) => void)|null,
 * }} o
 */
export function createK8sDnsWriter({
  domain,
  dnsProvider,
  dnsToken,
  dnsZoneId,
  state,
  dnsWarmupPromise,
  getDnsProvider,
  persistOwnedIp = null,
}) {
  const write = async (cluster, progress) => {
    const ip = clusterIngressIp(cluster);
    // On disk before the record points at it: destroy deletes only records
    // whose target it can attribute to this env (planDestroyTargets reads
    // envConfig.ingressIp), so a deploy that fails after this write must
    // already own the IP. The floating IP, where the cluster has one, is
    // recorded with it: destroy's backstop releases that one by address, so
    // it never sees a master's own address. Single k8s only; k8s-ha
    // persists per cluster.
    persistOwnedIp?.({ ingressIp: ip, floatingIp: cluster?.floatingIp || null });
    await writeApexRecord({
      step: 'k8s-dns-update',
      domain,
      dnsProvider,
      ip,
      state,
      dnsWarmupPromise,
      getDnsProvider,
      write: (updateDnsIp) =>
        progress
          ? updateDnsIp(dnsToken, dnsZoneId, domain, ip, progress)
          : updateDnsIp(dnsToken, dnsZoneId, domain, ip),
    });
  };
  let early = null;
  return {
    /** deployK3s's onInfraReady: start the write in the background, once. */
    onInfraReady(infra = {}) {
      if (early || !clusterIngressIp(infra) || !domain || !hasAutomatedDns(dnsProvider)) return;
      // Silent: deployK3s's spinner owns the line, and setupSimple's own
      // spinner (shown when no onProgress is passed) would fight it.
      early = write(infra, { onProgress: () => {} });
      // Awaited (and thrown) by finish(); this only keeps a refusal that lands
      // mid-deploy from being an unhandledRejection before then.
      early.catch(() => {});
    },
    /**
     * The post-deploy barrier (the k8s plan's update-dns step): the early
     * write settled, then the cluster's ingress IP set. `cluster` is
     * deployK3s's result (its `floatingIp` and `masterIp`, clusterIngressIp).
     */
    async finish(cluster) {
      if (early) await early;
      const ip = clusterIngressIp(cluster);
      if (!ip) return;
      // write() either finds the step done for this very IP (its inputs hold
      // it) or completes it for this IP, or throws.
      await write(cluster);
    },
  };
}
