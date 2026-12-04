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
