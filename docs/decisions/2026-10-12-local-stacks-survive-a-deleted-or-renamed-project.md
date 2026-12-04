# 2026-10-12: Local stacks survive a deleted or renamed project (#168)

Dev containers use `restart: on-failure:5`. `up` pins the compose project name
so a rename keeps its database. `down -orphans` removes leftovers.

**Why:** a deleted project's dev stack crash-looped for three weeks, with more
than 2,000 restarts.

**Accepted cost:** after a reboot you run `vibecarbon up` again. Production
keeps `unless-stopped`.

**Do not undo:** do not send the pinned project name to servers.
