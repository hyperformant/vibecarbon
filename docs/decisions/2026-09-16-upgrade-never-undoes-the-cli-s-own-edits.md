# 2026-09-16: `upgrade` never undoes the CLI's own edits (#105, #107, #438)

**Why:** `upgrade` reverted edits `create` and `configure` had made, and once
left an old Flux file that applied an unfilled image placeholder.

**Do not undo:** any edit the CLI makes to a template file after create must
be registered in `src/lib/template-edits.js`.
