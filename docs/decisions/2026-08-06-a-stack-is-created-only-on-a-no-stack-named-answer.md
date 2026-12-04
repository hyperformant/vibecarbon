# 2026-08-06: A stack is created only on a "no stack named" answer

`getOrCreateStack` drives `pulumi stack select` and `stack init` itself. Only
the automation API's `no stack named` answer (`isStackNotFoundError`) counts
as absence; a checkpoint-load failure or any other read error is a failed read
and is never permission to create.

**Why:** k8s-ha record attempt 4. `LocalWorkspace.createOrSelectStack` calls
`createStack` whenever `selectStack` throws StackNotFoundError. A restore had
deleted and recreated the state bucket under the same name, a stale read
404'd the select, and the SDK wrote an empty checkpoint over the real state.
Failover then reported "outputs object empty (fresh stack)" against a live
cluster and failed twice creating servers that already existed, and the final
destroy reported UNVERIFIED. The `withStateBackendRetry` around the call could
not help: the SDK swallowed the error, so the wrapper saw a success.

**Do not undo:** do not call `createOrSelectStack`, and do not read a failed
state read as absence.

**Guard:** `tests/unit/iac/stack-select-never-clobbers.test.ts`.
