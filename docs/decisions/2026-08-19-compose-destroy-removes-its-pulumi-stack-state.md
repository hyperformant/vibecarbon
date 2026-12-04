# 2026-08-19: Compose destroy removes its Pulumi stack state

The compose tiers delete servers, firewalls and keys through the provider
APIs and never run `pulumi destroy`, so destroy now removes their Pulumi
stack records itself (`removePulumiStackStateEffect` in `src/destroy.js`), as
`destroyStack` does for the k8s tiers. A record is kept while the
environment's entry is kept, so a re-run can finish it, and when a recorded
S3 backend's credentials do not resolve, since a removal would then reach the
local file backend and leave the real stack.

**Why:** e2e run 32309395314 (Vultr compose restore). With the state bucket
kept on destroy, the stack file survived a verified teardown still listing
the deleted resources. The restore's re-deploy selected it, and
terraform-provider-vultr v2.27.1 reports a deleted firewall rule's 404 as an
error on refresh, so `pulumi up` tried to delete the stale rules and died on
the same 404. Hetzner and DigitalOcean survived only because their providers
prune on refresh. This predates the first public commit.

**Do not undo:** do not rely on the pre-up refresh to clean a stale compose
stack. State is reconciled by the step that deleted the resources. The stack
is removed exactly when the entry is (#419, 2026-11-11: a refused DNS delete
once kept the stack and removed the entry).

## Also recorded as "2026-08-19: A compose destroy removes its stack state"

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
