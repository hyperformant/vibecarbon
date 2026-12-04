# 2026-11-19: `update` installs in one apt transaction and plans a Kubernetes restart honestly

The first all-provider GitHub run since `update` started installing system
updates (#491) failed five of sixteen scenarios. Two were `update` running
past the e2e's 45 minutes: fresh Hetzner and DigitalOcean servers carried 121
and 41 pending security updates, and each server took 5 to 20 minutes to
install them. unattended-upgrade's default, minimal steps, commits each small
package set on its own and reloads apt's cache after each, which lets the
daily job stop cleanly at shutdown and costs a dpkg run, its triggers and a
cache reload per set. In a 2-CPU Ubuntu 26.04 container, 79 downloaded
updates took 453 s that way and 58 s in one transaction, and the dry run
`update` reads for its plan took 577 s and 64 s. `update` now passes
`--no-minimal-upgrade-steps` to its dry run and its install
(`UNATTENDED_UPGRADE` in `src/lib/deploy/apt.js`); the daily job keeps the
default. On the rerun (44496082723) a Hetzner cx23 installed its 121 updates
in about 2m20s, and the whole step took 894 s on Hetzner k8s (a timeout at 45
minutes the night before) and 1,383 s on Hetzner k8s-ha (2,541 s before).

A third, Linode k8s, measured 425 s of downtime for a master and a database
restart against a plan of 360. Across the run that pair cost 210 to 425 s: k3s
and the node's pods have to start again after the reboot, and Linode boots
slowest. The plan now gives a Kubernetes master or database node 60 to 240 s;
one compose server keeps 60 to 180 s (measured 20 to 130 s).

The other two were not `update`. A Linode compose-ha failover promoted the
standby, wrote the new A record through Linode's API, and read the old
address straight back, so it reported DNS as not flipped. That is open: the
next step is a probe that writes a record in the e2e zone and reads it back
by list and by id, to tell a stale read from a lost write. A DigitalOcean
compose-ha standby droplet in tor1 took 558 s to create, against 33 s in
sfo3, during DigitalOcean's "Increased Error Rates in SFO3" incident.

The rerun passed DigitalOcean and Linode, the Linode failover included, and
failed two Hetzner checks while Hetzner's API was slow (server creates of 100
to 238 s against 24 to 37 s the night before, nothing on its status page): a
k8s-ha deploy went 36 s over its budget, and hetzner/k8s verify-scale got one
503 for its post-scale type snapshot. The scale had resized all three servers,
but the fallback grepped the scale's output for the compose success line,
which a k8s scale never prints. verify-scale now reads each server's vCPUs
and memory over ssh before and after the scale
(`tests/e2e/utils/server-hardware.ts`) and, when the provider gives no types,
requires every server to be bigger afterwards than every server was before.
The exact-type check through the API stays the first proof.

The deploy budget no longer counts the provider's server create. Three budget
misses were the cloud's time, not the deploy's: the DigitalOcean compose-ha
above (742 s owned against 285, with its 558 s droplet), the rerun's Hetzner
k8s-ha (411 s against 375, server creates of 100 to 238 s) and a later Hetzner
k8s (44515679264: 374 s against 320, server creates of 173 to 192 s, 29 to 52 s
on other runs). The check and the calibrator now take the single longest
server-create timing out of both the owned and the end-to-end time, through
one function (`tests/e2e/utils/deploy-time.js`), and each provider declares
its server type once (`SERVER_RESOURCE_TYPE`). Only the longest, because
creates run in parallel: creates our code serialized would still count. The
three deploys then measure 184, 173 and 182 s. Recalibrated from the 49 stock
cold deploys since 2026-11-15, leave-one-out misses fell from 3 of 44 (exactly
those three) to none, and the check replayed on all 48 GitHub cold deploys
passes each one. A cold deploy log with no server create fails, and the
verdict names the provider's wait. The cost: the rule's +60 pads a smaller
number, so 8 of the 20 calibrated rows (all compose) would let a deploy that
doubles still pass, against 3 before.

**Do not undo:**
- `update` runs unattended-upgrade in one transaction. Minimal steps exist
  for a job that may be stopped by a shutdown; `update` restarts the server
  itself afterwards.
- A Kubernetes master and database restart are planned at up to 240 s each.

- verify-scale's fallback asks the servers, not the provider and not the
  scale's own output.
- The deploy budget takes out the longest server create, never the sum, and
  fails a cold deploy that recorded none.

**Guard:** the one-transaction pins in `tests/unit/update/inspect.test.ts` and
`execute.test.ts`; the ranges in `plan.test.ts` and `text.test.ts`;
`tests/unit/e2e/server-hardware.test.ts`; the server-create cases in
`tests/unit/e2e/deploy-budget.test.ts`, `calibrate-deploy-budgets.test.ts` and
`hollow-pass-census.test.ts`; the provider server-type census in
`tests/unit/iac/server-create-timeouts-census.test.ts`.
