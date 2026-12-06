# 2026-11-30: A resize the provider leaves powered off stops the scale, with the server named (#631)

A k8s scale's up now reads each server whose plan it changes every 30 s
(Vultr only: `GET /v2/instances/{id}`, its `power_status`, `plan`, `status`
and `server_status`). A server read powered off (`power_status stopped`)
and still on its old plan for 20 minutes in a row stops the up and the
scale with ResizeStallError. The error names the server's role, label,
instance id, address and region, says how long and since when, quotes what
Vultr reports in its own words, says it is on Vultr's side, and says what
the server being off means from its role and side: the app may be down for
the database server or the only master of the cluster serving it, it stays
up on the primary for any k8s-ha standby node (whose database server or
master leaves failover unavailable), and it runs with less room for a
worker. The hint says to check the Vultr console first and just rerun if
the server is running on the new plan; otherwise to open a ticket with
Vultr support quoting the instance id, start any server that stays off,
and run the same scale again, which ends its line. A running server on its
old plan is a migration in progress and never stops it. A read that fails,
or whose power state is missing or one we do not know, is no news: it
neither counts as off nor clears the clock.

The stop interrupts Pulumi as a person at the terminal would, twice. The
first SIGINT cancels: no new step starts, but the engine still waits on the
stuck update, because the bridged provider's Cancel does nothing. The
second, once Pulumi's engine event says it is cancelling and no create or
delete is in flight, terminates: the engine kills its plugins, the lock is
released, and the stopped update stays as a pending `updating` operation,
which the next up's refresh drops before it reads the server's live plan.
The stopped scale records nothing, so its rerun plans the same change: a
server Vultr finished is left alone, and one it reverted is resized again,
in place.

**Why:** Vultr runs 45994716507 and 46026681963 (vultr/k8s scale,
2026-11-27): a worker, then the database server, went off during a resize
and stayed off until the scale's hour ran out (Vultr at 59 minutes:
`power_status stopped`, `status active`, `server_status ok`, still on
vc2-1c-2gb). terraform-provider-vultr's waitForPlanUpgrade reads only the
plan, so the user saw an hour of "Applying infra changes" with the server,
and with the database server the app, down. Healthy resizes in seven Vultr
runs took 12 s to 18.6 minutes, and a healthy database server resize can
keep the server off on its old plan for most of it: Vultr shut it down a
few minutes in and booted it on the new plan at the end. Postgres's clean
shutdown and the node's uptime put that at about 7.0 minutes in run
45994716507 (12:35:25 to about 12:42:25) and about 9.2 in run 45922250720
(02:46:30 to about 02:55:40). 20 minutes is about twice the longest healthy
time off seen; both stalls stayed off 57 minutes or more.

**Do not undo:** do not bring the threshold back toward 10 minutes without
new evidence: a healthy database resize has been off on its old plan for
9.2, and the progress line says so ("a resize can keep it off for several
minutes"). Do not count a missing or unknown `power_status` as off. Do not
tell a k8s-ha standby's user that their app may be down: the standby serves
no traffic, and the scale hands each cluster's side to the message for that
reason. Do not stop on a running server still on its old plan: that is how
a healthy Vultr resize looks for up to 18.6 minutes. Do not swap the watch
for `customTimeouts.update`: a time bound cannot tell a slow migration from
an abandoned one. Do not send the two SIGINTs back to back (they can merge
into one, which only cancels and waits out the hour), do not read Pulumi's
cancelling line from the stdout pipe, which has no order against the
events that say what is in flight, and do not terminate while a create or
delete is in flight, which would leave a pending create. Do not retry the
resize, start the server or replace it: none was approved, and scaling
Vultr by replacing servers is on hold. The e2e classifier names the stop
(`code: provider stalled a resize`) outside INFRA_PATTERNS, so CI's
E2E_RETRY_FLAKES never reruns it on new servers. Failover, deploy and
`deploy -restore` can also resize a Vultr server in place and are not
watched yet.

**Guard:** `tests/unit/iac/resize-stall.test.ts` (the watch over a fake
Vultr instance: run 45922250720's healthy 9.2-minute database resize and
one off for 18 minutes, neither stopped; the stop just past 20 minutes; a
25-minute running migration, a reboot, a broken off spell, failed reads and
unknown power states; the two interrupts, and the message),
`tests/integration/iac/resize-stall-cancel.test.ts` (the real engine: the
stop in seconds on Pulumi's cancelling event, with the fallback set past
the budget, no lock left, one pending update, and the next scale's preview
and up after the cloud finished or reverted the resize, creating, replacing
and deleting nothing), `tests/unit/iac/resize-stall-census.test.ts` (every
provider decides), the Vultr read in
`tests/unit/providers/describe-server-for-diagnosis.test.ts` and the
watched-program rows in
`tests/unit/iac/server-create-timeouts-census.test.ts`.

Replaced in part on 2026-12-01 (#635): every up is watched, not only the
scale's, and a server Vultr reports running on its old plan that stops
answering counts as down too.

Replaced in part on 2026-12-06: a k8s scale on Vultr replaces each worker
instead of resizing it
(`2026-12-06-vultr-scale-replaces-each-worker-instead-of-resizing-it.md`).
Masters and database servers still resize in place, and are still watched.

## How the stop works

Moved from the `src/lib/iac/resize-stall.js` header.

The up is interrupted the way a person at the terminal would, twice. The
automation API sends SIGINT for each `abort` its `signal` dispatches
(@pulumi/pulumi automation/cmd.js exec), so `signal` is a plain
EventTarget that dispatches it twice:
  1. the first SIGINT cancels: the engine starts no new step. It still
     waits for every step in flight, and the bridged provider's Cancel is a
     no-op (pulumi-terraform-bridge v3.114.0 pkg/tfbridge/provider.go), so
     the stuck update would hold it for the rest of the hour;
  2. the second, once Pulumi has said it is cancelling (its engine
     stdout event, on the same event stream as the steps' pre-events,
     which the stdout pipe is not; or after TERMINATE_AFTER_MS) and
     nothing but in-place updates is in flight, terminates: the engine
     closes its plugins and returns, the CLI releases the stack's lock,
     and the checkpoint keeps each update still in flight as a pending
     update (pulumi v3.259.0 pkg/engine/update.go OnResourceStepPost).
     The next refresh drops a
     pending update and reads the server's live plan, so the next up
     resizes only what is still on the old plan. A create or delete in
     flight is waited out first, so a stop never leaves a pending create.
tests/integration/iac/resize-stall-cancel.test.ts proves it on the real
engine: the stop on Pulumi's cancelling event, the lock, the preview and up
of the next scale, and that the next scale neither creates nor deletes a
server.
