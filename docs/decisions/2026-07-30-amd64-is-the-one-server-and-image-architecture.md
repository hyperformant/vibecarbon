# 2026-07-30: amd64 is the one server and image architecture

Decided before the first public commit (2026-08-22). Every image the deploy
path builds passes `--platform linux/amd64` (`PLATFORM_BUILD_FLAG` in
`src/lib/deploy/platform.js`), and ARM server types are refused
(`BaseProvider.isArmServerType`, `assertAmd64ServerType`). The one arm64 image
is the db image (`docker/postgres-walg`), built natively on GitHub's arm64
runner only so that local `vibecarbon up` on Apple Silicon runs Postgres
natively; no server pulls its arm64 child. The arm64 child was first published
with the release after that change, so no earlier tag carries one.

**Why:** nothing enforced the architecture. No `--platform` was passed, so the
app image inherited the operator's: an Apple Silicon machine shipped an arm64
image to an amd64 server, and ARM server types were reachable through an
unvalidated `-type`. Multi-architecture support would buy no reach:
DigitalOcean has no ARM instance (31 size slugs, and its CCM and CSI ship
amd64 only); Hetzner's ARM is in 3 of 6 locations (fsn1, hel1, nbg1) and 4
SKUs (cax11 to cax41), all "Cost-Optimized / Limited availability"; every
image the stack depends on publishes amd64.

**Do not undo:** do not drop the platform flag from a build, even a
server-side one: it keeps producing amd64 if a server ever is not. Do not let
a server pull the db image's arm64 child.

**Guard:** `tests/unit/deploy/amd64-only.test.ts`,
`tests/unit/deploy/workflow-platforms.test.ts`.
