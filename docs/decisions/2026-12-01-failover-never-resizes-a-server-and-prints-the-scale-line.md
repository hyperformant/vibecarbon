# 2026-12-01: Failover never resizes a server, and prints the scale line that sizes the promoted side (#643)

A k8s-ha failover never changes an existing server's size. Before its
converge it reads each standby server's role and size from the standby
stack's state, after the same refresh an up runs first
(`readStackServerSizes` in `src/lib/iac/index.js`, by the new `sizeInput`
of each server class in `create-timeout.js`). The master and the database
server keep what they run; what runs wins over `.vibecarbon.json`, and one
line says so where they differ. The workers come up on `-server-type`, else
`ha.standbyWorkerSpec`. Workers already up on another size (a rerun, a
changed `-server-type`, drift, or more than one size) are removed first by
a converge to 0 workers, which deletes and never resizes, and their Nodes
with them; then every worker comes up on the one size, so `-server-type`
always applies, except on a resume. A resumed failover (the standby
already promoted) keeps workers that all run one size, since the promoted
app may run on them: without `-server-type` a line names the scale command
that changes them later, and a `-server-type` naming another size is said
not to apply and carried into the end report (even when DNS did not move).
Workers on more than one size are drained on a resume too, and the line
says the app is down until the new ones are Ready. A resume over workers
that all run one size never ups below their count: with more than
`ha.standbyWorkerSpec.count`, it keeps them all and a line says so, and
its Ready wait and stall lines count them too. A first run, a rerun and a
drain take the spec's count. A resume whose up fails
goes back to the workers it found, never to 0: a converge to that count
deletes only the workers this run added (they are `worker-1..N` in every k8s
program), and one that added none converges nothing. The drain and the up plan from
the state the size read refreshed (`stateRefreshed`, passed only by
failover, never by its revert): the up skips its own refresh, which saves
10 to 37 s and closes the window in which a resize the provider finished
after the read reached the up's plan unseen by its preview. Every failover
converge (the drain, the up and the revert) passes
`keepServerTypes`, whose preview refuses a plan that changes an existing
server's size before the up (`ServerResizeRefusedError` in
`converge-cluster.js`). That refusal should never fire, so it calls itself
a bug, asks for a report with the log, says what changed (nothing, or only
the drained workers), and ends on the same failover's rerun line; it never
points at `vibecarbon scale`, which converges the primary first and refuses
while a failover is in flight. After a failover whose DNS moved, each role
the promoted side runs on a smaller server than the old primary did
(fewer vCPU or less RAM, and more of neither, by the provider's catalog) is
listed with both sizes, and the `vibecarbon scale` line that sizes it up:
`-type <id> -y` when that one type is what every role of both clusters
should run, else the bare command, which asks. It never suggests a
downsize, leaves out workers `-server-type` chose, and says nothing about a
type whose specs are unknown. It says to run scale once `vibecarbon deploy
<env>` has rebuilt the old primary, since scale waits for that, and that
sizing the database server restarts it once. A type the promoted region
does not sell (read from the live catalog when it can be) is said plainly
and left out. `swapHaRoles` records the promoted side's sizes as they run.
The stall hint for a failover's rerun now says it asks for no resize. A
failover stopped at its provisioning step says what the primary is in for
its mode (provisionAbortCopy): still serving on a planned first run; not
answering on an unplanned one; quiesced by an earlier run with a journal,
with `-abort` named; already replaced by the promoted standby on a resume.
It used to say "it is still serving" in every mode.

**Why:** a resize that stalls (Vultr kept a resizing server off or silent
on its old plan for an hour three times, #631 and #635) is worst during a
failover, when the app waits on the standby. The #631 review found two
ways a failover still resized: an env without `ha.standby`'s types fell
back to the top-level ones, which are the primary's; and standby workers
already up on another size (a rerun, `-server-type`, a drifted record) were
asked to take the requested one. Three more: a scale that stopped before
its save (a stalled resize, or a standby converge that failed after the
primary's) left the record behind the servers; a resize Vultr finished
after the stop is in the state only after a refresh, and the up refreshes
before it plans while the preview does not; and `swapHaRoles` recorded
`-server-type` as the promoted workers' type even where the failover kept
another, so the next deploy would have resized them. The #643 review then
found that pointing a refusal at `vibecarbon scale` was a dead end mid
failover, and that the end report could suggest a downsize.

**Do not undo:** do not read the standby's sizes from the record, or from
the state without the refresh. Do not size workers by resizing them: drain
to 0, then up. Do not drain or revert to 0 in a resumed failover over
workers that all run one size, `-server-type` or not, do not up it below
the workers it found, and do not keep the
workers its failed up added: a fresh server the provider calls running can
never answer (five hits, the latest a Vultr master on 2026-12-01), every
rerun would keep it and wait on it again, and `-server-type` does not apply
on a resume, so nothing would get past it.
Do not pass `stateRefreshed` from any other caller, from the revert, or
after a read whose refresh failed. Do not drop `keepServerTypes` from a
failover converge, the revert included. Do not give the size report a flag
scale does not have: `-type` sizes every role on both clusters, so it is
the line only when it resizes nothing but the roles it names.

**Guard:** `tests/unit/failover/failover-keep-sizes.test.ts` (the real
`convergeClusterInfra` over a fake standby stack whose fake engine diffs the
built program against the state, and whose cluster keeps a deleted
machine's Node: the up, the revert, the drain on a rerun, with
`-server-type`, and with workers on two sizes, the resume that keeps its
workers with or without `-server-type`, never ups below their count,
drains mixed ones, goes back to
them when its up fails or a worker it added never joins, the pins and no
`stateRefreshed` on that converge, a record behind the
servers, a failed read, which converges skip the refresh, and the backstop
refusing before the up, after a drain, and in the revert),
`tests/unit/iac/up-stack-state-refreshed.test.ts` (an up refreshes unless
the flag is set; the read always refreshes and says whether it finished),
`tests/integration/iac/resize-stall-every-command.test.ts` (the real
engine: after a resize the cloud finished late, the read reports the size
the server runs while the unrefreshed state still says the old one, and an
up built on what it read, without a second refresh, resizes nothing),
`tests/unit/iac/converge-cluster.test.ts` (the refusal, an update that
keeps the size, off for scale, and the flag passed only when set),
`tests/unit/iac/server-create-timeouts-census.test.ts` (every program sets
each server's size in `sizeInput`, from its own role's type),
`tests/unit/iac/resize-stall.test.ts`, `tests/unit/deploy/failover-sizes.test.ts`
(every line, lowercase and dash-free; never a downsize),
`tests/unit/deploy/k8s-ha-failover-mixed-types.test.ts` (the swap records
the master and database server as they run, and the redeploy builds on
them), `tests/unit/failover/failover-state-matrix.test.ts` (provisioning
knows a resume; the abort's words in each mode) and
`tests/unit/failover/pilot-flow.test.ts` (where the report prints, and when
it does not, a resume's kept-out `-server-type` included).
