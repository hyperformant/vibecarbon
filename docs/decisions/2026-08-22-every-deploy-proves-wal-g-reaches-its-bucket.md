# 2026-08-22: Every deploy proves wal-g reaches its bucket

After the stack is up, the deploy runs `wal-g backup-list --json` inside the
db container and reads `pg_stat_archiver`, and fails the deploy when the
answer is wrong (`src/lib/deploy/walg-audit.js`, sibling of the RLS audit).
An empty backup list passes (a new environment has none yet). The archiver
fails only when its most recent event is a failure (`last_failed_time` newer
than `last_archived_time`, compared in SQL). The probe skips when backups are
off (no prefix, or the `s3:///` empty-bucket form) and on a standby; a real
prefix with no credentials, a missing lineage and a missing or unknown role
fail. `requirePrimary: true` (#237, failover) turns the standby skip into a
failure. This predates the first public commit (2026-08-22).

**Why:** the image build proves the binary runs and the deploy checks
`archive_mode=on`, but neither proves the container can reach the bucket.
Three times (a 404'd release URL, a glibc mismatch, a TARGETARCH bug)
everything was green and no backup was recoverable. backup-list runs the whole
chain `archive_command` uses (binary, env, credentials, network, bucket) for
one S3 LIST, with the same env. A historical archiver failure must not fail a
fixed warm redeploy, hence the timestamp comparison. A standby's checks are
vacuous: it is write-guarded, its config is the primary's, and its seed path
is pg_basebackup, gated by verify-streaming.

**Do not undo:** do not force a WAL switch to get a data point (a 16 MiB
segment per deploy for little proof). Do not make `requirePrimary` the
default: a k8s-ha standby whose first-boot seed exits unseeded runs as its own
primary on a standby role during bring-up, until the serial reseed, and only
the caller can tell that from a promoted node with a stale role.

**Guard:** `tests/unit/deploy/walg-audit.test.ts`.
