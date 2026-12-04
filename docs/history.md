# Project history

This is the record of how vibecarbon got to its current shape: the design and
architecture decisions, the features added along the way, and the incidents
that forced a decision. It exists so that nobody undoes a decision because the
reason for it was forgotten.

It is high level on purpose. The code and its tests say what the project does
today. Commit messages and pull requests hold the detail. This file says why,
and what not to change back.

## How to read it

- [Standing principles](#standing-principles) are the decisions that shape
  every other one. Read these first.
- [The timeline](decisions/) is one file per decision in `docs/decisions/`,
  named `YYYY-MM-DD-<slug>.md`, so it lists in date order. Each says what
  changed, why, and, where there is a tempting way back, what not to undo.
  Search it with `grep -ril <word> docs/decisions`.
- [Added and later removed](#added-and-later-removed) lists things the project
  tried and dropped. Check it before proposing something that sounds new.
- [Problems that keep coming back](#problems-that-keep-coming-back) groups
  incidents by cause. These are the decisions most likely to be undone by
  accident.
- [Provider facts that shaped the design](#provider-facts-that-shaped-the-design)
  lists platform behavior the code depends on.
- [Dated bridges](#dated-bridges) lists compatibility code that is meant to be
  deleted, and when.

## How to add to it

Add an entry when a change makes a design or architecture decision, adds or
removes a feature, or fixes an incident whose cause someone could reintroduce.
A routine fix does not need one.

Write it in the pull request that ships the change, as a new file
`docs/decisions/YYYY-MM-DD-<short-slug>.md`. A new file per decision means two
pull requests never edit the same one:

```markdown
# YYYY-MM-DD: Short title (#PR)

What changed, in one to three sentences.

**Why:** the incident, measurement or requirement, with its numbers.

**Do not undo:** the tempting reversal, and what it would break.

**Guard:** the test that enforces it, if one does.
```

Leave out **Do not undo** and **Guard** when there is nothing to say. When a
later change replaces a decision, keep the old entry and add a line saying what
replaced it. A code comment that rests on a decision points at its file
(`Why: docs/decisions/<file>.md`) instead of retelling it. Implementation plans
are working documents: they are deleted once their feature ships and its entry
is in `docs/decisions/`.

History before the first public commit (2026-08-22) is not in this repository.
Where an entry refers to it, it says so.

## Standing principles

**Fix the cause, never pad a retry.** A retry, backoff, watchdog or tolerance
branch is a mitigation. The rule since 2026-08-16 is one mitigation per
root-cause class, with proof of the cause, and none at all for a failure the
project's own code triggers. The history behind it: one failure class once
carried seven stacked recovery layers and was still red, and six clusters of
failures were mitigated for months while their triggers stayed. When a
dependency is flaky, the first question is whether the dependency can go
(2026-08-30: "remove the dependency, never pad the ladder"). The rule itself is
in `AGENTS.md` under Mitigation Policy; every site is registered in
`docs/mitigations.yml`.

**One core stack and one mechanism in all four modes.** Compose, compose-ha,
k8s and k8s-ha run the same database, the same app image and the same
certificate method. When a tradeoff comes up, the order is speed, reliability,
simplicity, and one approach across all modes (2026-11-02). A mode-specific
mechanism needs a reason a shared one cannot meet.

**No version pins unless something named breaks.** Security fixes must reach
servers without a CLI release (2026-11-05). "Drift" alone is never a reason to
pin. The [version channel](decisions/2026-11-05-faster-deploys-the-version-channel-and-current-versions.md)
is how patches arrive.

**The template owes no backward compatibility; deployed data does.** Template
component APIs can break freely (2026-08-29). That is not licence to break a
running environment's database, backups or state.

**"Free" describes the licence, never the server.** Every mode bills to the
user's own cloud account (2026-09-01, #40).

**No 1.0 yet.** Breaking changes ship with a Compatibility note in the commit
body, not a breaking-change footer, which would cut a major release
(2026-09-01).

**Test what ships.** Verify the published package, not the checkout
(2026-09-12). Unit tests may not reach the network (2026-11-14). A check must
read real content, and a source-text guard must cover the code that runs
(2026-10-19, 2026-11-06). Real-server tests run on a fully merged main, never a
partial one (2026-11-05).

## Timeline

### Before the first public commit

The first commit (2026-08-22, version 0.39.15) is a complete tree. At that
point the project already had:

- Five providers (Hetzner, DigitalOcean, Linode, Vultr, Scaleway) and four
  deploy modes. Compose and compose-ha ran on all five. k8s ran on Hetzner and
  DigitalOcean, k8s-ha on Hetzner only.
- A template built on Supabase, with Stripe, Paddle and Polar billing and the
  add-ons observability, redis, n8n and Metabase.
- A Functional Source License with license keys.
- Certificates through DNS-01, with wildcards.
- The mitigation policy, `docs/mitigations.yml`, census tests, a mirror set
  for `registry.k8s.io` images, and a published performance table.

These decisions from before that commit still bind. Their dates come from
comments and docs that were already in the tree.

- **DNS records are never proxied, and failover is a human decision**
  (2026-03-26). Cloudflare load balancers were removed. With the proxy on,
  Cloudflare answers for the domain itself until it trusts the origin, and a
  deploy probe once got its 404 for 1,200 s. Failover is manual because a
  split-brain database is worse than a few minutes of downtime someone chose.
- **The e2e matrix runs one scenario at a time from one machine**
  (2026-06-01). Running four in parallel from one host produced failures no
  user sees: throttled state storage and a starved browser check.
- **A deploy that exits 0 has not proven it finished** (2026-07-07). A k8s-ha
  deploy ran 31 minutes, exited 0, and recorded no servers, because a promise
  never settled. A completion guard now fails any deploy whose plan did not
  reach its last step (`src/lib/deploy/completion-guard.js`).
- **Published performance numbers come only from GitHub-hosted runners**
  (2026-07-08). A slow home connection once inflated the table 20 to 40
  times. A local run never writes `docs/perf-data.json`.
- **Failover time is published only from a green run** (2026-07-18). The
  figures in `docs/technical.md` are written by the e2e renderer, never by
  hand, and are measurements, not promises.
- **Destroy reports what it left behind** (2026-07-22). A destroy once
  printed success and exited 0 with a server and two firewalls still running.
  Every failed delete now lands in a leak ledger, and exit code 2 means
  something may still be billing. `AGENTS.md` has the exit codes.
- **The session cookie is host-only** (2026-07-24). A separate short-lived
  token serves the admin proxy, so a flaw in a bundled admin tool cannot ride
  the user's session.
- **A bugfix must cover every sibling surface** (2026-07-30). About 20 real
  defects escaped in one day with every test tier green, in six classes.
  The test tiers had just been consolidated from seven to four.
  `docs/tests.md` holds the parity rule and the table of which guard a change
  needs.
- **amd64 only** (2026-07-30). Nothing enforced the architecture, so an Apple
  Silicon machine shipped an arm64 image to an amd64 server. ARM server types
  are refused everywhere. The one arm64 image is the database image, for
  local development.
- **Package managers differ by side** (2026-07-30). The CLI uses pnpm, the
  template and every generated project use npm, because running vibecarbon
  already requires `npx`. A `packageManager` pin in the template would bring
  the extra dependency back.
- **The Node floor is computed, and CI runs it** (2026-07-31). `engines.node`
  once claimed `>=20` while a runtime dependency needed `>=22.19` and threw
  on import. The floor now comes from the lockfile, and one CI job runs on
  exactly that version.
- **Never pull from `registry.k8s.io`.** It is a redirector whose Google leg
  returns 403 to datacenter ranges, and a retry lands on the same backend. It
  cost two deploys (cluster-autoscaler on 2026-07-31, the storage driver on
  2026-08-05, when one node of three lost storage). Every such image is
  mirrored to GHCR.
- **Storage volumes are tracked by id, and every listing is paginated**
  (2026-08-05). Cluster volumes are named by the platform and are not in
  infrastructure state. They were stranded three times, 14 volumes in all,
  once after a destroy that reported none left. An unpaginated listing made
  some of them invisible.
- **The state bucket is kept on destroy** (2026-08-07). Deleting it and
  recreating the same name lost writes the store had acknowledged. The
  earlier workaround, a new bucket name on every destroy, put every redeploy
  on a brand-new bucket, the least reliable kind. Only `-purge` of a
  project's last environment deletes it.
- **There is no default provider** (2026-08-08). Not for compute, DNS or the
  e2e matrix. An unknown or missing provider is an error.
- **A prompt with no terminal fails loudly** (2026-08-11). A prompt on a
  closed input neither answered nor cancelled, and a deploy exited 0 in 1.1 s
  having done nothing.
- **Our own bugs get root fixes, never retries** (2026-08-14 to 2026-08-16).
  An audit of 62 mitigation sites found that 15 of 25 failures blamed on a
  provider had no proof, and five turned out to be the project's own. See
  [Standing principles](#standing-principles).

Every entry after the first public commit is a file in
[`docs/decisions/`](decisions/).

#### 2026-12-04: `update` restarts on time, and a master pod with a copy elsewhere leaves first (#737)

Two changes to how `vibecarbon update` restarts a server
(`src/lib/update/execute.js`). The reboot timer carries
`--timer-property=AccuracySec=100ms`. And before the master or the db node
restarts, `update` deletes the pods on it whose ReplicaSet has a pod Ready on
another node, and waits until they are gone (`podsWithACopyElsewhere`). The
pods only that node can run (Traefik, the registry, the db) still restart in
place, and a worker is still drained.

**Why:** both measured on a kept Hetzner k8s rig on 2026-12-04. A systemd
timer's default accuracy is one minute, so the reboot `update` asked for
"in 2 s" started 2.0, 3.2, 14.6 and 30.3 s after the call in four tries, and
2.1 s in four of four with the flag. A CI run had shown the same as 29 s of
"shutdown" on a drained worker. The second: for 8 to 18 s after a master was
back, Traefik sent every other request to the address the app pod on the
master had before the reboot, and each one waited up to 3 s and returned 502
(5 of them in one restart) while the pod on the worker answered. The API
keeps a pod Ready at its old address until the kubelet reports again, and
both sit on the node that restarted. Four restarts without the delete had 2
to 5 such failures each; five with it had none. The delete waits because a
pod still in its preStop sleep held one shutdown for 7 s, which is downtime;
the wait is 6 s with the other pod serving.

**Do not undo:** do not drop the wait for speed, and do not widen the delete
to pods with no copy elsewhere: they restart faster in place than a
replacement can be scheduled, and with the node cordoned a replacement has
nowhere to go. It is a delete, not an eviction, on purpose: an eviction
blocks on the app's PodDisruptionBudget when the replacement cannot become
Ready, and the reboot would end the pod anyway.

**Guard:** `tests/unit/update/execute.test.ts` (the reboot command, the
delete between cordon and reboot, a failed delete stops before the reboot,
and `podsWithACopyElsewhere` case by case).

#### 2026-12-04: cloud-init reads a Hetzner k8s node's network settings once (#737)

A Hetzner k8s node writes
`/etc/cloud/cloud.cfg.d/99-vibecarbon-network-once.cfg` at first boot
(`carbon/cloud-init/k3s/_hetzner-network-once.sh`, included by `master-init.sh`
and `worker-init.sh`): cloud-init applies network settings when the server is
new and when a NIC is attached, and no longer at every boot.

**Why:** measured on a kept Hetzner k8s rig on 2026-12-04. The Hetzner
datasource re-reads the network settings at every boot, over DHCP on the
public NIC, in cloud-init's first stage. The Ubuntu 26.04 image names that NIC
`enp1s0` in its initrd and `eth0` after it, and cloud-init starts the DHCP
client in between. The client lost the NIC ("interface departed") and waited
its full 30 s in 4 of 11 master restarts, with k3s ordered after it: 73 to
76 s of downtime against 43 to 46 s. In the other restarts it either won the
race or failed at once ("interface not found", "failed stage init-local").
With the file, 14 of 14 restarts ran no DHCP in that stage, logged no failed
stage, started k3s 7 s after the kernel, and kept the public, Floating and
private addresses.

**Do not undo:** do not list `boot` in the file again to "refresh" a server's
network: nothing changes it between boots, and the refresh is the race. The
other four providers and Hetzner compose servers were not measured, so they
do not carry the file; measure before copying it. Linode's image boots with
`net.ifnames=0`, so its NIC is never renamed.

**Guard:** `tests/unit/deploy/hetzner-network-once.test.ts`,
`tests/unit/iac/cloud-init-include.test.ts`.

#### 2026-12-04: The app exits when its stdout reader is gone (#739)

**What:** `carbon/package.json` overrides `sonic-boom` to `^5.0.2` (both
override maps and the lockfile). pino 10.4.0, the newest, still asks for
`^4.0.1`.

**Why:** a k8s master that ran the app took about 90 s longer to restart. k3s
stops with `KillMode=process`, so its containers outlive it and get their
SIGTERM from systemd's last broadcast, together with the containerd shims
that read their stdout. The shims exit first. The app logs its two shutdown
lines and calls `process.exit`; pino flushes on exit, and sonic-boom 4.2.1's
`flushSync` treats every write error that is not `EAGAIN` as "sleep 100 ms
and try again", so `EPIPE` looped on the main thread and the app's own 10 s
exit timer could never fire. systemd waited its 90 s, then sent SIGKILL. On
a kept Linode rig the system call trace showed `write(1, ...) = -1 EPIPE`
every 100 ms, and the network console showed `Waiting for process: (MainThread)`
then `Sending SIGKILL` 90 s after the SIGTERM. It needs two log lines pending
at exit, which is why it hit some restarts and not others, and never a db
node, a worker with no app pod, or a standby master.

**Do not undo:** drop the override only when pino itself depends on
sonic-boom 5.0.2 or later; the test below then still passes without it.
`sync: true` on the logger would also avoid the exit flush, at the cost of a
blocking write per request.

**Guard:** `carbon/tests/unit/server/logger-exit-dead-stdout.test.ts` (a child
process logs to a closed pipe and must exit; it fails on sonic-boom 4.2.1),
`tests/unit/template/package-overrides-parity.test.ts` (the lockfile resolves
the override).

## Added and later removed

| What | Removed | Why |
|---|---|---|
| License keys, paid tiers, `activate` and `deactivate` | 2026-11-07 (#382) | Adoption over revenue |
| Supabase services and its Helm chart | 2026-10-16 (#194) | About 1.5 GB idle down to about 60 MiB |
| DNS-01, wildcard certificates, DNS tokens on servers | 2026-11-04 (#325) | DNS-01 hides its own challenge record |
| Registry backed by object storage | 2026-08-30 (#30) | Object-storage errors killed every push |
| Whole-image upload, per-node sideload, per-server registry | 2026-10-31 (#241) | The layer delta sends 0.3 MB, not 145 MB |
| Building the app on each compose-ha server | 2026-11-02 (#301) | Existed for ARM, which is excluded |
| Reseed helper pod and volume-attach repair | 2026-11-04 (#309) | The volume no longer detaches |
| Bucket rotation and shared uploads bucket | 2026-10-20 (#233) | New buckets are unreliable; data-loss paths |
| DigitalOcean k8s reserved IP | 2026-11-11 (#418) | Never moved; could fail; takeover risk |
| Vultr k8s reserved IP | 2026-11-27, before any release | Never moved; every destroy failed on it |
| Deploy blocks until the certificate is issued | 2026-10-31 (#239) | A slow authority should not fail a deploy |
| Traefik CPU limit | 2026-11-06 (#364) | One client stalled all HTTPS |
| Docker version pin | 2026-11-05 (#343) | Security fixes must arrive without a release |
| A roadmap file in the repository | 2026-09-16 (#107) | Kept elsewhere |
| n8n and Metabase add-ons | Parked 2026-11-15 (#482) | Hidden; code remains |
| Retirement guards for the hcloud autoscaler wiring, the credentials profiles and an e2e Grafana probe line | 2026-11-16 (#505) | The code they named is gone, so they could fail only on a name |
| The e2e scratch GitHub repository (`setup-repo`, `teardown-repo`, the stale-repo sweep) | 2026-11-16 (#505) | No scenario deploys in push mode, so nothing read it. Bring it back with a scenario that does |
| The template's Stripe-only webhook route, `/api/webhooks/stripe` | 2026-11-16 (#510) | `/api/webhooks/billing` handles the same Stripe events, and `configure billing` has named only that URL since the first public commit. `npm run stripe:listen` now forwards there |
| `backup -action download` and its `-source` flag | 2026-11-16 (#510) | It copied a dump file out of the database pod, and no released version wrote one: backups have been wal-g base backups since before the first public commit. `backup -l` lists them and `restore` reads them |
| Template `k8s:apply` and `k8s:delete` scripts | 2026-11-18 | Defaulted to an overlay the template does not ship |
| `carbon/src/shared/types.ts` | 2026-11-18 | Unused hand copy of the schema that had drifted |
| Per-provider k3s `*db-init.sh` scripts | 2026-11-18 | The worker script with three flags; now rendered from it |
| The GitOps deploy workflow (`deploy.yml`) and its GitHub Environment copies | 2026-11-26 | Its runner could not reach the cluster; Flux pulls instead. The cleanups #640 added for old copies went with the bridges on 2026-12-02 |
| Compatibility bridges: migrations, cleanups, repairs and refusals for what an older CLI made | 2026-12-02 (#677) | No known users. An older project is created again |
| The autoscaler's exec probe (`healthcheck.js`), its gRPC Health service and the image `HEALTHCHECK` | 2026-12-04 (#727) | A Node boot per probe starved the server it probed; the kubelet asks a loopback HTTP port |
| `floating-ip.service`, the loop that re-added the Hetzner Floating IP every 30 s | 2026-12-04 | systemd-networkd owns the address, so nothing removes it |

## Problems that keep coming back

1. **Reading object storage too soon.** A new bucket, or an object written
   seconds ago, can read as missing. Every fix removed the read. None added a
   retry. (#30, #138, #233, #352, #357, #360)
2. **Image pulls on a fresh server.** Silenced pulls, the local-only app
   image, registry quotas, single-attempt downloads, flow-label resets.
   (#240, #278, #282, #415, #442)
3. **DNS caches, including "no such name".** Never look up a name before its
   record exists, and never leave a gap between delete and create.
   (#317, #325, #337)
4. **Volume attach and detach on DigitalOcean.** Every recurrence came from
   the project's own detach. The fix was to stop detaching. (#299, #309)
5. **"Ready" that means nothing.** A socket that accepts before the real
   server starts, nodes shown Ready after they died, a container marked ready
   before it listens. (#363, #427, #448)
6. **Timeouts that do not bound.** An option that only warns, an outer limit
   shorter than the inner one, a timer that keeps the process alive.
   (#46, #230, #316)
7. **Destroy claiming or leaking the wrong thing.** Ownership by name
   substring, locks cleared without proof, a bucket called gone while the
   provider still listed it. (#225, #384, #449, #451, 2026-11-17)
8. **Checks that pass on nothing.** A check satisfied by an error page, a
   guard matching dead code, unit tests reaching real hosts, checks that were
   always skipped. (#226, #352, #439, #457)
9. **Patching an object after its apply.** A pod made in between keeps the
   old value, or the next apply and the patch roll the workload in turns.
   Every fix rendered the value into the one apply. (#306, #651, 2026-12-04)

## Provider facts that shaped the design

| Provider | Fact | Consequence |
|---|---|---|
| DigitalOcean | A VPC range must be unique across the whole account | Each cluster's range is derived from its name |
| DigitalOcean | Nameservers hide a record that was looked up before it existed | HTTP-01 for certificates |
| DigitalOcean | The API can disagree with itself for a while after a write | A 404 on a just-listed resource is not proof it is gone |
| DigitalOcean | Its resolver stalls SRV lookups for about 31 s | Package downloads turn SRV lookups off |
| Hetzner | Reading a new bucket at once starts minutes of random failures | Write first, read later |
| Hetzner | A bucket can answer "no such bucket" for 15 minutes while its listing shows it | A listed bucket is never reported as gone |
| Hetzner | An object written seconds ago can read as missing | Retention runs before the backup push |
| Hetzner | First boot can wait 120 s for the network | A slow network stage there is not project code |
| Linode | DNS has a 300 s minimum TTL | A failover can take up to five minutes to be seen |
| Linode | Released addresses are reissued within minutes | A logged address may belong to someone else |
| Linode | Labels are cut at 50 characters; every image boots as "localhost" | Find by label and id; hostnames are set at boot |
| Linode | Two VPCs may share a range | No range allocation is needed, unlike DigitalOcean |
| Scaleway | The Instance API's server prices are deprecated, and answered 0 for every type on 2026-12-01 | Prices come from the product catalog by sku; a price of 0 is unknown for every provider |
| Vultr | Nameservers remember that a name did not exist | Same rule: never look up before create |
| Vultr | A main IP cannot be detached until its server is gone, and the provider's instance delete returns first | k8s clusters have no reserved IP; the domain points at the master |
| Vultr | A fresh server can refuse NVMe block storage for good ("not compatible with this server", 400), seen on vc2-4c-8gb in ewr | The db wait stops on it after 120 s and logs Vultr's view; nothing retries |
| Vultr | Its 404 wording differs from what the provider's Read looks for, for instances, VPCs, reserved IPs and firewall rules | Those are read by id and dropped from the state before each refresh |
| Vultr | An in-place resize can leave a server on its old plan, powered off or running and not answering, while the provider waits out its hour | Every command's up stops after 20 minutes of that and names the server; nothing retries |
| All | A fresh server may inherit a spent Docker Hub quota | Core images come from the GHCR mirror |

## Dated bridges

Compatibility code that is meant to be deleted. When you add one, add it here
with a date: three months after the release that made it unnecessary. The last
column says what happens, once the bridge is gone, to a project that never ran
it. Weigh the removal against that.

| Bridge | Where | Remove after | After removal, a project that never ran it |
|---|---|---|---|
| AppArmor restriction off on k8s nodes | cloud-init for k3s | When k3s ships the upstream fix | Not a migration. It is a workaround for new nodes, and nothing old depends on it |
