# 2026-12-02: k8s scale records each resize before waiting; k8s-ha proves streaming after the primary too; a standby takes a bigger type from the whole catalog; a type the catalog does not list is refused by name (#702)

Four fixes to #700.

Both k8s plans save the new sizes (`update-project-config`) straight after the
last resize: after `apply-scale-changes` on k8s, after `resize-primary` on
k8s-ha, as `record-standby` already does for the standby. It ran after
`verify-ready`, so a primary whose pods never became Ready, or a scale killed
in that wait, was resized but recorded at its old types, and the next deploy
(which keeps recorded types since #698) resized it back. Everything the step
writes (types, autoscaler bounds, a moved database node's addresses) is known
once the up returns, so the whole write moves.

k8s-ha `scale` reads the standby streaming again once the primary's resize is
recorded (`verify-streaming` in `k8sHaScaleSteps`, the same
`scaleVerifyStandbyStreaming` and 24-read budget as the check before the
primary). That resize reboots the other end of the stream, and nothing read
it afterwards. A standby that does not stream then gets the verdict a deploy
gives under `-allow-degraded`: `markStandbyUnproven` records replication
degraded and drops `ha.systemIdentifier` (failover refuses the standby), a
warning and the outro say to resync with `vibecarbon deploy`, and the scale
exits 0. compose-ha already proved it: its standby is reseeded from the new
primary only after the primary's last restart (`rejoinComposeStandby`, after
the cutover's recreate), with the same degraded verdict, so it is unchanged.

`haStandbyType` (`src/lib/sizing.js`) took the standby's type only from each
role's `ROLE_CANDIDATES`, so a type bigger than every candidate that the
standby's location does not sell got null, and deploy and scale refused (on
DigitalOcean, sfo3 to tor1 at `s-4vcpu-8gb-amd`). When no candidate has even
its RAM there and the type is bigger than every candidate, it now takes the
cheapest type of the whole catalog there with at least its vCPUs and RAM, own
CPU class first, then the provider's class order, smallest first where prices
are unknown (`catalogBySize`): tor1 gets `s-4vcpu-8gb-intel`. Only declared
classes count, so never an ARM, GPU or other classless type. Every type that
resolved before resolves the same, a stock-out of candidate-sized types still
refuses, and no live catalog is unchanged. Linode, the one provider without
classes, needs no fallback: its catalog is global (`parseCatalog` lists every
type in every region), so any type it lists is the standby's own type
everywhere. Its parsed catalog also drops the API's class, so a
class-restricted pick could not be made there.

A type the live catalog does not list at all (a typo, or a type the provider
stopped selling) is refused by name before anything moves. With no size to
match, the stand-in pick had made it the role's default: a compose-ha
standby-only `scale -type` typo rebuilt the standby on the compose default,
and a deploy `-server-type` typo sized an HA standby the same way.
`haStandbyType` now returns null for it (`notInCatalog`), so every caller
refuses, and every scale path checks it first (`assertTypesInCatalog`: in
`scaleCompose` for every compose target, in plain k8s, and in
`settleStandbyScaleTypes` for both HA tiers, after the token read of the
catalog). The refusal is `<type> is not in <provider>'s server catalog, so
nothing was changed`, and the hint is `vibecarbon scale <env>` without
`-type`, whose picker lists the types. A deploy `-server-type` gets the same
refusal, naming the provider's pricing page. No live catalog checks nothing,
as before.

**Why:** the primary is serving when the second read runs, and failing the
scale then would report a finished resize as a failure while saying nothing
the record does not: the degraded record is what failover, status and the
next deploy read. compose-ha scale gives the same verdict for a reseed it
cannot prove. The candidates are the small default sizes, so every scale up
past them on a pair whose locations differ in stock was refused. A typo
must fail where it was typed: a role default is a different, usually smaller
server, built in silence.

**Do not undo:** do not move a side's record after any wait that follows its
resize (readiness or streaming): a redeploy builds each side from its record.
Do not drop the second streaming read, move it before
`update-project-config` (a degraded verdict must not cost the primary's
record), or make it fail the scale. Do not let the whole-catalog pick replace
a candidate pick, or reach a type the candidates cover: that would change
default deploy sizes and turn stock-out refusals into larger servers. Do not
let `haStandbyType` stand in for a type the catalog does not list, or drop
the check from `scaleCompose`: a standby-only or single compose scale reaches
no other. Do not check without a live catalog.

**Guard:** `tests/unit/scale/k8s-ha-scale-order.test.ts` (streaming after the
primary; not streaming records degraded and completes; a readiness wait that
fails after the resize leaves the new types on record, on k8s and k8s-ha),
`tests/unit/deploy/plan/scale-plan.test.ts` (each resize is followed by its
record),
`tests/unit/lib/ha-cpu-class.test.ts` (a type bigger than every candidate on
DigitalOcean, Hetzner, Vultr and Scaleway; unknown prices; never ARM; a
stock-out still null; offline unchanged; Linode resolves every bigger type to
itself in every region; a type the catalog does not list is null on all five
providers for every role, a listed one resolves as before, offline unchanged),
`tests/unit/scale/compose-ha-settle-types.test.ts` (an unlisted type refused by
name on both sides, the standby only and single compose),
`tests/unit/scale/k8s-ha-standby-sells-type.test.ts` (the same on k8s-ha, also
after the token read, and plain k8s),
`tests/unit/deploy/standby-default-prompts.test.ts` (an unlisted
`-server-type` on compose-ha and k8s-ha; a listed one as before; offline
unchanged).
