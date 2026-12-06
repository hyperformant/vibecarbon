# 2026-12-06: A Hetzner HA pair may run cx on one side and cpx on the other (#752)

`HetznerProvider.HA_MIXES_CLASSES` is true. Each side of a new HA pair takes
its own lowest-priced type that fits (`haRoleSets`), the standby never
smaller than its primary twin (`haStandbyType`); standby locations rank by
price alone; and the deploy notes a class difference as info, with no fix to
run. Every other provider keeps both sides on one class (#312).

**Why:** the one-class rule exists because a DigitalOcean standby on a
slower class took about twice as long to install. No Hetzner run has
measured a gap between cx and cpx, and cx23 comes and goes from stock one
location at a time. With cx23 in hel1 only, the rule moved all five k8s-ha
servers to cpx: $30.50 a month more than cx23 on the primary beside a cpx
standby (2026-10-22 prices). Brandon (2026-12-06): allow the mix on Hetzner,
keep the rule on DigitalOcean.

**Do not undo:** do not set the flag on a provider whose classes are ranked
by speed (`CPU_CLASS_ORDER`): there a slower standby is the measured cost.
Do not let the standby drop below its primary twin's vCPUs and RAM to save
money: it becomes production at failover.

**Guard:** `tests/unit/lib/ha-cpu-class.test.ts` ("Hetzner: cx23 only in
hel1 stays on the primary"), `tests/unit/deploy/region-default-by-price.test.ts`.
