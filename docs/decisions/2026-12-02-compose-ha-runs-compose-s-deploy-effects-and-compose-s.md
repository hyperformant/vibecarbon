# 2026-12-02: compose-ha runs compose's deploy effects and compose's destroy (#697)

A refactor with fixes. compose-ha's deploy runs the compose effects
(`src/lib/deploy/effects/index.js`) on both servers through `composeNodes`
(`effects/compose-nodes.js`): setup, image delivery, registry logins, the
bundle upload, the stack pull, the db ledger check, the role file, the admin
wait, the audit and the backup cron are each written once.
`effects/compose-ha.js` keeps only what a pair has: both regions, the
replication ports and overlay, the standby's stack and ACME role, the
streaming check, the reconverge and the pair's record. compose-ha's destroy
is compose's (`destroyComposeTier` in `src/destroy.js`) over its two stacks;
`destroyComposeHA` and `resolveHaServers` are gone.

**Why:** the copies had drifted. compose-ha had no ledger gates on setup,
logins or the bundle, kept a stale pinned host key for a new machine at a
recycled address, re-pinned every deploy, and waited on the primary's
postgres in a loop that carried on after 30 tries. Its destroy deleted its
firewalls and SSH key by name with no foreign-claim check (#651), deleted
servers found by name without reading their labels, and dropped a failed
health check delete. Single compose ignored an SSH wait that timed out, and
a failed direct build called `process.exit(1)`, as did an unhealthy app at
verify-health, so the deploy's finally blocks never ran.

**Do not undo:** do not give compose-ha its own copy of a compose effect or
of the compose teardown. A difference between the tiers is data on a node
(its stack, role, label, type) or a step only a pair runs. Do not bring back
a wait on the primary's postgres before the replication overlay: the admin
wait and the audit prove it, and the overlay recreates the db right after.

**Guard:** `tests/unit/deploy/compose-nodes.test.ts`,
`tests/unit/deploy/plan/deploy-plan.test.ts` (compose-ha's step order, and
"a step both compose tiers run is one compose effect"),
`tests/unit/destroy/compose-teardown-stacks.test.ts`,
`tests/unit/destroy/hyphen-name-collisions.test.ts` (the claim census over
every file in `src/`), `tests/unit/deploy/deploy-gates.test.ts`.
