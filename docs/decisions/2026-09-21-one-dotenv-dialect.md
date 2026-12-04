# 2026-09-21: One dotenv dialect (#132)

One module reads and writes every `.env` file, using only the grammar that
Node, Docker Compose and Vite all read the same way. A value none of them can
hold is refused at the prompt.

**Why:** the old quoting produced values every parser truncated.

**Do not undo:** never parse `.env` text by hand or build a `KEY=value` line
yourself.

**Guard:** `tests/unit/lib/dotenv-dialect-census.test.ts`.
