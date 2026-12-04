# 2026-08-25: Each migration file applies in one transaction

**Why:** a production deploy left a migration half applied
(`docs/rca/2026-08-25-migration-drift.md`).

**Do not undo:** no statement that refuses a transaction (such as
`CREATE INDEX CONCURRENTLY`) in a migration.
