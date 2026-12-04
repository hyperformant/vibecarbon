# 2026-10-31: Backups and restores prove themselves (#237)

Restore stages the backup beside the live data and keeps the original until
the restored database passes a write check. Each database lineage has its own
archive folder. Every promotion ends with a fresh base backup.

**Do not undo:** never delete data before the restore point is proven to
exist. A skipped backup is not a success. WAL archiving holds a segment when
the bucket fails; it does not drop it.
