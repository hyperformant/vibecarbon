# 2026-11-02: compose-ha builds once, locally (#301)

**Why:** building on each server cost 117 s. The reason for remote builds was
ARM, which has been excluded since 2026-07-30.
