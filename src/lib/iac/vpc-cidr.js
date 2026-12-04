/**
 * Deterministic per-cluster VPC range inside 10.128.0.0/10, from an FNV-1a
 * hash of the cluster name: a /20 on DigitalOcean, a /24 on Vultr.
 * Derived because DigitalOcean rejects a range used anywhere in the account,
 * and Vultr keeps an HA pair's VPCs apart the same way. The space avoids k3s
 * pods 10.42/16 and services 10.43/16, WireGuard 10.99.0.0/30, DigitalOcean's
 * default VPCs (10.100 to 10.126) and the old fixed 10.10.0.0/20. A hash so
 * every rerun for a cluster gets the same range (else Pulumi replaces the
 * VPC); a collision fails loudly at the VPC create.
 * Why: docs/decisions/2026-08-27-k8s-ha-on-digitalocean.md
 *
 * @param {string} clusterName - `${projectName}-${environment}` (stack env)
 * @param {20 | 24} [maskBits] - 20 (default, DigitalOcean) or 24 (Vultr)
 * @returns {string} e.g. "10.153.64.0/20" or "10.153.64.0/24"
 */
export function vpcCidrForCluster(clusterName, maskBits = 20) {
  let h = 0x811c9dc5;
  for (let i = 0; i < clusterName.length; i++) {
    h ^= clusterName.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  if (maskBits === 24) {
    const idx = h % 16384; // 16384 /24 blocks in 10.128.0.0/10
    return `10.${128 + (idx >> 8)}.${idx & 255}.0/24`;
  }
  if (maskBits !== 20) {
    throw new Error(`vpcCidrForCluster: maskBits must be 20 or 24, got ${maskBits}`);
  }
  const idx = h % 1024; // 1024 /20 blocks in 10.128.0.0/10
  const secondOctet = 128 + (idx >> 4); // 128..191
  const thirdOctet = (idx & 15) * 16; // 0,16,...,240
  return `10.${secondOctet}.${thirdOctet}.0/20`;
}
