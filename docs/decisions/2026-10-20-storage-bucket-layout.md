# 2026-10-20: Storage bucket layout (#233, #421)

One uploads bucket per environment, created on first deploy and reused
forever. One state bucket per project. One backups bucket per project and
storage region (the region part came in #421). Destroy is scoped to its
environment.

**Why:** every redeploy and restore used to create a fresh bucket, and a new
Hetzner bucket is unreliable for minutes. The old layout also had data-loss
paths: destroying one environment deleted every environment's uploads.

**Rejected:** one bucket per project with a key prefix per environment (built
first, reworked before merge), and migration code for old bucket names (it
fails closed instead).

**Do not undo:** never create or rotate a bucket on a redeploy or restore. An
environment whose recorded bucket differs from the derived one stops; it never
re-points at an empty bucket.
