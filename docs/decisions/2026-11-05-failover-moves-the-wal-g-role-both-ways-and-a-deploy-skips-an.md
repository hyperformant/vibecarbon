# 2026-11-05: Failover moves the wal-g role both ways, and a deploy skips an unchanged role's exec (#309, #343)

The wal-g role (`primary` archives, `standby` no-ops) is set at deploy and
moved by failover without a redeploy (`src/lib/deploy/walg-role.js`).
Failover arms the promoted node before pg_promote, while still in recovery,
then proves it with the backup audit in `requirePrimary` mode; it demotes the
old primary best-effort. On k8s a deploy skips the role exec when the intent
ConfigMap and its live record (DB_ROLE_LIVE_KEY) both name the role.

**Why:** before the role moved, a promoted node kept `standby` and archived
nothing until the next deploy: a total backup outage on the only live copy,
right after a failover. An old primary left on `primary` would push WAL into
the prefix the new primary writes: two writers in one backup stream. It is
demoted best-effort because an unreachable old primary is the usual reason to
fail over. The k8s role write is a `kubectl exec` into the db, which hung
(30 s, 2 of 11 first warm deploys, cause unknown) and failed deploys whose
site stayed healthy.

**Do not undo:** the intent alone proves nothing (it is written first, the
exec can fail after it); only a deploy sets the record, after its read-back,
and every intent apply blanks it. The record survives restarts because the
kubelet resolves the intent for each new container and db-guard.sh writes it
to the file before postgres starts; a record tied to one container would not
survive the cold deploy's reseed restart, right where the exec hung. Do not
mount the ConfigMap as the role: the kubelet projects a change a minute or two
later, and failover must arm and demote at once.
