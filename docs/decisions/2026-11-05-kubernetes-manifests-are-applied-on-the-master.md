# 2026-11-05: Kubernetes manifests are applied on the master

**Why:** applying from the operator's machine made each provider look slow in
proportion to its distance. Most of the time was round trips.

**Do not undo:** do not move bulk applies back to the operator's side, and do
not patch a field after a client-side apply that names it (the next apply
resets it).
