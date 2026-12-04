# 2026-07-31: A stale state read is recovered by which command failed

`upStack` recovers from `error: no stack named '<env>' found` on a freshly made
state bucket according to which pulumi command failed, read from the argv in
the error.

**Why:** Hetzner Object Storage serves stale reads across its load-balanced
frontends right after a bucket is created, so a read can 404 a stack file a
moment-earlier `stack select` found. Two windows need opposite recoveries:

- After the update (`pulumi stack output` inside `Stack.up()`, seen
  2026-07-25): resources exist, and re-running `up` could read the same empty
  state and provision twice. Recovery is a read-only outputs poll.
- Before it (`pulumi up` exits 6 while resolving the stack, seen 2026-07-31 on
  compose env e1, `stack.up()` threw at 13.3 s): nothing changed, and the
  outputs poll can only return empty. Recovery is one guarded re-run.

A third case from the same day (k8s scale env e3): after a fully applied
update, writing the `.pulumi/history/` entry failed with 403. That file is
display metadata for `pulumi history`, so the recovery is a read-only verify, a
loud warning and success.

**Do not undo:** never re-run `up` after a post-mutation failure, and never
fail a completed update over its history entry.

**Guard:** `tests/unit/iac/up-stack-stale-frontend.test.ts`.
