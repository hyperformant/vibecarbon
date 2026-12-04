# 2026-11-06: Scale waits for kubelets to check in (#363, #427)

**Why:** after a resize the API shows dead nodes as Ready for about 40 s.

**Do not undo:** do not replace the Lease wait with a Ready wait.
