# 2026-11-30: The Vultr e2e scenarios leave ewr (#630)

The Vultr e2e primary is now lax, then ord, sjc and ams (`capacityPreferences.vultr.regions` in
`tests/config.ts`); ewr is not in the list. The k8s-ha standby is pinned to ord by a new e2e-only
`standbyRegion` in `CapacityPreferences`, which `resolveCapacityPair` uses instead of the
customer's default standby. A pin equal to the primary, in a region the mode refuses, or unable
to place the standby roles fails preflight naming the provider and the pin. Providers without a
pin are unchanged, and no product default moved.

**Why:** every Vultr e2e run since 2026-11-27 hit a failure on Vultr's side, and all but one were
in ewr: an NVMe block attach refused with "not compatible", an in-place resize that never
finished, and a fresh server stuck in `pending` on a host that answered "Host error (1)". The
other was ord (a fresh standby with no public network, twice on 2026-11-27). This is an
experiment, Brandon's call, to see whether the failures follow ewr. Only ewr, ord and lax sell
the NVMe block storage the k8s tiers need, and the customer's default standby is ewr for both a
lax and an ord primary, so reordering the list alone would have left the standby in ewr. Backups
still go to the `VULTR_STORAGE_REGION` cluster, so their traffic now crosses regions.

**Do not undo:** do not let a bad pin fall back to the default: that puts the standby back in
ewr without a word. Do not read this as a product change: customers still get the default pairing.

**Guard:** `tests/unit/e2e/region-resolver.test.ts` (the pin honoured, each refusal, no pin means
the default) and `tests/unit/e2e/vultr-reference-scenarios.test.ts`.
