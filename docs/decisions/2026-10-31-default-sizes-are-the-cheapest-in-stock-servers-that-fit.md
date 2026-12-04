# 2026-10-31: Default sizes are the cheapest in-stock servers that fit (#242)

Each provider declares candidate types per role. The deploy picks the cheapest
one the live catalog sells that meets a measured memory floor, and records it.

**Do not undo:** a redeploy never resizes, moves or refuses an environment
because prices or stock changed. Recorded choices always win.

The compose floor moved from 4 GB to 2 GB on 2026-12-02 (below).
