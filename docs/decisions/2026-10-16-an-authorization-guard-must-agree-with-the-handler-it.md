# 2026-10-16: An authorization guard must agree with the handler it protects (#178, #224)

**Why:** a billing endpoint returned another organization's subscription. The
guard checked membership only for one value of a selector, and the handler
took the privileged path for every other value.

**Do not undo:** parse a selector once against an allowlist, and reach the
privileged branch by an explicit match, never by elimination. This rule ships
in every generated project's `AGENTS.md`.
