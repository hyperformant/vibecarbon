# 2026-12-02: AGENTS.md holds the rules and docs/internals.md the detail; the lint fails on a warning (#663)

AGENTS.md went from 49 KB to 22 KB: the destroy contract, the Node version
sites, the image, mirror and version-channel sections, the hook behavior and
the dotenv grammar moved word for word to `docs/internals.md`, and a rule and
a link stayed behind for each. `pnpm lint` now fails on a Biome warning and
runs `pnpm node:check`. The add-on compose files quote a container name that
begins with a placeholder.

**Why:** AGENTS.md is read into every agent session and every subagent, and
more than half of it was reference for one area at a time. The lint printed 43
warnings (about 400 lines) on every commit, which hid a real error.
`pnpm node:check` had exited 1 since #349 wrapped the `NODE_RUNTIME_IMAGE`
line, and nothing ran it. Dependabot's compose update had failed on every run
from 2026-10-31: `container_name: {{PROJECT_NAME}}-redis` is not YAML until
the placeholder is filled, and one file that does not parse fails the whole
update.

**Do not undo:** do not move a section back into AGENTS.md because a rule
there reads thin; add the missing rule as a line. Do not unquote a compose
value that begins with `{{`.

**Guard:** `tests/unit/services/compose-files-parse-census.test.ts`; the lint
itself for warnings and Node pins; `tests/unit/docs/doc-fact-census.test.ts`
and `terminology-census.test.ts` read `docs/internals.md` as they read
AGENTS.md.
