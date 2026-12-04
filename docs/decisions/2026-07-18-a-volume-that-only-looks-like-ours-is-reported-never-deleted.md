# 2026-07-18: A volume that only looks like ours is reported, never deleted

A k8s destroy deletes a CSI volume only when it is proven to be this
environment's: its id was captured from the cluster's PersistentVolumes or
from its servers' attachments, or it carries the exact
`kubernetes.io/cluster=<clusterName>` label. A heuristic match (a
`pvc-<uuid>` name in one of the cluster's regions, a `project=<projectName>`
label, which every environment of the project stamps, or a `vibecarbon`
pvc-namespace label) is deferred and named in the destroy summary when the
capture was complete (`identityComplete`), when a server we do not own still
runs in that region (`foreignRegions`), or on a provider whose CSI volumes
carry no tags (`ORPHAN_VOLUME_REGION_GUESS` false: Vultr, Scaleway). The
operator deletes a deferred volume in the provider's console; no later
command collects it, because nothing later can prove whose it is.

**Why:** a concurrent CI matrix's destroy deleted another live rig's volumes
while they were detached mid-reseed, because "unattached `pvc-*`" was its only
signal. A parallel rig, a second environment or a customer's own cluster in
the same region matches every heuristic. The RCA predates the first public
commit and is not in this repository.

**Do not undo:** do not delete on a heuristic match to save the operator a
console step.
