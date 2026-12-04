# 2026-11-20: A k8s destroy deletes CSI volumes after the servers (#562)

A k8s destroy no longer releases, detaches or deletes any CSI volume before
`pulumi destroy`. The servers' own deletes detach the volumes, and
`cleanupOrphanedVolumes` deletes the volume ids captured from the cluster's
PersistentVolumes afterwards, inside its existing 90 s wait for the cloud to
clear each attachment. The namespace release (`cleanupClusterPVCs`), the
pre-destroy detach step (`src/lib/destroy/csi-detach.js`) and the DigitalOcean
provider methods only it used are gone. A captured volume whose first delete
fails now joins that re-sweep and is reported if it never goes, where before it
printed one refused line and the destroy reported clean.

**Why:** e2e run 44653733007, DigitalOcean k8s, destroy exited 2 (LEAKED). The
release deleted the db volume at 01:37:19 to 01:37:51. At 01:37:53 the detach
step read every cluster droplet and found the volume gone. About 3 s later the
DigitalOcean Pulumi provider's own read of the db droplet listed it again
(terraform-provider-digitalocean re-reads `volume_ids` before a droplet
delete, detaches each one, and fails the delete on any error), and the detach
got a 404. The orphan sweep then deleted the droplet by API. csi-detach.js
waited for DigitalOcean to agree, and that cannot hold when one endpoint's
answer flips back.

**Do not undo:** do not delete or release a volume before the servers that
list it are destroyed. Any provider whose server delete walks its volumes
meets a volume that no longer exists.

**Guard:** `tests/unit/destroy/csi-volumes-after-servers.test.ts` runs the real
k8s destroy effect against fakes for DigitalOcean, Hetzner and Linode, k8s and
k8s-ha, with one ordered event log. The fake keeps DigitalOcean's stale read.
It requires that nothing touches a volume before every `pulumi destroy` ends,
and that every captured id is deleted after.
