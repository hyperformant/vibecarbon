# 2026-11-06: A stale state lock is cleared only on proof (#366, #384)

**Why:** the first fix cancelled any lock, so a destroy during a live deploy
reported a clean teardown while the deploy kept creating resources.

**Do not undo:** clear a lock only when every holder is a dead process on this
machine, or the lock is more than two hours old.
