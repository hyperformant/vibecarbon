# 2026-08-30: The in-cluster registry lives on the master's disk, not object storage (#30)

**Why:** Hetzner object storage returned NoSuchBucket to the registry while the
registry itself answered healthy, and every image push died. The registry is a
transport cache and needs no durability.

**Do not undo:** do not put any object storage in the image path.
