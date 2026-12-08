# 2026-11-26: Scaleway runs k8s and k8s-ha (#595)

Scaleway runs `k8s` and `k8s-ha` with the lifecycle the other providers have:
a Pulumi program (`src/lib/iac/programs/scaleway-k8s.js`), boot scripts
(`carbon/cloud-init/k3s/scaleway-*.sh`) and scaleway-csi v0.3.6. With it every
provider runs `compose`, `k8s` and `k8s-ha`. This entry holds the choices made
while it was built that are easy to reverse by accident.

**Why each one:**

- **A VPC and a Private Network per cluster** (`${clusterName}-network`, a
  `/24` inside `10.128.0.0/10`). Routing is on in every new Scaleway VPC and a
  security group never filters a Private Network interface, so two
  environments in the default VPC would reach each other's kubelet, flannel
  and database ports. The VPC is the isolation, which is why the program
  declares no private-network rules. Default route propagation is pinned off.
- **Private addresses are dynamic.** Every server joins the network and gets
  its address by DHCP; the master's is its first IPv4 inside the subnet, and
  the db and workers wait on it. Scaleway's own guidance is to avoid static
  addresses. Reading the address needs `IPAMReadOnly`; without it the deploy
  stops and says so, instead of booting nodes that cannot join.
- **The boot finds the private interface by MAC and fails closed.** Metadata
  says nothing about that interface and its name can change across reboots, so
  the script finds the one whose MAC starts `02:00:00` and waits up to 180 s
  for it. No interface, no address, an interface that carries the default
  route, or a private address equal to the public one stops the boot. A
  small script run before every k3s start (`vc-flannel-iface`) names the
  interface to flannel again, so a rename across a reboot is harmless.
  Flannel stays on vxlan.
- **The security group is declared in the order REST writes it:** 80 and 443,
  then the replication rule, then 22, then 6443. Scaleway compares the rule
  list in order and every up resets it, so any other order makes each
  `carbon8 access` push look like drift. `setFirewallRules` stays one PUT. It
  leaves out the rows Scaleway marks `editable: false`, and every comparison
  goes through `canonicalScalewayRule` and `canonicalIpRange`, because the API
  returns rules in its own form. A group or rule walk that was not read whole
  throws; it used to read as "no such group", and a rule write could then
  drop 80 and 443.
- **Every node holds its own flexible IP**, attached at create and tagged
  with the project and the environment as two tags, never one joined name.
  Flexible, because a dynamic IP changes on every stop and the db's public
  address is its WireGuard endpoint. One IP holds one server, so nodes are
  replaced delete-first. The master's flexible IP is the cluster's address.
- **The provider id is `scaleway://<server id>`.** No Scaleway cloud
  controller runs, and the CSI driver finds its node from metadata. The cloud
  controller's `instance/<zone>/<uuid>` form would need zone parsing in
  shared code.
- **The CSI driver is a committed render, carried in the master's user data**
  (`carbon/cloud-init/k3s/_scaleway-csi.yaml`, whose header gives the chart,
  its sha256 and the command). scaleway-csi ships only as a Helm chart, and a
  fetch at boot would need a ref that exists before merge and survives a
  squash. Its sidecars are the tags and digests Hetzner's driver already
  runs; the snapshotter is off. The driver container stays on Docker Hub.
- **Volumes:** StorageClass `scaleway-block-carbon8` and
  `K8S_MIN_VOLUME_GI = 5`, the larger of the two minimums Scaleway states (1
  GB in the driver, 5 GB in the console). Destroy deletes a CSI volume only by
  its captured id (`ORPHAN_VOLUME_REGION_GUESS = false`).
- **`deleteServer` deletes only the root volume.** It used to delete every
  volume on the server, so an autoscaler scale-down would have deleted a
  PVC's data with the worker.
- **The autoscaler gets the project id, and refuses when it cannot be safe.**
  `k8sAutoscalerEnv()` names what the in-cluster provider reads besides the
  token (`SCALEWAY_DEFAULT_PROJECT_ID`), and a deploy or scale reads it before
  anything changes. A new worker joins the Private Network before it powers
  on, and a create that fails after the server exists deletes the server and
  names the step. On every provider, a firewall lookup that fails or finds
  nothing refuses the scale-up (`firewall-not-found`) and is never cached: a
  node with no firewall exposes its kubelet and flannel.
- **Every listing stays inside the configured project** (`projectScope`). The
  query asks for the project and the rows are filtered to it as well, so an
  organization-wide key never lets a sweep, the autoscaler or `access` act on
  another project's resource of the same name. `deleteServer` terminates only
  a server it read in that project. The plan scoped the VPC API and missed the
  Instance API; the final review caught it.
- **Destroy deletes by exact identity.** Both network listings are read whole
  before any delete, only objects tagged with our project and environment are
  deleted, a same-name object without the tags is reported as foreign, and an
  attached IP whose holder is not ours is left alone.

**Do not undo:** moving clusters into the default VPC to save a resource (the
VPC is the only isolation); reordering the declared rules; switching nodes to
dynamic IPs; fetching the CSI manifest at boot; dropping the project filter
from a listing because the key "only sees one project".

**Guard:** `tests/unit/iac/scaleway-k8s.test.ts`,
`tests/unit/iac/k8s-firewall-round-trip-census.test.ts`,
`tests/unit/deploy/scaleway-metadata.test.ts`,
`tests/unit/providers/scaleway-firewall-partial-listing.test.ts`,
`tests/unit/providers/scaleway-create-server.test.ts`,
`tests/unit/providers/scaleway-k8s-cleanup.test.ts`,
`tests/unit/deploy/k8s-volume-floor.test.ts`.
