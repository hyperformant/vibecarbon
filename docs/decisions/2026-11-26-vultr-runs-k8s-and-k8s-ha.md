# 2026-11-26: Vultr runs k8s and k8s-ha (#593)

Vultr runs `k8s` and `k8s-ha` with the lifecycle the other providers have:
a Pulumi program (`src/lib/iac/programs/vultr-k8s.js`), boot scripts
(`carbon/cloud-init/k3s/vultr-*.sh`) and vultr-csi v0.19.1. This entry holds
the choices made while it was built that are easy to reverse by accident.

**Why each one:**

- **One VPC per cluster, one VPC per server.** A `/24` inside `10.128.0.0/10`,
  picked from the cluster name's hash as DigitalOcean's is, so an HA pair's two
  VPCs never overlap and both stay clear of k3s's ranges. It is `vultr.Vpc`,
  not the deprecated `Vpc2`, and each server joins exactly one: the provider
  leaves a server's VPC address blank when both kinds are attached.
- **The program admits the VPC subnet itself** (TCP and UDP `1:65535`, ICMP).
  Vultr's docs do not say whether a firewall group filters VPC traffic, and
  the rules are right either way.
- **The private interface is found through metadata.** The boot script reads
  the private address by `network-type` and takes the kernel interface that
  holds it (`_vultr-metadata.sh`), never by position or name. Flannel is
  pinned to that interface and keeps its default backend, vxlan; only Hetzner
  runs WireGuard-native flannel.
- **UFW is turned off before k3s installs.** Vultr's Ubuntu image boots with
  UFW active. Left on, it drops the API on 6443, the kubelet on 10250, flannel
  on 8472/udp and ingress, so the first worker never joins.
  `_host-firewall-off.sh` runs on every Vultr role and stops the boot if it
  fails.
- **Each firewall rule has one writer.** Vultr rules are separate resources
  with their own ids, so a REST rewrite of a rule the program declared left
  Pulumi holding ids that no longer existed. The program declares only 80, 443
  and the VPC rules. REST writes 22, 6443 and the HA rules right after the up
  (`OPERATOR_RULES_AFTER_UP`; #672 later gave the compose tiers the same
  shape). That write creates before it deletes, keyed on `vultrRuleKey`, so
  the group is never empty, and it deletes only rules its caller's read held,
  so a rule another writer added meanwhile survives.
- **A partial listing is refused.** `findFirewallByName` reports
  `rulesComplete`, and `applyOperatorCidrs` and `buildReplicationFirewallRules`
  refuse a rule list that was not read whole. Ranges are compared through
  `canonicalCidr` (`src/lib/cidr.js`).
- **Volumes are NVMe, at least 10 GB.** The StorageClass is
  `vultr-block-storage-carbon8`. Vultr's NVMe volumes start at 10 GB and
  vultr-csi passes a claim's size through unrounded, so a 1Gi or 5Gi claim
  failed; `K8S_MIN_VOLUME_GI = 10` raises every smaller request when the
  manifests are rendered. `sjc` sells only HDD block storage, so it cannot run
  k8s (`K8S_UNSUPPORTED_REGIONS`).
- **The master applies the snapshot CRDs first.** The driver's manifest holds
  two VolumeSnapshotClasses and k3s ships no snapshot CRDs, so without them
  its apply fails. external-snapshotter v8.4.0's three CRDs go in before the
  driver; no snapshot controller runs.
- **Destroy deletes a CSI volume only by its captured id**
  (`ORPHAN_VOLUME_REGION_GUESS = false`). Vultr block volumes carry no tags,
  so a region-wide guess could delete another cluster's volume.
- **The driver container stays on Docker Hub.** Only the registry.k8s.io
  sidecars are mirrored, as for Linode's driver.
- **The API key must admit the cluster's nodes.** The CSI driver and the
  autoscaler call Vultr's API from the nodes, so a key with Access Control set
  has to list their addresses (`docs/security.md`).

**Replaced since:** the reserved IP this shipped with, and its label rule,
went the next day
([no reserved IP](2026-11-27-vultr-k8s-clusters-point-dns-at-the-master-with-no-reserved.md)).
Resizing a worker in place gave way to replacing it
([#753](2026-12-06-vultr-scale-replaces-each-worker-instead-of-resizing-it.md)).

**Do not undo:** declaring 22 or 6443 in the Vultr program "to match the
others" (two writers, stranded rule ids); removing the UFW include (the
cluster never forms); lowering the volume floor (the claim is refused).

**Guard:** `tests/unit/deploy/host-firewall-off.test.ts`,
`tests/unit/deploy/k8s-operator-rules-after-up.test.ts`,
`tests/unit/providers/vultr-set-firewall-rules.test.ts`,
`tests/unit/deploy/k8s-volume-floor.test.ts`,
`tests/unit/deploy/vultr-k8s-region-gate.test.ts`,
`tests/unit/deploy/vultr-metadata.test.ts`.
