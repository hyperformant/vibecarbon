# 2026-08-11: A credential prompt off a terminal throws

A credential prompt reached without a TTY throws an error naming the env var,
and a process-level backstop refuses to exit 0 while a command is in flight.

**Why:** the 2026-08-11 matrix, v1/vultr compose. `VULTR_API_TOKEN` was set but
invalid, so `getApiToken` fell through to its `p.password()` prompt. The e2e
batch runs with `stdin < /dev/null`, and clack's prompt promise never settles
on EOF: it neither resolves nor cancels, so `p.isCancel` never ran. The event
loop drained and the process exited 0 after 1.1 s, having provisioned nothing.
The Linode run beside it failed loudly only because its token was valid.

**Guard:** `tests/unit/lib/cli/interactive-prompt-guard.test.ts`.
