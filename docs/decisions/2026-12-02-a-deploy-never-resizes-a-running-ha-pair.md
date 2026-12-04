# 2026-12-02: A deploy never resizes a running HA pair (#698)

A fix. `vibecarbon deploy -server-type` on a compose-ha or k8s-ha pair that
has run (`deployedAt` on record) is refused by the deploy wizard
(`gatherDeploymentConfig` in `src/lib/deploy/prompts.js`), before the token
prompt, with the `vibecarbon scale <env> -type <type>` line. A `-server-type`
the primary already runs (every role, on k8s-ha) is dropped there, so the
deploy keeps every server's recorded type (`serverTypeRequested` stays
false), as a deploy without the flag does. A first deploy, including a rerun
of one that stopped part way, still takes the flag. Single compose and single
k8s are unchanged.

**Why:** both sides' ups run in parallel (`settleBothRegions` in
`effects/compose-ha.js`, the deployK3s fan-out in `effects/k8s-ha.js`), so a
new type resized the primary and the standby in place at the same time, with
nothing to fail over to. On compose-ha the flag set both stacks' type. On
k8s-ha the wizard already kept a recorded pair's per-role types over the flag,
but the flag still dropped each side's record: after a failover the serving
primary was resized to the birth primary's types, and the standby re-sized
from them in the same fan-out. `scale` changes a running pair's type without
that: compose-ha builds a new server beside each old one and cuts over, k8s-ha
resizes the primary cluster, then the standby's. Serializing the deploy's ups
instead (standby, wait for streaming, primary) was rejected: the k8s-ha
standby waits on the primary's image inside the fan-out, and a resized db node
has no WireGuard tunnel until the deploy's replication step, so both would
need reordering. scale applies one type to both sides; unlike a first deploy
it does not re-pick the standby's type for the standby's location.

**Do not undo:** do not let a deploy resize a running pair, or let
`serverTypeRequested` reach an effect for one: a running pair's type is
scale's to change. Do not refuse a `-server-type` the primary already runs.

**Guard:** `tests/unit/deploy/ha-running-pair-server-type.test.ts` (both
tiers refuse before the token prompt; the type the primary runs places every
recorded type on both sides; a first deploy and a redeploy without the flag
are unchanged).
