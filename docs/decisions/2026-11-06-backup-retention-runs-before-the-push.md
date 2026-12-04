# 2026-11-06: Backup retention runs before the push (#357)

**Why:** Hetzner can return 404 for an object written seconds earlier, so
retention failed reading the backup it had just made. The read was removed,
not retried.

**Accepted cost:** a run whose push then fails has already pruned expired
backups.
