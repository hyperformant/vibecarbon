# 2026-12-02: HA scale resizes the standby first and settles each side's type before anything changes (#700)

A fix. k8s-ha `scale` has its own plan (`k8sHaScaleSteps` in
`src/lib/deploy/plan/scale-plan.js`): resize the standby, save its record,
rebuild the tunnel, wait for it to settle, then read it streaming from the
primary (`scaleVerifyStandbyStreaming`, the deploy's 24 reads 5 s apart).
Only then is the primary resized. A standby that does not stream stops the
scale with the primary untouched. On both HA tiers the standby's type is
settled before anything changes (`settleStandbyScaleTypes` in
`src/scale.js`): the asked-for type where the standby's location sells it,
else that location's equivalent through `haStandbyType`, the pick a first
deploy makes. A type the primary's location does not sell, nothing that fits
at the standby's, or no live catalog refuses before any server or Pulumi run.
k8s-ha reads the catalog with the token when no saved one loaded it. Each
side's record takes its own types: k8s-ha's `ha.primary` / `ha.standby` and
`ha.standbyWorkerSpec`, compose-ha's `servers[]` entries.

**Why:** k8s-ha scale resized the primary, then the standby, with no wait
between, so the standby could power off while the primary's pods were still
starting: nothing serving and nothing to fail over to. Both tiers put one
type on both sides. k8s-ha refused a type either location lacked only when a
saved token had loaded the catalog; without one, the standby's converge
failed after the primary was resized. compose-ha had no check, and its
standby arm's create failed after the primary arm had moved. Since #698,
deploy refuses a type change on a running pair, so scale is the only way to
make one. This replaces #698's note that scale applies one type to both
sides.

**Do not undo:** do not resize the primary before the standby streams again,
and do not converge the two clusters in one step. The primary does not need
to go first: the tunnel is symmetric and the app image is already on a
running pair's standby. Do not move `record-standby` after the streaming
check: a redeploy builds each side from its record and would resize a
stopped scale's standby back. Do not let an HA scale run without the
catalog: offline, `resolveServerTypeForRegion` returns the type unchanged,
which is the one-sided failure this removes.

**Guard:** `tests/unit/scale/k8s-ha-scale-order.test.ts`,
`tests/unit/deploy/plan/scale-plan.test.ts` (the k8s-ha step order),
`tests/unit/scale/k8s-ha-standby-sells-type.test.ts`,
`tests/unit/scale/compose-ha-settle-types.test.ts`,
`tests/unit/scale/compose-ha-standby-arm.test.ts`,
`tests/unit/scale/role-aware-sizing.test.ts`.
