/**
 * The address a k8s cluster's domain records point at.
 *
 * Hetzner, Linode and Scaleway give each cluster a floating (reserved) IP,
 * which the program outputs as `floatingIp`. A DigitalOcean or Vultr cluster
 * has none (`K8S_FLOATING_IP = false`): its records point at the master's own
 * public IPv4, as that provider's compose records do. There a reserved IP
 * never moved: failover flips DNS between the two clusters and a resize keeps
 * the master's address, so it bought nothing. Assigning one on DigitalOcean
 * could fail on an event the API never shows (`422 Droplet already has a
 * pending event`, run 42401297085), and on Vultr, where it was the master's
 * main IP, every `pulumi destroy` failed on it (vultr-k8s.js says why).
 *
 * One definition for every reader: the DNS writers (single k8s,
 * k8s/dns-record.js, and k8s-ha, effects/k8s-ha.js), the success save that
 * records it as `ingressIp`, failover's DNS flip and the completion summary.
 * `ingressIp` is the record's own key, apart from `floatingIp`, which names
 * only a floating or reserved IP the environment holds: destroy releases
 * that one by address, and must never be handed a droplet's own IP. A deploy
 * result or an infra-ready signal carries no `ingressIp`: there the floating
 * IP is the address, then the master's.
 *
 * @param {{ingressIp?: string|null, floatingIp?: string|null, masterIp?: string|null}|null|undefined} cluster
 *   A deploy result, an infra-ready signal, or a persisted record.
 * @returns {string|null}
 */
export function clusterIngressIp(cluster) {
  return cluster?.ingressIp || cluster?.floatingIp || cluster?.masterIp || null;
}

/**
 * The floating IP a cluster's `k3s-infra` result names, or none. The result
 * is the program's own outputs, and a program exports `floatingIp` exactly
 * when its provider's clusters have one (`K8S_FLOATING_IP`;
 * tests/unit/iac/k8s-floating-ip-output-census.test.ts runs each program and
 * holds it to that).
 *
 * @param {{floatingIp?: string|null}|null|undefined} infra - the `k3s-infra` step result
 * @returns {string|undefined}
 */
export function infraFloatingIp(infra) {
  return infra?.floatingIp || undefined;
}
