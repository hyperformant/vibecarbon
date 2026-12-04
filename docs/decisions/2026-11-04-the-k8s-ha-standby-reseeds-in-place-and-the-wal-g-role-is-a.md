# 2026-11-04: The k8s-ha standby reseeds in place, and the wal-g role is a file (#309)

The standby reseeds inside its running database pod. The wal-g role is one
word in a file outside the data directory, changed with one write and no
restart.

**Why:** every reseed detached and re-attached the database volume four times,
and every failover recreated the database pod to change one variable. A cold
deploy timed out on that churn. Each recurrence of the volume-attach problem
was caused by the project's own detach.

**Do not undo:** do not bring back the helper pod or anything that detaches
the database volume. Only the literal word `primary` arms archiving; anything
else holds WAL and never drops a segment.

**Guard:** `tests/unit/deploy/db-in-pod-stop-census.test.ts`.
