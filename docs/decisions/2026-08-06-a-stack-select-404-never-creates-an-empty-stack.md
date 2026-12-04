# 2026-08-06: A stack-select 404 never creates an empty stack

`getOrCreateStack` drives `pulumi stack select` and stack creation itself, so
whether a stack is absent is decided on evidence, not by the automation API.

**Why:** k8s-ha record attempt 4. The restore step deletes and recreates the
Pulumi state bucket under the same name, which Ceph/RGW serves stale reads
after. `failover` and `destroy` then got a 404 from `stack select`, and the
automation API's `createOrSelect` turned the `StackNotFoundError` into
`createStack`, writing a fresh empty checkpoint over the real state. Failover
then saw "outputs object empty (fresh stack)" against a live cluster and
planned to create servers that already existed; final-destroy read an empty
stack for an environment with real infrastructure.

**Do not undo:** do not go back to `createOrSelectStack`. `withStateBackendRetry`
around it could never help: the error is swallowed inside the SDK, so the call
"succeeds".

**Guard:** `tests/unit/iac/stack-select-never-clobbers.test.ts`.
