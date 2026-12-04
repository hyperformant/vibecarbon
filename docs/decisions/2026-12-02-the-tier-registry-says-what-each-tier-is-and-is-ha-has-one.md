# 2026-12-02: The tier registry says what each tier is, and "is HA" has one definition (#687)

`src/lib/deploy/tier-registry.js` holds one table of each tier's traits: its runtime (compose or k8s), whether it is an HA pair, and whether its role primary can be write-fenced. `TIERS`, `isHATier`, `isComposeTier`, `isK8sTier` and the new `runtimeOf` and `hasWriteFence` read it. Six reads that took "is HA" straight off the config, four different ways (restore twice, status, failover, scale twice), ask `isHATier` now. Thirteen comparisons that named one tier are gone: twelve that meant a trait ask the registry (the retired fence's six, status's container targets, failover's abort backend and production gate, the compose scale's stack name), and one in the k8s DNS writer could never be false. Deploy's two write-fence checks ask `hasWriteFence` instead of "HA or compose". No behavior changed for any tier.

**Why:** an audit of the tiers found 65 comparisons with a tier id in `src/` and four definitions of "is HA". Each new "is HA" answer was proven equal to the old one for every record shape a tier writes today before it was replaced.

**Do not undo:** do not write `tier === 'k8s-ha'` where a trait is meant, and add a trait only when a caller reads it. A comparison about one tier (its plan, its record shape, a step only it runs) stays named.

**Guard:** `tests/unit/lib/deploy/tier-traits.test.ts` (every trait of every tier, and the "is HA" proof table) and `tests/unit/lib/deploy/tier-predicate-census.test.ts`, which now also holds the count of one-tier comparisons in each `src/` file.
