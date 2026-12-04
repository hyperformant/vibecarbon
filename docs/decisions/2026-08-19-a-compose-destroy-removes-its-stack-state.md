# 2026-08-19: A compose destroy removes its stack state

Every tier's destroy now reconciles Pulumi state with what it tore down. The
k8s tiers already ran `pulumi destroy` and `removeStack`; the compose tiers
gained a `remove-stack-state` step (`removeStackState`) that drops the stack's
state record without running `pulumi destroy`.

**Why:** e2e run 32309395314 (Vultr compose restore). The compose tiers delete
their cloud resources through the provider APIs, and the state bucket is kept
across destroys (717d49e7), so the stack file survived a verified teardown
still describing deleted resources. The restore's re-deploy selected that
stack, and because terraform-provider-vultr v2.27.1 returns an error, not
not-found, when reading a deleted firewall rule, `pulumi up` tried to delete
the stale rules and died on a 404.

**Do not undo:** state is reconciled by whatever deleted the resources. Do not
leave it for the next deploy's refresh to repair.

**Guard:** `tests/unit/destroy/stack-state-cleanup-census.test.ts` (every tier
in TIERS has a stack-cleanup step) and `tests/unit/iac/remove-stack-state.test.ts`.
