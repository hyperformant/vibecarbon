# 2026-07-07: A reseed stages its basebackup, uses a temporary slot and probes with a budget

One script builds every standby reseed (`buildStagedBasebackupScript`,
`src/lib/deploy/replication.js`). It runs under `set -e -o pipefail`, stages
pg_basebackup into a separate directory, checks PG_VERSION, and only then
swaps the tree in. pg_basebackup gets no `-S`, so its WAL receiver uses a
temporary slot; the persistent slot is only for streaming after the swap. The
optional reachability probe retries (12 attempts, 10 s apart by default,
each logged) before it reports the primary unreachable. This predates the
first public commit (2026-08-22); the incidents are from live rigs then.

**Why:** a partial pg_basebackup left PGDATA non-empty without PG_VERSION, so
the db entrypoint ran initdb on the next start, failed on "directory exists
but is not empty" and crash-looped. A compose-ha reseed (2026-07-07) with
`-S <persistent slot>` failed "replication slot is active for PID ..."
because the standby's own walreceiver still held it; wal_keep_size (512 MB)
covers the gap until the standby reconnects on the persistent slot. A k8s
deploy (2026-07-06) deleted the primary db pod just before the seed, the
relay lagged pod readiness, and a single-shot probe silently skipped the
whole reseed.

**Do not undo:** do not pg_basebackup straight into PGDATA, do not attach the
basebackup to the persistent slot, and do not cut the probe back to one try.
