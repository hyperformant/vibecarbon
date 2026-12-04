# 2026-10-12: The CLI documents itself (#175)

Each command's `SPEC` is the only place its interface is written. Help, the
docs tables, the README tables and the `AGENTS.md` command block are generated
from it.

**Why:** a new flag shipped with correct help and no documentation.

**Guard:** `tests/unit/docs/cli-docs-generated.test.ts`.
