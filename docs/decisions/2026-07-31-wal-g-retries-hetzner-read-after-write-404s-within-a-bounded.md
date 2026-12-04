# 2026-07-31: wal-g retries Hetzner read-after-write 404s within a bounded budget

`wal-g backup-fetch` and `backup-push` retry, for about 30 s, a failure that
matches a narrow "object storage says 404" signature (`NoSuchBucket`,
`NoSuchKey`, `status code: 404`, and wal-g's own `object '…' not found in
storage`), then rethrow the original error
(`src/lib/deploy/walg-staleness.js`). Everything else fails on the first
attempt. This predates the first public commit (2026-08-22).

**Why:** Hetzner Object Storage frontends do not share a consistent view at
once, so a read right after a write can 404 the bucket or an object that
exists. The 2026-07-31 matrix showed four spellings of it, all on
`nbg1-prod1-ceph5`; in one, a compose scale's restore on the new server
failed `NoSuchBucket` seconds after the old server's push succeeded, killing
the scale mid-migration. On 2026-08-06 the same class escaped the pattern as
wal-g's own wording (`failed to fetch files metadata: object
'base_…/files_metadata.json' not found in storage`), and the scale died on
attempt 1. Retrying is safe: the restore script clears PGDATA before every
fetch, and a push writes its sentinel last, so a failed push leaves nothing
selectable. Its sentinel-less orphan made `wal-g delete` fail on every
attempt (2026-08-30), so the backup scripts run `wal-g delete garbage BACKUPS
--confirm` first (6e107858).

**Do not undo:** do not widen the pattern to 403 or InvalidAccessKeyId (still
wrong on attempt 5) or to `no backups found` (the LIST reached the bucket).
Do not drop the budget: a missing bucket is a real answer for a mistyped
S3_BACKUP_BUCKET, which must still fail, only about 30 s later.

**Guard:** `tests/unit/deploy/walg-staleness-retry.test.ts`,
`tests/unit/deploy/walg-retention-orphan-sweep.test.ts`.
