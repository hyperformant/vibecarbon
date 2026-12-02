# Measuring and publishing RTO/RPO (HA failover)

How the published RTO/RPO guarantees in [docs/technical.md](./technical.md#guarantees-k8s-ha)
are measured, what each figure maps to in the e2e metrics database, and how to
refresh them after a record run. The published block is rendered by
`pnpm test:e2e:rto-rpo` (`tests/e2e/metrics/rto-rpo.ts`), never edited by hand.

## Where the measurements come from

Every e2e run records into `tests/results/e2e.db` (SQLite; schema in
`tests/e2e/metrics/db.ts`):

- **`steps`**: wall-clock per lifecycle step (`failover`, `verify-failover`, …)
  per scenario (`mode` = `k8s-ha`, `compose-ha`, …).
- **`perf_substep`**: sub-stage timings parsed from the CLI's
  `[perf] <name> <ms>ms` stderr lines (`VIBECARBON_PERF=1`, forced on by the
  e2e harness), keyed to the parent step.
- **`verifications`**: named post-step checks
  (`tests/e2e/checks/`), including the replication/continuity battery.

CI record runs (the **E2E Perf Run** workflow, `e2e-us-perf.yml`) upload `e2e.db` as an
artifact, so figures can be rendered from the exact db that produced the
README perf table.

The e2e `failover` step runs `vibecarbon failover` against a **healthy
primary**, i.e. the **planned-switchover** path, with **real** standby worker
provisioning (pilot-light), the quiesce, the WAL catch-up gate, promotion,
app-tier scale-up, the readiness gate, and the DNS flip. That is the
customer-identical path (no shortcuts, per house e2e rules).

## Metric mapping

| Published figure | Source | Exact query (`sqlite3 tests/results/e2e.db`) |
| :--- | :--- | :--- |
| Failover command wall-clock (incl. provisioning) | `steps.duration_ms`, `name='failover'` | `SELECT s.duration_ms FROM steps s JOIN scenarios sc ON s.scenario_id=sc.id WHERE sc.mode='k8s-ha' AND s.name='failover' AND s.status='pass' AND sc.run_id='<run>';` |
| - worker provisioning (IaC 0→N) | `perf_substep` `failover.provisionWorkers` | `SELECT p.duration_ms FROM perf_substep p JOIN steps s ON p.step_id=s.id JOIN scenarios sc ON s.scenario_id=sc.id WHERE p.name='failover.provisionWorkers' AND sc.run_id='<run>';` |
| - standby db promotion | `perf_substep` `failover.promoteStandby` | same as above with `p.name='failover.promoteStandby'` |
| - remainder (quiesce, catch-up gate, wal-g write-guard move, app scale-up, readiness gate, DNS flip) | derived: total − provisioning − promotion | arithmetic over the three queries above |
| Planned outage-side upper bound | derived: total − provisioning | see below |
| Post-failover verification | `steps.duration_ms`, `name='verify-failover'` | same as the first query with `s.name='verify-failover'` |
| Planned RPO = 0 evidence | `verifications` `replication_failover_continuity` | `SELECT v.status FROM verifications v JOIN steps s ON v.step_id=s.id JOIN scenarios sc ON s.scenario_id=sc.id WHERE v.check_name='replication_failover_continuity' AND sc.run_id='<run>';` |

Notes:

- **`cli.failover.total`** (also in `perf_substep`) is the CLI-internal
  wall-clock; the step duration is the harness-observed one (slightly larger:
  process spawn + teardown). The step duration is published: it is the
  outside view.
- The IaC layer nests its own markers inside provisioning
  (`scale.k8s.<env>-standby.upStack` etc.). They are *components of*
  `failover.provisionWorkers`. Never add them to the total.

## What each guarantee means

**Planned-switchover RTO.** The customer-visible outage opens at the quiesce
step (*after* provisioning has already secured capacity) and closes when
the promoted app tier serves and DNS propagates. It is bounded by
`failover total − failover.provisionWorkers` (the bound also contains the
pre-quiesce preflight, so it errs high, the honest direction for a
guarantee) **plus DNS propagation**, itself bounded by the 60s record TTL the
failover flip writes.

**Unplanned-failover RTO.** The outage begins at the failure itself, before
the command runs. The command-side recovery is the same dominant cost
structure as the measured planned path (provisioning + promotion + scale-up +
gate + DNS; it *skips* quiesce and the catch-up gate, and adds a best-effort
old-primary scale-down), so the measured planned wall-clock is published as
the command-side figure, plus failure-detection time (operator-dependent:
failover is deliberately manual) and DNS propagation. The e2e cannot ethically
measure detection time; it is named, not numbered.

**Planned RPO = 0.** By construction, on both k8s-ha and compose-ha. Before
the promote, the failover fences writes on the old primary at the database:
`ALTER SYSTEM SET default_transaction_read_only = on`, a reload read back as
applied, and every client session opened before the fence terminated and
proven gone. Stopping the app tier first (the k8s quiesce, proven by its pods
being gone; `docker stop` of the app and of any add-on that writes to the
primary database on compose) is
the outward signal; the database fence is the guarantee. Only then is the
primary's WAL position final: the shared catch-up gate
(`waitForStandbyCaughtUp` in `src/lib/deploy/replication.js`) captures it and
refuses to promote a standby that has not replayed it, and the failover
journal records it. A standby that is not streaming is reseeded from the fenced
primary instead, and is proven free of the copied fence before it is promoted.
A failover that aborts before anything could promote lifts the fence; after a
completed failover the retired node stays read-only. The fence is recorded
(`ha.writeFence`) before it is applied, so a run interrupted before its
journal leaves a marker: the next `vibecarbon failover` or `vibecarbon deploy`
lifts it, deploy also checks the primary takes writes after bring-up, and
`vibecarbon status` shows a write-fenced primary. Evidenced per run: the e2e
writes a marker row on the old primary immediately before failover and asserts
it survived onto the promoted primary (`replication_failover_continuity`). The
renderer **refuses to publish** figures from any run where that check is
missing or failed.

**When the old primary comes back.** The failover classifies itself from the
standby's side: a standby still receiving fresh WAL (under 60 s old) means the
primary is alive behind a partition, so failover refuses unless you pass
`-force-unplanned`. Once the roles are swapped, the old primary is the
*retired* side. It is fenced by markers it enforces itself:

- every backup script refuses on it (`retired node: backups refused`, exit 1);
- its database is read-only;
- its writers are at zero (on k8s, after its Flux Kustomizations are suspended);
- its wal-g role file reads `standby` (`/opt/<project>/.vibecarbon-role/walg-role`
  on compose; on k8s, `/var/lib/vibecarbon/role/walg-role` in the db container,
  backed by the `vibecarbon-db-role` intent ConfigMap).

The fence is applied whenever the CLI reaches the node: by the failover itself
if the node answers, otherwise by the next `vibecarbon status`, `failover` or
`deploy`. **When a dead old primary comes back, run `vibecarbon status <env>`
(or `vibecarbon deploy <env>`) right away**, so its fence lands before its
nightly backup or WAL archiver can push. Its row in `status` shows its pg_wal
size, which grows while archiving is refused. `vibecarbon deploy` rebuilds it as
the new standby, and the fence comes off only once it streams.

**Unplanned RPO = replication lag at failure.** Not a per-run e2e figure: it
is whatever WAL was in flight when the primary died. It is evidenced two ways:

- *Mechanism*: the e2e `replication_streaming` and
  `replication_data_propagation` checks prove the stream carries data within
  budget on every green run.
- *Operations*: `vibecarbon status <env>` prints a live replication-lag line
  (primary `pg_stat_replication` byte lag via `pg_wal_lsn_diff`, plus the
  standby's last-replay position). That number *is* the unplanned RPO
  exposure at any moment, and monitoring it is the published guidance.

## Rendering and publishing

```bash
# From a CI record run: download the artifact, then
gh run download <actions-run-id> -n <artifact-name> -D /tmp/record-run
pnpm test:e2e:rto-rpo -- --run latest --db /tmp/record-run/e2e.db \
  --regions "ash→hil" --gh-run <actions-run-id> --write
```

`--write` re-renders the block between the
`<!-- BEGIN:rto-rpo-figures -->` / `<!-- END:rto-rpo-figures -->` markers in
`docs/technical.md` in place (print-only without `--write`). Review the diff,
then commit.

**Publication gates** (all enforced by the renderer, which fails closed):

1. The scenario must be green, with green `failover` **and** `verify-failover`
   steps.
2. `replication_failover_continuity` must be recorded and passing.
3. House marketing rule: **HA claims stay pinned to the latest green e2e
   matrix.** A green single-scenario run may render figures (mirroring the
   README perf-table row-patch precedent), but the output flags it and the
   provenance line says so. Confirm the latest full matrix is green before
   shipping the claim.

## Instrumentation gaps (owed to the failover path owners)

Only two `[perf]` markers exist inside `vibecarbon failover` today
(`failover.provisionWorkers`, `failover.promoteStandby`), so quiesce, the WAL
catch-up gate, the wal-g write-guard move, app-tier scale-up, the readiness
gate, and the DNS flip are published as one **remainder** bucket. That is
sufficient for the guarantees (the outage bound needs only
total − provisioning), but a finer four-way breakdown wants markers in
`src/failover.js` at these seams: `failover.quiesce`, `failover.catchUp`,
`failover.reseed`, `failover.walgRoleMove`, `failover.appScaleUp`,
`failover.readinessGate`, `failover.dnsFlip`. `perfTimer` is zero-overhead
when `VIBECARBON_PERF` is unset. Until then, the DNS-propagation tail is
evidenced by the `verify-failover` gate log line
(`Waiting for <domain> to resolve to promoted IP …`) and bounded by the 60s
TTL.

## How the e2e verifier treats the DNS-propagation tail

The tail above is a property of the *client's* resolver chain, not of the
deployment: every resolver that answered for the domain just before the flip
keeps serving the retired address until its cached record expires. The
`verify-failover` step therefore splits its assertions in two, and neither one
measures the runner's own cache:

- **Does the promoted side serve?** The step's HTTP checks run under a
  resolution pin (`tests/e2e/utils/dns-pin.ts`, both HA modes) that dials the
  address the flip wrote directly (the promoted node on `compose-ha`, the
  promoted cluster's ingress IP on `k8s-ha`: its floating IP, or a
  DigitalOcean master's own address) while keeping the domain in the
  `Host` header and the TLS SNI, so name-based routing and certificate
  validity are still fully asserted, but a mid-TTL cache cannot redirect a
  check onto the retired side. Before the pin, that is exactly what happened:
  the battery split, some checks reaching the promoted side and passing while
  others hit the stopped app tier on the retired one (hetzner/compose-ha,
  2026-08-11; linode/k8s-ha, 2026-11-15, inside Linode's 300 s TTL).
- **Did the flip publish?** The `dns_failover_flip` verification queries the
  zone's **authoritative nameservers** (which hold no cache of their own zone)
  and asserts the A record now carries that same address, on both HA modes.
  The DNS-provider read-back check asserts it through the provider's API too.

The propagation gate log line above is retained as the (now advisory) record of
how long the runner's public resolvers took to converge. `verify-deploy` and the
other verification steps are deliberately **not** pinned: that path is the
customer cold path, and pinning it would hide an unpublished record.

## Compose-HA after a failover

`vibecarbon failover` on a `compose-ha` environment promotes the standby,
repoints DNS, and records the swap by exchanging `ha.primary` and `ha.standby`,
which name the stack serving each role (`swapHaRoles` in
`src/lib/deploy/failover-guard.js`, the one swap both HA tiers use). The
`servers[]` entries carry their stack and no role, so they are untouched. The
Pulumi stacks keep their birth identity (the promoted
node is still stack `<env>-standby`, the retired node still `<env>-primary`),
and so do the WireGuard tunnel addresses: the `-primary` stack's node keeps
`10.99.0.1` whatever its role, because re-addressing would recreate the serving
primary's database.

To get back to two nodes, run `vibecarbon deploy <env>`. It rebuilds the
retired node as the new standby, with no downtime. Deploy reads the pair from
`ha.primary` / `ha.standby` (`resolvePair` in `src/lib/cli/resolve-primary.js`,
and `src/lib/deploy/compose/ha-role-swap.js`): the promoted node keeps
serving as the primary and its database is never stopped, restarted or
reseeded; the retired node's app tier is held at zero, and it is reseeded from
the promoted node over the promoted node's own tunnel address. It refuses, with
the cause, while a failover is still in flight (rerun `vibecarbon failover
<env>` first), while the promoted node is still in recovery, and while DNS
does not point at the promoted node yet. A deploy that fails part way leaves
the environment swapped and degraded, and rerunning it resumes. Every later
deploy of the pair stays role-aware, and skips the reseed while the standby
streams.

Until that deploy has verified streaming, a second `vibecarbon failover` is
refused before any ssh call (the retired node is frozen at the failover and
replicates nothing) and names `vibecarbon deploy <env>`. Once the deploy has
reconverged the pair, failover works again in either direction.
`vibecarbon restore` on a failed-over pair restores the primary and leaves the
standby re-seed to `vibecarbon deploy <env>`, which rebuilds it by role.

What the environment's DR posture actually is while it sits in that state:

- It is serving from **one** node. There is no standby and no streaming
  replication, so a second node loss is unprotected.
- Backups continue from the promoted node **provided the write-guard move
  succeeded**. Failover moves the wal-g write-guard onto it
  (`restoreComposeWalgRole`) and a promoted Postgres archives on the new
  timeline in the same lineage folder (one database, one system identifier
  under the environment's `WALG_S3_PREFIX_BASE`), so base backups and WAL archiving
  are continuous across the failover: RPO for a *further* loss is then still
  bounded by the archiving cadence, recoverable via `vibecarbon restore <env>`.
  That move is proven, not assumed: `vibecarbon failover` exits **non-zero** if
  it did not land, so a failover that reported success is your evidence. A
  failover that exited non-zero is not: treat the environment as unbacked-up
  until you have verified it.
- `restore`, `scale` and `status` read the roles through `resolvePair`, so they follow the
  promotion correctly, and so does `deploy` (the reconverge above). `backup`
  resolves `servers[0]` (`serverIp: 'first'`), which post-failover is the
  **retired** node, so take on-demand backups against the promoted node until
  that path is role-aware. Do not assume a `backup create` against the retired
  node is harmless: demoting its write-guard is best-effort (failover warns and
  continues if the demote fails), and a retired node whose wal-g role file still
  reads `primary` would push a **stale base backup** into the shared prefix.
  Check the role file on the retired node before running any manual backup
  there: `cat /opt/<project>/.vibecarbon-role/walg-role` on compose, or
  `kubectl -n vibecarbon exec db-0 -c db -- cat /var/lib/vibecarbon/role/walg-role`
  on k8s. It must print `standby`.

k8s-HA records its pair the same way, and the same `swapHaRoles` swaps
`ha.primary` / `ha.standby` wholesale (each carries its own `.stack` and its
cluster's addresses and types), the
orchestrator derives `haStacks` from them, and the reconverge deploy documented
under "Recovery & Fail-back (k8s-ha)" in `docs/deploy-hetzner.md` is a green e2e
step.

## Current datapoint

First CI record run, 2026-07-18: **E2E US Perf Run** (GitHub Actions run
29629518169, artifact `e2e-us-perf-29`), `k8s-ha` single-scenario, ash→hil:
failover step **3m 25s** (204,626 ms) including real worker provisioning
(2m 23s), promotion 8.1s, remainder 54s, outage-side bound **1m 2s**,
`replication_failover_continuity` pass. The published block in
`docs/technical.md` was rendered from that artifact's `e2e.db` by the exact
command above.

---

## Disaster-recovery runbook: fresh cluster from S3 (`vibecarbon deploy -restore`)

For when a region or cluster is lost outright (no standby to fail over to), or
when seeding a brand-new environment from a production backup. This path is
**k8s / k8s-ha only**. For restoring into an *existing* environment (any mode,
including compose), use `vibecarbon restore` instead.

### Step 1: confirm what's in S3

List the wal-g base backups available for the environment (read-only, no
changes). The list is read from the backup bucket's stop sentinels, so it
needs the bucket's credentials in your shell (the provider's object-storage
variables, e.g. `HETZNER_ACCESS_KEY` and `HETZNER_SECRET_KEY`), and no server
has to be up:

```bash
vibecarbon restore <env> -l     # or: vibecarbon backup <env> -l
```

The newest base backup plus the continuous WAL archive after it define your
recovery window: `latest` replays to the end of the WAL stream; a PITR
timestamp can land anywhere inside the window.

### Step 2: stand up a fresh cluster seeded from the backup

```bash
# Replay everything (latest base backup + all archived WAL):
vibecarbon deploy <env> -mode k8s -restore latest -y

# Or point-in-time (ISO-8601, replay stops at the target):
vibecarbon deploy <env> -mode k8s -restore 2026-08-05T14:30:00Z -y
```

### What actually happens

1. Pulumi provisions fresh nodes, firewalls, and S3 bindings as on any cold
   deploy; the restore marker is stamped into the `vibecarbon-infra-secrets`
   Secret: `RESTORE_BACKUP` (the exact base backup the CLI resolved from the
   bucket), `RESTORE_RECOVERY_CONF` (the recovery settings, rendered by the
   CLI) and `RESTORE_TARGET`. All empty on normal boots, making the next step a
   no-op.
2. The database StatefulSet's `walg-restore` init container
   (`carbon/k8s/base/db/statefulset.yaml`) sees `RESTORE_BACKUP` and runs
   `wal-g backup-fetch` of that backup into a staging directory beside the
   live data (with retries for stale storage frontends). Only a complete
   fetch is swapped in; the live data moves aside to `.vc-prev` and stays
   until the restored database has promoted and proved writable. A boot that
   finds a swap half done refuses with `restore interrupted; rerun vibecarbon
   restore`.
3. It then configures archive recovery: `restore_command = 'wal-g wal-fetch …'`
   pulls WAL segments back from S3, `recovery.signal` puts Postgres into
   archive recovery pinned to the base backup's own timeline, and (for PITR)
   `recovery_target_time` stops replay at the requested instant. On reaching
   the target (or the end of WAL), Postgres promotes to read-write.
4. The migrate step (the compose `app-migrate` one-shot, the k8s `migrate`
   init container) applies the migrations once the restored database accepts
   connections, before the app starts. The restored dataset carries its
   migration ledger, so only migrations newer than the backup run (none, when
   the backup came from the same release). The app's super-admin creation also runs at
   startup and is idempotent against restored data.
5. The app tier rolls out normally and the deploy finishes with the standard
   public health probe.

RPO for this path is bounded by WAL archiving cadence (continuous archiving +
the scheduled base backups); RTO is the cold-deploy time of the tier plus WAL
replay, so it grows with how much WAL sits between the base backup and the
target.
