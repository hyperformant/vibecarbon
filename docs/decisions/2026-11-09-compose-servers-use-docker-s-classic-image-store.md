# 2026-11-09: Compose servers use Docker's classic image store (#415)

**Why:** Docker 29's default store makes one attempt per layer. Only the
classic store retries a failed layer download. Seven first pulls on fresh
servers had died mid-layer.

**Do not undo:** the cause of those resets was found later
([flow labels](2026-11-14-a-stable-ipv6-flow-label-stops-pull-resets.md)),
but this is still the only retry on a compose pull. A server made before this
keeps its store, because switching hides every image it holds.

**Guard:** `tests/unit/iac/docker-daemon-config-census.test.ts`.
