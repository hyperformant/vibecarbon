/**
 * The address a k8s cluster's domain records point at.
 *
 * The floating IP (`floatingIp`) on Hetzner, Linode and Scaleway; the
 * master's own public IPv4 on DigitalOcean and Vultr (`K8S_FLOATING_IP =
 * false`), where a reserved IP bought nothing and broke assign or destroy.
 * One definition for the DNS writers, the `ingressIp` save, failover's flip
 * and the summary. Keep `ingressIp` apart from `floatingIp`: destroy releases
 * `floatingIp` by address and must never get a droplet's own IP.
 * Why: docs/decisions/2026-11-27-vultr-k8s-clusters-point-dns-at-the-master-with-no-reserved.md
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
