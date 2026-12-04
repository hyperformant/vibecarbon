# 2026-08-07: A purged state bucket's name is never reused

The derived Pulumi state bucket name embeds the project's
`stateBucketGeneration` (`<base>-pulumi-state-<6 hex>`). A last-environment
`destroy -purge` that deletes the derived bucket, or could not and left it to
delete by hand, rotates the generation, so the next deploy derives a fresh
name. A plain destroy keeps the bucket and the generation. A persisted
`s3.stateBucket` always wins over derivation, so a rotation never moves a live
environment. When the name passes 63 characters the base is clipped, never the
generation suffix.

**Why:** Hetzner Object Storage can acknowledge writes to a bucket that was
just deleted and recreated under the same name, then lose them. On the e4
restore and failover rig the standby's `up` succeeded and its state was gone
from the bucket 45 minutes later: loss, not staleness. A tail clip once ate
the suffix on a long project name (`...-storage-pulumi-stat`).

**Do not undo:** do not recreate a deleted state bucket under its old name,
and do not clip the name from the tail.
