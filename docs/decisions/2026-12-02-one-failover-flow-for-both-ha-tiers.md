# 2026-12-02: One failover flow for both HA tiers (#695)

A refactor. `runFailover` (`src/lib/deploy/failover-flow.js`) is the one
`vibecarbon failover`: the plan and confirmation, the replica proof, the
write fence and its lift on an abort, the catch-up gate, the journal, the
tri-state promote verdict, the split-brain stop, the DNS flip, the role
swap, the retired side's fence, the first base backup and the terminal
errors. `failoverComposeHA` and `failoverHA` keep their entry checks and
hand it a backend (`composeFailoverBackend`, `k8sFailoverBackend`) for what
really differs: k8s's preflight and pilot-light provisioning, the wal-g role
transport (a host file over ssh, or kubectl), the app tier start and TLS
restore, the backup fence writer, ACME, compose's trusted-TLS gate and
k8s's add-on rollouts and size report.

compose-ha's own readiness wait (`waitForNewPrimaryApi`: a 120 s loop of
3 s polls on `/api/v1/notifications`) is gone. Both tiers wait on
`waitForPromotedApiServing`: `/api/health`, then `/api/health/ready` (the
app answering on the promoted database), with a 300 s budget and backoff
from 3 s to 15 s.

Where the copies had drifted, the safer side won, on both tiers now:

- k8s stops the old primary's writers after an unconfirmed promote when no
  fence stopped them, and after a promote whenever the fence did not land
  (it did on unplanned runs only), with compose's SPLIT-BRAIN warning and
  manual stop line.
- k8s's catch-up timeout reads `Failover aborted: ...`, and a fence it
  could not apply names the manual stop.
- An unconfirmed DNS flip still prints the recovery instructions, and
  manual DNS prints the record to change (compose said "Failover complete").

**Why:** two copies of about 600 lines each of the same safety sequence,
and a fix to one missed the other: the list above.

**Do not undo:** do not copy a step back into a tier entry or test
`backend.tier` in the flow: give the backends a hook (every hook is
required, a no-op where a tier has nothing to do). Do not give compose a
readiness probe of its own: `/api/health/ready` is the app on the promoted
database, on both tiers.

**Guard:** `tests/unit/failover/one-flow-phases.test.ts` (both backends
under the flow, the same hook calls in eight scenarios),
`tests/unit/failover/failover-step-order-census.test.ts`,
`tests/unit/deploy/compose-ha-failover-readiness.test.ts`,
`tests/unit/failover/readiness-gate.test.ts`.
