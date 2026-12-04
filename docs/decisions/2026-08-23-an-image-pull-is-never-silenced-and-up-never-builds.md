# 2026-08-23: An image pull is never silenced, and `up` never builds implicitly

The compose-ha pre-pull became one loud pull that leaves out the local-only app
image.

**Why:** the pull had been silenced four layers deep. Unsilenced, it failed in
11.5 s on "pull access denied" for the app image, and one hard failure aborts
every sibling pull. Green runs had been winning a bandwidth race.

**Do not undo:** this came back twice (#278, #282) when a new service used the
local image. Any service on the local-only image must be left out of pulls.
