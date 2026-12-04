# 2026-10-31: Failover acts only on proof (#235)

Promotion needs proof that the target is a caught-up replica. A journal
records each step. A planned failover fences writes first. A returning old
primary fences itself: read-only, no backups.

**Why:** a review found ten ways to promote stale or empty data, or to report
a half-finished failover as done.

**Do not undo:** do not infer "already promoted" from recovery state. Do not
report a failover done before the DNS record reads back. Once a promote is
issued, nothing un-fences on an unclear outcome.
