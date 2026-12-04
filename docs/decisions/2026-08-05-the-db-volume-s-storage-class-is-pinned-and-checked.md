# 2026-08-05: The db volume's storage class is pinned and checked before apply

The db StatefulSet's volumeClaimTemplate names `ProviderClass.K8S_STORAGE_CLASS`
(rendered by `renderK8sBase`), and `assertDbStorageClass`
(`src/lib/deploy/k8s/k3s.js`) fails the deploy before `k8s/base` applies when
that StorageClass is missing from the cluster or the PGDATA claim already
exists on another class. The class is also a `k3s-apply` gate input
(`buildK3sApplyInputs`), so a warm or state-resumed redeploy re-applies when
it changes. This predates the first public commit (2026-08-22); the incident
is from a kept rig then.

**Why:** a PVC created with no class gets whichever class the
DefaultStorageClass admission plugin picks at that instant. k3s ships
`local-path` annotated default and Hetzner's `hcloud-volumes` is annotated
the same way; with two defaults the plugin picks the newest. A state-resumed
deploy on the kept k8s-ha rig e4 lost that race and put PGDATA on node-local
disk: no detachable volume, so replication, failover and wal-g restore all
lost their footing silently. The CSI install in the master's cloud-init is a
best-effort loop whose failure is never checked, so a cluster can come up
with only `local-path`; the db PVC then sat Pending for the whole rollout
budget instead of failing by name.

**Do not undo:** do not leave the claim's class to the default. Do not make a
failed StorageClass probe fatal, and do not read an empty listing as "none
exist": every k3s cluster has `local-path`, so an empty list means the probe
came up short. `spec.storageClassName` is immutable, so a claim on the wrong
class cannot be repaired in place.

**Guard:** `tests/unit/deploy/k3s-resumed-deploy-storage-class.test.ts`.
