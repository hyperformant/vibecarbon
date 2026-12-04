# 2026-12-02: The Pulumi backend URL has no default region (#668)

`resolveBackendUrl` throws when the state bucket has no region on record, and
the error says a deploy records it. It signed with `nbg1`, a Hetzner location,
for every provider.

**Why:** every deploy records the storage region, so only a record edited by
hand reaches this, and for four providers of five the guess named a region
their store does not have. #550 removed the same guess from destroy and scale
and left this one for a later change.

**Do not undo:** do not add a default here, a provider's own included. The
state bucket can live in another region than the app bucket, so no default is
right.

**Guard:** `tests/unit/iac/state-bucket.test.ts`.
