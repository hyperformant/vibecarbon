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
- [The timeline](#timeline) is chronological. Each entry says what changed, why,
  and, where there is a tempting way back, what not to undo.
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

Write the entry in the pull request that ships the change:

```markdown
#### YYYY-MM-DD: Short title (#PR)

What changed, in one to three sentences.

**Why:** the incident, measurement or requirement, with its numbers.

**Do not undo:** the tempting reversal, and what it would break.

**Guard:** the test that enforces it, if one does.
```

Leave out **Do not undo** and **Guard** when there is nothing to say. When a
later change replaces a decision, keep the old entry and add a line saying what
replaced it. Implementation plans are working documents: they are deleted once
their feature ships and its entry is here.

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
pin. The [version channel](#2026-11-05-faster-deploys-the-version-channel-and-current-versions-343)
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

### 2026-08: first public releases, DigitalOcean k8s-ha

#### 2026-08-22: CI credential names are the names the code reads

The workflow rename map was deleted. A secret's name is the environment
variable name.

**Why:** three naming styles and 32 renaming expressions in one workflow. A
wrong row authenticates as nobody and fails far from the cause.

**Do not undo:** do not add a translation layer between stored secrets and the
names `src/` reads.

#### 2026-08-22: Git hooks and the publish suite never run in CI

Both git hooks exit early when `CI` is set, and `prepublishOnly` skips the
suite there.

**Why:** a release died when semantic-release's own version commit ran the
pre-commit lint, and the next died in `prepublishOnly`. `release.yml` already
refuses to publish unless tests are green for the commit, so gates inside the
publish add only ways to fail.

#### 2026-08-23: An image pull is never silenced, and `up` never builds implicitly

The compose-ha pre-pull became one loud pull that leaves out the local-only app
image.

**Why:** the pull had been silenced four layers deep. Unsilenced, it failed in
11.5 s on "pull access denied" for the app image, and one hard failure aborts
every sibling pull. Green runs had been winning a bandwidth race.

**Do not undo:** this came back twice (#278, #282) when a new service used the
local image. Any service on the local-only image must be left out of pulls.

#### 2026-08-23: sshd accepts a deploy's connection fan-out

Every server raises `MaxStartups` and `MaxSessions` and reloads ssh.

**Why:** Ubuntu's default drops unauthenticated connections past ten. A deploy
opens more, and three subsystems died on connection resets.

**Do not undo:** reload ssh in cloud-init, never restart it. A restart cuts
cloud-init's own session.

#### 2026-08-25: Each migration file applies in one transaction

**Why:** a production deploy left a migration half applied
(`docs/rca/2026-08-25-migration-drift.md`).

**Do not undo:** no statement that refuses a transaction (such as
`CREATE INDEX CONCURRENTLY`) in a migration.

#### 2026-08-27: k8s-ha on DigitalOcean

The standby is the same k8s program in a second region, and failover is a DNS
change. k8s-ha became provider-generic: two k3s clusters, a WireGuard tunnel,
and a DNS flip.

**Why it needed new design:** DigitalOcean rejects a second VPC with a range
already used anywhere in the account, so each cluster's range is hashed from
its name. The database's first boot runs a temporary server that listens on
the Unix socket only, so a socket readiness check passed and the next query
failed.

**Do not undo:** do not give DigitalOcean a fixed VPC range. Database readiness
checks in the k8s path use TCP (`-h 127.0.0.1`), never the socket.

**Guard:** `tests/unit/deploy/k8s-readiness.test.ts`.

#### 2026-08-28: One certificate issuer per HA environment

Only the side DNS points at orders certificates. The k8s standby uses a
self-signed issuer, and failover re-points it. The compose standby's ACME
client is disarmed.

**Why:** both sides ordered certificates for the same names and overwrote each
other's challenge records.

**Do not undo:** this outlived the move to HTTP-01. A standby that tries to
validate burns Let's Encrypt's five failed validations per hostname per hour.

#### 2026-08-28: The health probe resolves through public DNS itself

**Why:** the system resolver cached a "no such name" answer for the zone's
minimum (3,600 s on Hetzner DNS), and a healthy deploy failed 118 probes.
`dns.setServers` does not affect `fetch`.

**Do not undo:** do not go back to `dns.setServers`. Each public resolver is
asked separately (#317, #337), because one "no such name" in a shared list is
treated as final.

#### 2026-08-28: Hetzner DNS records change atomically

**Why:** delete then create left a gap that served an empty answer, which a
resolver cached for an hour.

#### 2026-08-28: The state backend follows the state bucket's own region

**Why:** a region-scoped object store serves a bucket only at its region's
hostname. A scenario changed region and every state operation returned
NoSuchBucket.

#### 2026-08-29: A failed e2e run files an issue, and only infrastructure failures retry

**Why:** one provider's leg failed four runs in a row and left no trace for six
days.

**Do not undo:** a code failure or an unknown failure fails on the first
attempt. Every retry-eligible reason must own a root-cause class in
`docs/mitigations.yml`.

#### 2026-08-30: The in-cluster registry lives on the master's disk, not object storage (#30)

**Why:** Hetzner object storage returned NoSuchBucket to the registry while the
registry itself answered healthy, and every image push died. The registry is a
transport cache and needs no durability.

**Do not undo:** do not put any object storage in the image path.

### 2026-09: telemetry, licensing, configuration

#### 2026-09-01: PostgreSQL 17 and one static wal-g build (#38)

**Compatibility:** PostgreSQL 15 data and backups are not forward compatible.
Existing environments stayed on their image. This was deliberately not a major
version.

#### 2026-09-01: Anonymous CLI telemetry, opt-out (#41)

Every command sends an anonymous event, prints a cached update notice, and
sends a sanitized crash report on failure. `vibecarbon telemetry on|off|status`
controls it.

**Do not undo:** a telemetry failure must be unobservable: no throw, no changed
exit code, no extra output. Never send raw arguments, environment values,
hostnames or project names. `DO_NOT_TRACK`, `VIBECARBON_TELEMETRY_DISABLED=1`
and `CI` all switch it off.

#### 2026-09-01: An outer timeout must outlast the inner one (#46)

**Why:** a 120 s ssh timeout killed a package install that was inside apt's
300 s lock wait. This was the third case of an outer bound shorter than the
work inside it.

#### 2026-09-12: The template's `.gitignore` ships as `_gitignore` (#79)

**Why:** npm strips `.gitignore` from every tarball, so `vibecarbon create`
from npm had been broken since the first public release. Every test ran from
the checkout.

**Do not undo:** do not rename `carbon/_gitignore` back, and do not drop the
tests that run the real tarball.

#### 2026-09-12 to 2026-09-16: License keys and paid tiers (#96, #103)

Tiers became per-project subscriptions, and one key was bound to a project at
`activate`.

**Replaced by:** the [MIT relicense](#2026-11-07-mit-licence-no-keys-no-paid-tiers-382),
which removed all of it. One principle survives: a string that lives in a
repository may prove something, but must never be enough to do something.

#### 2026-09-15: Fixes from a production move (#98, #100)

Deploy now stops before provisioning when `.env` lacks keys compose requires.
A `-confirm` flag gates production. Restore runs `ANALYZE`.

**Why:** a deploy provisioned a server and moved DNS before compose refused to
start, five minutes into an outage. After a restore every table's live-row
count read zero until analyzed, which looked like data loss.

#### 2026-09-16: `upgrade` never undoes the CLI's own edits (#105, #107, #438)

**Why:** `upgrade` reverted edits `create` and `configure` had made, and once
left an old Flux file that applied an unfilled image placeholder.

**Do not undo:** any edit the CLI makes to a template file after create must
be registered in `src/lib/template-edits.js`.

#### 2026-09-16: The roadmap is not kept in this repository (#107)

#### 2026-09-19: `status` reports real container health (#110)

**Do not undo:** health comes from container state, never from the last
deploy's exit status.

#### 2026-09-20: Operator configuration is validated before anything is provisioned (#112)

One registry (`CONFIG_KEYS`) describes every operator value. Deploy checks the
shape before any provider call, and `status` shows the same check.

**Rejected:** verifying a credential by calling the provider (shape only), and
tight patterns for formats a vendor does not document.

**Do not undo:** never print a value in a problem message, only its name,
expected shape and length. Do not move keys between `.env` (goes to the
server) and `.env.local` (never leaves the machine).

#### 2026-09-21: One dotenv dialect (#132)

One module reads and writes every `.env` file, using only the grammar that
Node, Docker Compose and Vite all read the same way. A value none of them can
hold is refused at the prompt.

**Why:** the old quoting produced values every parser truncated.

**Do not undo:** never parse `.env` text by hand or build a `KEY=value` line
yourself.

**Guard:** `tests/unit/lib/dotenv-dialect-census.test.ts`.

#### 2026-09-21: `vibecarbon ?` tells you what to do next (#133)

### 2026-10: the lean stack and the October review

#### 2026-10-12: Local stacks survive a deleted or renamed project (#168)

Dev containers use `restart: on-failure:5`. `up` pins the compose project name
so a rename keeps its database. `down -orphans` removes leftovers.

**Why:** a deleted project's dev stack crash-looped for three weeks, with more
than 2,000 restarts.

**Accepted cost:** after a reboot you run `vibecarbon up` again. Production
keeps `unless-stopped`.

**Do not undo:** do not send the pinned project name to servers.

#### 2026-10-12: The CLI documents itself (#175)

Each command's `SPEC` is the only place its interface is written. Help, the
docs tables, the README tables and the `AGENTS.md` command block are generated
from it.

**Why:** a new flag shipped with correct help and no documentation.

**Guard:** `tests/unit/docs/cli-docs-generated.test.ts`.

#### 2026-10-16: Supabase replaced with Postgres and libraries (#194)

The template now runs its own Postgres 17 image, Better Auth in the app
process, Drizzle with per-request row-level security, and uploads through
signed object-storage URLs. The Supabase services are gone: Kong, GoTrue,
PostgREST, Realtime, Storage, Studio, the connection pooler and edge
functions. On k8s the database is its
own StatefulSet.

**Why:** local infrastructure idles at about 60 MiB, down from about 1.5 GB.

**Rejected:** compatibility code for old secrets, database builds on servers,
and public database ports.

**Compatibility:** deploy refuses to run over a database the old stack made.

**Do not undo:** cookie sessions need the origin check on every mutating
`/api/*` route. The admin proxy cookie must never carry the session token.
Do not give the modes different core stacks.

#### 2026-10-16: An authorization guard must agree with the handler it protects (#178, #224)

**Why:** a billing endpoint returned another organization's subscription. The
guard checked membership only for one value of a selector, and the handler
took the privileged path for every other value.

**Do not undo:** parse a selector once against an allowlist, and reach the
privileged branch by an explicit match, never by elimination. This rule ships
in every generated project's `AGENTS.md`.

#### 2026-10-19: Hetzner removed its datacenter fields (#225)

**Why:** the fields went away upstream on 2026-07-01 and 2026-10-01. Region
lookups had returned nothing since July, which silently dropped other
projects' servers from destroy's safety check.

**Do not undo:** the foreign-server scan fails closed when it cannot read a
region.

#### 2026-10-19: A check reads real content, never just a response (#226)

**Why:** every k8s Grafana "pass" had been the app's own page, and compose
passed on a 401.

#### 2026-10-20: Server creation is bounded at 15 minutes (#230)

**Why:** a provider left a create at zero progress for more than 70 minutes
with no output. Healthy creates take 30 to 68 s.

**Guard:** `tests/unit/iac/server-create-timeouts-census.test.ts`.

#### 2026-10-20: Storage bucket layout (#233, #421)

One uploads bucket per environment, created on first deploy and reused
forever. One state bucket per project. One backups bucket per project and
storage region (the region part came in #421). Destroy is scoped to its
environment.

**Why:** every redeploy and restore used to create a fresh bucket, and a new
Hetzner bucket is unreliable for minutes. The old layout also had data-loss
paths: destroying one environment deleted every environment's uploads.

**Rejected:** one bucket per project with a key prefix per environment (built
first, reworked before merge), and migration code for old bucket names (it
fails closed instead).

**Do not undo:** never create or rotate a bucket on a redeploy or restore. An
environment whose recorded bucket differs from the derived one stops; it never
re-points at an empty bucket.

#### 2026-10-25: The app holds only the credentials it needs (#234)

The app container gets one allowlisted environment file instead of the
server's whole `.env`. On k8s the Secret is split into app and infrastructure
secrets.

**Why:** the app held the cloud API token and the add-ons' database passwords.

**Known limit, stated on purpose:** where the provider cannot scope an
object-storage key (Hetzner by default, Scaleway, Vultr), a compromised app can
still read and delete uploads, backups and state. See
`docs/research/2026-10-object-storage-key-scoping.md`.

**Do not undo:** a key the app reads must be in `APP_RUNTIME_KEYS`. The app
process never holds the database owner password or runs migrations.

#### 2026-10-25: A published runtime base image and GHCR mirrors (#240)

**Why:** Docker Hub rate-limits anonymous pulls per address, and a fresh cloud
server often inherits a spent quota.

**Do not undo:** a third-party image on a deploy path goes through the mirror
set. A new GHCR package starts private and must be made public before code
uses it.

#### 2026-10-31: Failover acts only on proof (#235)

Promotion needs proof that the target is a caught-up replica. A journal
records each step. A planned failover fences writes first. A returning old
primary fences itself: read-only, no backups.

**Why:** a review found ten ways to promote stale or empty data, or to report
a half-finished failover as done.

**Do not undo:** do not infer "already promoted" from recovery state. Do not
report a failover done before the DNS record reads back. Once a promote is
issued, nothing un-fences on an unclear outcome.

#### 2026-10-31: Backups and restores prove themselves (#237)

Restore stages the backup beside the live data and keeps the original until
the restored database passes a write check. Each database lineage has its own
archive folder. Every promotion ends with a fresh base backup.

**Do not undo:** never delete data before the restore point is proven to
exist. A skipped backup is not a success. WAL archiving holds a segment when
the bucket fails; it does not drop it.

#### 2026-10-31: Add-ons declare how they behave on a standby (#236)

**Do not undo:** the compose file list must never depend on role, because a
role-dependent list would recreate the database on every promotion.

#### 2026-10-31: The k8s-ha standby copies the primary's image (#238)

A short-lived relay carries the image over the tunnel, and both sides check
the digest.

**Accepted risk:** the relay is unauthenticated for the length of the copy. It
admits one address and is deleted afterward either way.

#### 2026-10-31: Certificates are reused, and first issuance does not block (#239)

Issued certificates are saved to the backups bucket and restored on deploy,
failover and scale. A first deploy finishes with TLS pending and retries on a
timer.

**Why:** a slow certificate authority should not fail a deploy, and reissuing
spends rate limit.

**Do not undo:** a restore never overwrites a better live certificate. A
standby never writes a snapshot. On k8s the restored Secret needs
cert-manager's label, or cert-manager reissues at once (#305). Do not patch
cert-manager after applying it (#306).

**Guard:** `tests/unit/deploy/cert-manager-no-post-apply-patch-census.test.ts`.

#### 2026-10-31: The app image travels as a layer delta (#241)

The app builds from the published runtime base. The operator sends only the
layers the target lacks. Compose and k8s share that one path. On k8s the image
goes once to the master's registry and every node pulls from there.

**Why:** a first deploy sends 0.3 MB instead of 145 MB. A code-only change
sends about 10 KB.

**Do not undo:** no whole-image uploads, no per-node sideload, no build on a
server (except direct mode, when the operator has no Docker).

**Guard:** `tests/unit/deploy/image-delivery-census.test.ts`.

#### 2026-10-31: Default sizes are the cheapest in-stock servers that fit (#242)

Each provider declares candidate types per role. The deploy picks the cheapest
one the live catalog sells that meets a measured memory floor, and records it.

**Do not undo:** a redeploy never resizes, moves or refuses an environment
because prices or stock changed. Recorded choices always win.

The compose floor moved from 4 GB to 2 GB on 2026-12-02 (below).

### 2026-11: certificates, speed, MIT, Linode k8s

#### 2026-11-01: Cloud-init changes never replace a data-holding server (#281)

DNS, builds and pulls now overlap, and add-ons start off the critical path.

**Do not undo:** every server that holds data ignores user-data changes, so an
edit to a boot script can never replace a server and wipe its database.

#### 2026-11-02: compose-ha builds once, locally (#301)

**Why:** building on each server cost 117 s. The reason for remote builds was
ARM, which has been excluded since 2026-07-30.

#### 2026-11-03: Both sides of an HA pair run the same CPU class (#312)

The pair uses the best class both regions sell.

**Why:** a standby on a slower class took about twice as long to deploy.

**Do not undo:** do not hard-code a class for a region pair. The live catalog
decides.

#### 2026-11-03: Every object-storage client has real timeouts (#316)

**Why:** a restore hung nine minutes on one silent socket. The SDK's
`requestTimeout` only warns; `socketTimeout` is the bound.

**Do not undo:** prove a timeout against a silent server, never by checking
that an option is set.

#### 2026-11-04: The k8s-ha standby reseeds in place, and the wal-g role is a file (#309)

The standby reseeds inside its running database pod. The wal-g role is one
word in a file outside the data directory, changed with one write and no
restart.

**Why:** every reseed detached and re-attached the database volume four times,
and every failover recreated the database pod to change one variable. A cold
deploy timed out on that churn. Each recurrence of the volume-attach problem
was caused by the project's own detach.

**Do not undo:** do not bring back the helper pod or anything that detaches
the database volume. Only the literal word `primary` arms archiving; anything
else holds WAL and never drops a segment.

**Guard:** `tests/unit/deploy/db-in-pod-stop-census.test.ts`.

#### 2026-11-04: Certificates validate over HTTP-01, with explicit names (#325)

All four modes and every DNS provider. No DNS-01, no wildcard certificates, no
DNS provider tokens on servers or in clusters.

**Why:** DNS-01 defeats itself on DigitalOcean. ACME clients look up the
challenge name before creating its record, and DigitalOcean's nameservers then
hide that record for 64 s to more than 420 s on the edges that took the
lookup. A record nobody looked up first is served everywhere in under 0.3 s.
Vultr's nameservers do the same.

**Rejected:** longer waits before validation. They only improved the odds.

**Accepted cost:** no wildcard, so each subdomain is listed by name.

**Do not undo:** do not bring back DNS-01 or wildcards to save listing a
subdomain. On failover, arm ACME only after DNS has moved. Never delete a DNS
record while a validation may still be running. Never look up a name before
its record exists; tests use names no earlier run used.

**Guard:** `tests/unit/deploy/compose-http01-only-census.test.ts`,
`tests/unit/deploy/k8s-http01-only-census.test.ts`.

#### 2026-11-04: Uploads stay direct and presigned

The browser uploads straight to object storage with a signed URL and a bucket
CORS rule.

**Do not undo:** do not proxy uploads through the app for one provider. Any
other upload path must work the same in all modes.

#### 2026-11-05: Faster deploys, the version channel, and current versions (#343)

A daily job reads upstream versions, mirrors what is new, tests it without
cloud spend, and publishes one list. Deploys read it and fall back to the copy
bundled in the CLI. In the same change: Ubuntu 26.04 on all five providers,
Docker no longer pinned, narrower package indexes at boot, and readiness
driven by events where the platform can notify.

**Why:** a patch should reach servers without a CLI release.

**Later narrowed (#460, 2026-11-15):** an installed CLI takes a channel version
only on the major and minor it bundles. A newer minor arrives only with a CLI
release, because the CLI's templates were never tested with it.

**Rejected:** pre-baked server images, and running the full package refresh at
boot.

**Do not undo:** the channel's validator chooses what runs on customer
servers. Add to it, never loosen it. All five providers move Ubuntu versions
together. Existing clusters keep their Kubernetes version.

**Guard:** `tests/unit/deploy/version-channel-census.test.ts`.

#### 2026-11-05: Kubernetes manifests are applied on the master

**Why:** applying from the operator's machine made each provider look slow in
proportion to its distance. Most of the time was round trips.

**Do not undo:** do not move bulk applies back to the operator's side, and do
not patch a field after a client-side apply that names it (the next apply
resets it).

#### 2026-11-05: A new Hetzner bucket is written before it is read (#352, #360)

The bucket's CORS rule is written before anything reads the bucket.

**Why:** reading or listing a Hetzner bucket right after creating it starts a
window in which requests fail at random for about nine minutes. Writing the
rule first gave about 700 clean requests in a row.

**Do not undo:** do not probe a new bucket to prove it is ready. The probe
causes the fault.

#### 2026-11-06: Backup retention runs before the push (#357)

**Why:** Hetzner can return 404 for an object written seconds earlier, so
retention failed reading the backup it had just made. The read was removed,
not retried.

**Accepted cost:** a run whose push then fails has already pruned expired
backups.

#### 2026-11-06: Traefik has no CPU limit, and 512 MB of memory (#364, #372)

**Why:** at half a CPU, about 220 new TLS connections a second from one client
stalled all HTTPS. Measured on a real server, 512 MB with a Go memory limit
holds 11,900 connections; 256 MB held 4,600.

**Rejected:** a higher fixed CPU limit. Docker refuses a limit above the
host's CPU count, which would stop compose on a one-CPU server.

**Do not undo:** do not add a CPU limit to the TLS terminator.

#### 2026-11-06: Scale waits for kubelets to check in (#363, #427)

**Why:** after a resize the API shows dead nodes as Ready for about 40 s.

**Do not undo:** do not replace the Lease wait with a Ready wait.

#### 2026-11-06: A stale state lock is cleared only on proof (#366, #384)

**Why:** the first fix cancelled any lock, so a destroy during a live deploy
reported a clean teardown while the deploy kept creating resources.

**Do not undo:** clear a lock only when every holder is a dead process on this
machine, or the lock is more than two hours old.

#### 2026-11-07: MIT licence, no keys, no paid tiers (#382)

The licence is MIT. The licensing module, `activate`, `deactivate` and the
checkout routes are gone. A trademark policy replaces the terms file.

**Why:** adoption matters more than revenue at this stage. No licence had been
sold.

**Do not undo:** do not reintroduce keys, licence checks or tier gating.
Releases up to v0.52.0 stay under the terms they shipped with.

The two guards that watched for the old surface coming back (a census of
banned strings and a deploy test against a stand-in licence server) were
removed on 2026-11-17 with the last stored signing key. Nothing is left to
revive: this entry is the record.

#### 2026-11-07: Linode k8s and k8s-ha (#390)

Linode reaches all four modes. Vultr and Scaleway remain compose and
compose-ha.

**Design choices:** no Linode cloud controller (k3s's own is used). k8s is
refused in regions without private networks, before anything is created.

**Do not undo:** find servers and nodes by label or recorded id, never by a
substring of the name. Linode cuts labels at 50 characters, and a name match
missed the worker (#444).

#### 2026-11-09: A cut-off download gets a clear message, not a retry (#411)

#### 2026-11-09: Compose servers use Docker's classic image store (#415)

**Why:** Docker 29's default store makes one attempt per layer. Only the
classic store retries a failed layer download. Seven first pulls on fresh
servers had died mid-layer.

**Do not undo:** the cause of those resets was found later
([flow labels](#2026-11-14-a-stable-ipv6-flow-label-stops-pull-resets-442-459)),
but this is still the only retry on a compose pull. A server made before this
keeps its store, because switching hides every image it holds.

**Guard:** `tests/unit/iac/docker-daemon-config-census.test.ts`.

#### 2026-11-09: Compose HA does not promise automatic failover (#412)

Failover is one command the operator runs.

#### 2026-11-11: DigitalOcean k8s drops its reserved IP (#418)

DNS points at the master's own address. Existing clusters migrate by editing
state, and the old address is released only after the zone's nameservers show
DNS has left it.

**Why:** the address never moved (failover changes DNS), and assigning it
could fail. A released address a record still names is a takeover risk.

**Do not undo:** do not add the reserved IP back, and never let the
infrastructure tool delete an address on its own schedule.

Removed on 2026-12-02 (#677): the migration is gone with the other bridges.
A DigitalOcean k8s cluster last deployed by 0.52.0 or earlier still lists the
address in its state, and the next up deletes it, so that project is created
again.

#### 2026-11-12: State is encrypted per project, and tokens leave user data (#420, #422, #423)

Each project has its own state passphrase. Server user data and the cluster
join token are stored as secrets. The provider token reaches a cluster after
boot as a Secret, so rotating a token is a deploy.

**Why:** state used an empty passphrase. A provider keeps user data for a
server's life, so a token placed there outlived every rotation.

**Compatibility:** once a stack has moved, version 0.52 and earlier cannot
open it.

**Do not undo:** do not put a provider token in user data, and do not run
state with an empty passphrase.

#### 2026-11-12: k3s on Ubuntu 26.04 needs one AppArmor restriction off (#425)

**Why:** on the 7.0 kernel every signal inside a k3s container is denied, so
the database never becomes ready.

**Do not undo:** remove it only when the bundled k3s carries the upstream fix
(containerd/containerd#14485, k3s-io/k3s#13625). It is not leftover tuning.

#### 2026-11-14: A stable IPv6 flow label stops pull resets (#442, #459)

Every server sets `net.core.txrehash = 0` before any download.

**Why:** image pulls on fresh servers failed with connection resets. Linux
changes a socket's IPv6 flow label when it sees duplicate data, and something
on the path to the registry's CDN picks a server by that label, so replies
reach a server that does not hold the connection. With the setting: 0 resets
in 636 pulls. Without: 2 in 732, each right after a label change.

**Do not undo:** this is the root fix for a failure that killed deploys. It
has no removal date.

#### 2026-11-14: Deploy budgets fail a doubled deploy, not ordinary variance (#434)

**Why:** the old rule left about one cold deploy in ten over budget.

**Do not undo:** do not tighten it without rerunning the leave-one-out check.
Published performance numbers come only from the GitHub e2e workflow, and
since 2026-11-15 only from stock deploys with no add-ons (#457).

#### 2026-11-14: Test leftovers are removed on proof, and audited weekly (#430 to #433)

**Do not undo:** delete a resource only on proof read just before the delete.
A substring is not an owner: a destroy once claimed another cluster's volume
because its generated name happened to contain `db` (#449, #451).

#### 2026-11-15: A child process we stopped is not the operator's Ctrl-C (#452)

**Why:** Docker exits 130 when terminated. The CLI read its own abort of a
build as Ctrl-C and exited mid-deploy, leaving the standby half created.

#### 2026-11-15: n8n and Metabase are parked (#482)

They are hidden from help, docs and suggestions, and `add` refuses them. The
code remains, and un-parking is a one-line change plus restoring their docs.

**Guard:** `tests/unit/docs/parked-addon-surface-census.test.ts`.

#### 2026-11-16: `vibecarbon update` installs system updates and restarts servers (#491)

It shows a plan with the expected downtime per role, then restarts servers one
at a time. `status` and the admin dashboard say when a restart is due.

**Rejected:** automatic reboots. The operator chooses the moment.

**Do not undo:** no server reboots on its own. When the app cannot tell
whether a restart is due, it says so; it never reports "none due".

#### 2026-11-16: `create` ships `drizzle.config.ts` (#495)

`create` now copies `drizzle.config.ts` into the project, and `upgrade` adds it
to a project that has none.

**Why:** the template gained the file with the lean stack (#194, 2026-10-16),
but `create` copies root files from an explicit list and the file was never
added to it. Every project made since then lacked it, so the documented schema
workflow, `npx drizzle-kit generate --name <slug>`, failed for want of a
config. No test saw it: the template's own drift test passes the dialect,
schema and output directory as flags.

**Do not undo:** a new root file in `carbon/` reaches no project until it is
in the copy list in `src/create.js`, classified in
`src/lib/upgrade-policy.js`, and in the git-add allowlist in
`src/lib/project.js`.

**Guard:** `tests/integration/template/create.test.ts` ("ships
drizzle.config.ts with every file and path it names").

#### 2026-11-16: One secret-scan rule set for the CLI and for projects (#498)

The rules that decide what a secret is now live in one file,
`src/lib/secret-scan-rules.js`, with a byte-identical copy in the template at
`scripts/lib/secret-scan-rules.js`. The deploy check and a project's
pre-commit scan both import it. `vibecarbon upgrade` brings the file and the
new scanner to existing projects.

**Why:** the project scanner carried a hand-copied rule list with a comment
asking to keep it in sync, and no test. It fell behind by five rules, so a
project's pre-commit scan passed DigitalOcean, Linode, Vultr and Scaleway
tokens. Only Hetzner's was caught. It also still flagged two things the CLI
had stopped flagging as false alarms: lowercase hyphenated names near the word
"cloudflare", and `$VAR` references.

**Do not undo:** do not add a rule to either scanner file, and do not edit the
template copy on its own. Change `src/lib/secret-scan-rules.js` and copy it
over.

**Guard:** `tests/unit/security/secret-scan-rules-census.test.ts`.

#### 2026-11-16: Session hooks never prompt, and fetch only at a real session start (#500)

`ff-main.sh` and `clean-merged.sh` now run every git network call with ssh in
batch mode and git's terminal and askpass prompts off, so a fetch that cannot
log in fails quietly. At session start they run only for a new or resumed
session (matcher `startup|resume`), no longer on `/clear`, compaction or a
fork.

**Why:** in one long session with subagents the hooks re-fired until a process
watcher logged six `git fetch` connections to GitHub in 12 seconds, three per
hook, and the maintainer reported recurring SSH password prompts on the laptop
while it happened. Nothing stopped a background fetch from asking a person for
a password.

**Unproven:** which session start reason caused the repeats, and whether a
subagent start fires `SessionStart` (the Claude Code hooks reference does not
say). The hooks were later cleared of the prompts themselves: see
[2026-11-17](#2026-11-17-agent-sessions-cannot-open-an-ssh-password-dialog).

**Do not undo:** an empty `SessionStart` matcher brings back a fetch per hook
on every compaction. Removing `BatchMode=yes` lets a hook nobody is watching
ask for a password.

**Guard:** `tests/integration/hooks/never-prompt.test.ts` and the matcher test
in `tests/unit/template/claude-hooks-lockstep.test.ts`.

#### 2026-11-16: The staging allowlist covers every file create ships (#501)

`.nvmrc`, `tests/`, `vitest.config.ts`, `tsconfig.test.json`, `TESTING.md`,
`pnpm-workspace.yaml`, `.cursor/rules/` and `.windsurfrules` joined the list of
paths the CLI stages in a project. Because the list names whole directories,
staging now also leaves out any `.env*` file inside them, at any depth.

**Why:** when a project has no commit, `configure` makes the first one from
this list and pushes it to a new GitHub repository. The files had been added
to the template without being added to the list, so that push left them out.
The project's build workflow runs the tests, so it would fail on its first run
with no tests to find. On pnpm the push also left out the file that holds the
dependency security floors.

**Do not undo:** the list stays explicit. No `.env` name goes on it, the two
example files included, and `.vibecarbon.json` stays the operator's to commit.
Keep the `.env*` exclusion: the project's `.gitignore` does not cover every
env file name, and a project created without git has no `.gitignore`.
(Since the entry "A project created without git still gets its `.gitignore`"
below it has one. The exclusion stays for the names it does not cover.)

**Guard:** `tests/integration/template/create.test.ts` compares the list with
what a created project tracks, on npm and pnpm.
`tests/unit/security/git-add-census.test.ts` allows `git add -A` only in
`create`'s initial commit.

#### 2026-11-16: The e2e harness has its own CLI home (#503)

Real-infrastructure e2e runs now keep their CLI state in `~/.vibecarbon-e2e`
instead of the developer's `~/.vibecarbon`. `tests/e2e/utils/e2e-home.js` sets
`VIBECARBON_HOME` when it is imported, and the runner, `scripts/iter-step.js`
and `scripts/sweep-hetzner.js` import it before anything else. A
`VIBECARBON_HOME` already in the environment wins. Nothing in the real
`~/.vibecarbon` is moved or deleted.

**Why:** the unit and integration tiers got their own home earlier, but the
e2e runner did not. Every e2e `create` and `deploy` wrote the developer's real
project registry and log folder, and the log folder held hundreds of test
deploy logs.

**Do not undo:** it is one fixed directory for all runs, not one per run or
per scenario. Runs in parallel must share the uplink lock in it, or their
image pushes fight over the laptop's uplink. A kept rig must find the same
fingerprint key, volume ledger and logs on its next invocation. Keep the
import first in each entry point: a few `src` modules build their path when
they load, so setting the variable any later leaves the SSH mux directory,
local Pulumi state and the uplink lock in the real home, with nothing failing.
The module imports Node builtins only, for the same reason.

**Guard:** `tests/unit/e2e/e2e-home.test.ts` checks the import comes first in
all three entry points, and runs a real Node process to prove load-time paths
land in the e2e home and a preset home is respected.

#### 2026-11-16: A project created without git still gets its `.gitignore` (#504)

`create` now writes `.gitignore` and checks it for the required patterns on
every run. Only `git init`, the hooks and the first commit depend on git being
installed.

**Why:** the file was written inside the branch that runs when git is on the
PATH. On a machine without git the project had its generated secrets in `.env`
and `.env.local` and no `.gitignore`. The message `create` prints there tells
the operator to install git and run `git init`, and the first `git add .`
after that would have staged both files.

**Do not undo:** do not move the write back under the git check to group it
with `git init`. The file belongs to the project, not to the repository step.

**Guard:** `tests/integration/template/create.test.ts` runs `create` with a
PATH that holds only node, then runs a real `git init` and `git add .` and
checks that neither env file is staged.

#### 2026-11-16: Deploy stages the lockfile it generated and nothing else (#504)

When a project has no lockfile, `deploy` generates one and stages it. It now
stages that one file, through `buildGitAddNamedArgv`. `buildGitAddArgv`, which
stages the whole allowlist, is left for the first commit `configure` makes.

**Why:** the call passed the lockfile to `buildGitAddArgv` as an extra path.
That function stages every allowlisted path, so a deploy also staged whatever
the operator had changed under `src/`, `k8s/`, `package.json` and the rest,
and their next commit carried work they had not chosen to stage. It had been
that way since the first public commit.

**Do not undo:** do not reach for `buildGitAddArgv` to stage one file. Keep
the `.env*` exclusion and the empty-list check in the new helper: an exclusion
with no path before it tells git to stage everything else.

**Guard:** `tests/unit/security/gitignore-invariants.test.ts` runs real git on
a project with modified allowlisted files and a new lockfile.
`tests/unit/security/git-add-census.test.ts` allows `buildGitAddArgv` only in
`configure`.

#### 2026-11-16: `destroy` finishes a stack its own cleanup unblocked (#506)

On the k8s tiers, when a stack's `pulumi destroy` runs and leaves resources
behind, and the cleanup that runs after it (the orphaned-server sweep and the
per-stack backstop) removes something of that stack, `destroy` runs `pulumi
destroy` for that stack one more time. When that pass succeeds the stack's state is removed as on any
clean destroy, and nothing is reported for it. When it fails, the report, exit
code 2 and the kept environment entry are as before.

**Why:** a DigitalOcean k8s-ha deploy on 2026-11-15 was interrupted while a
droplet was being created. The droplet existed, but the Pulumi stack held only
the unfinished create. `pulumi destroy` then failed on the VPC ("409 Can not
delete VPC with members"), the sweep deleted the droplet, the backstop deleted
the VPC, and the provider was clean. The stack still listed the VPC, so
`destroy` reported it UNVERIFIED, exited 2 and told the user to run it again.
The stack file stayed in the state bucket, and the e2e sweep rightly never
deletes a stack with an unfinished create, so it was removed by hand.

**Do not undo:** this is one pass, not a retry. It runs only for a stack the
cleanup removed something of, because that is the only case where the second
destroy is a different operation from the first. Do not turn it into a loop,
add a wait, or run it when nothing changed: a repeat of the same destroy
against the same cloud hides whatever made it fail. A stack another run holds
gets no second pass either, since no destroy ran against it. A failure is written to
the leak report only after this pass, so the report never has to take a line
back; keep it that way instead of teaching the ledger to delete lines. The
orphan-stack cleanup (`destroy -orphans`) and the compose tiers get no second
pass: nothing runs between their Pulumi step and their report that could
change the outcome. The e2e sweep's rule about unfinished creates stays.

**Guard:** `tests/integration/iac/destroy-finishes-stack-after-sweeps.test.ts`
replays the incident on the real Pulumi engine: a VPC whose delete is refused,
an unfinished create in the state, then the stack file, its `.json.bak` and
its history gone and nothing reported.
`tests/unit/destroy/failed-stack-second-pass.test.ts` runs the real k8s
teardown and fails on a second pass for a stack nothing was removed of, and on
a third pass for any stack.

#### 2026-11-16: Cloudflare zone lookup reads every page (#514)

`getZones` in the Cloudflare DNS backend now asks for 50 zones a page and
follows the pages to the end, with a cap of 20 pages.

**Why:** it sent one request with no paging, and Cloudflare answers that with
the first 20 zones. On an account with more, a domain whose zone was past the
first page had no zone as far as `deploy` and `destroy` could tell. Every other
DNS backend already walked its pages. Found while sharing code between the
backends.

**Do not undo:** a list call to a provider is never a single request unless
the provider's own filter makes the answer one row.

**Guard:** `tests/unit/dns/cloudflare-zones-all-pages.test.ts`.

#### 2026-11-16: A Linode VPC membership listing cut short is a failed read (#515)

`_attachVpcMembership` in the Linode provider now returns its "membership read
failed" error when the `/vpcs/ips` walk stops at its 50-page limit, and attaches
no `vpc_ids` to any instance. `listServers` rejects on it, as it does for a
failed request.

**Why:** the page walk reports a limit it ran into as `complete: false` with no
`status`, and the membership read looked only at `status`. On an account with
more than 5,000 VPC addresses, every instance whose row came after the limit
read as being in no VPC, and the cluster sweeps in `destroy` skip an instance
that is in no VPC. Found in review; no account has hit it.

**Do not undo:** a listing that was not read to the end is unknown, not empty.
Do not go back to checking `status` alone, and do not attach the rows that were
read.

**Guard:** `tests/unit/providers/linode-vpc-methods.test.ts` serves a listing
that never ends and expects the error and a rejected `listServers`.

#### 2026-11-16: Scaleway checks the terminal before its storage guide (#515)

Scaleway's `getS3Credentials` now calls `assertInteractiveStdin` before it
prints the Object Storage guide, as the other four providers do. Off a
terminal it fails with `SCALEWAY_ACCESS_KEY/SCALEWAY_SECRET_KEY` and prints no
guide.

**Why:** Scaleway's storage keys are its compute keys, so `getS3Credentials`
opens no prompt of its own and hands off to `getApiToken`. The only terminal
check was the one in `getApiToken`, which runs after the guide, so a script or
CI run got setup steps for a prompt that could not open, and then the error.
The prompt census only looks at functions that open a prompt, so it never
looked at this one.

**Do not undo:** in a guided setup the terminal check comes before anything is
printed for the prompt, in the function that prints it. A check further down
the call does not count.

**Guard:** `tests/unit/lib/cli/interactive-prompt-guard.test.ts` walks every
guided setup for a guide call with no check before it, and runs each
provider's `getS3Credentials` off a terminal expecting a rejection and no guide.

#### 2026-11-16: A bucket that never becomes readable says what was failing (#516)

When a new bucket does not pass its readiness check in two minutes, the
warning now ends with the last problem seen: the error name and HTTP status of
the failing call, or that the bucket did not answer HEAD.

**Why:** a Hetzner compose e2e run created its app bucket and the deploy then
refused it as not readable. The check swallowed every error, so nothing said
which call was failing or how. The same code created a bucket in five seconds
minutes later, and the rerun passed. The refused bucket was readable twenty
minutes on, which matches Hetzner serving "no such bucket" for a while after
an early read.

**Still open:** that bucket was left behind. `destroy` reported it not found
in any region and the e2e sweep called it already gone, because both asked
while Hetzner was still answering "no such bucket" for a bucket it listed.
Closed on 2026-11-17 by the entry "A bucket the provider still lists is never
reported as gone".

**Do not undo:** keep the reason on the warning. Without it this failure
cannot be told apart from an outage.

**Guard:** `tests/unit/providers/bucket-sustained-visibility.test.ts`.

#### 2026-11-17: A bucket the provider still lists is never reported as gone

When a bucket's delete answers "no such bucket" and a HeadBucket in every
region the keys reach finds nothing, `destroy` and the e2e sweeps now read the
provider's bucket listing once more before they say anything. Only a listing
that was read and no longer shows the bucket makes it gone. A bucket still
listed, or a listing that cannot be read, is "cannot tell": `destroy -purge`
records the app or backups bucket as UNVERIFIED and exits 2, with a hint to
look in the console in about 15 minutes, and the sweep fails for that bucket.
The same check guards the "state bucket does not exist" verdict that lets a
destroy skip a Pulumi stack, and the age-based bucket reaper now fails a
bucket it listed, skipped as "not at this endpoint" and then deleted nowhere.

**Why:** on 2026-11-16 a Hetzner compose e2e deploy stopped on a new bucket
that would not answer. For the next 20 minutes that bucket answered
NoSuchBucket to the delete and 404 to every HeadBucket while ListBuckets on
the same endpoint still showed it. `destroy` printed "not found in any region
(already deleted or never created)", the sweep printed "already gone (stale
listing)", and a billable bucket stayed until it was deleted by hand. This is
the known Hetzner behaviour after an early read (2026-11-05, longest seen
894 s), so "no such bucket, and no HeadBucket finds it" is not proof there.
The listing was the one answer that told the truth.

The check reads once and decides what to say. It does not wait and does not
try the delete again. Listings lag real deletes too, so it can be wrong the
other way: measured on 2026-11-17, Hetzner dropped 14 of 15 deleted buckets
from ListBuckets by the first read after the delete was acknowledged, and the
last by the next read, under half a second, in all three locations.
DigitalOcean keeps a deleted bucket listed for 1 to 3 s. The second read comes
after the failed delete and the whole HeadBucket search, so a sweep that runs
right behind a clean destroy fails only when a provider's listing lags longer
than those round trips. Linode, Vultr and Scaleway are not measured.

**Do not undo:** do not go back to treating "no region holds it" as gone, and
do not add a wait or a second delete to ride out the 15 minutes or the listing
lag. If a provider's listing lag starts failing clean sweeps, measure it and
remove the early read. The hint names the console and not a destroy rerun on
purpose: a bucket line does not keep the environment's entry, so a rerun would
find nothing to run against.

**Guard:** `tests/unit/destroy/purge-locate-key-scope.test.ts` (the incident
on all five providers, through each real store class),
`tests/unit/e2e/bucket-already-gone.test.ts`, the five
`tests/unit/e2e/sweep-*.test.ts`, `tests/unit/iac/remove-stack-state.test.ts`
and `tests/unit/e2e/bucket-gone-census.test.ts`.

#### 2026-11-18: Unused code, duplication, shell, workflow, Dockerfile and secret checks gate every PR

The Lint job now also runs `pnpm unused` (knip), `pnpm dupes` (jscpd, budget in
`.jscpd.json`) and `pnpm lint:infra`. The last one is `scripts/lint-infra.sh`:
shellcheck over every tracked `.sh`, actionlint over the workflows, hadolint
over the Dockerfiles, and gitleaks over the commits a branch adds to `main`.
Each linter runs from the image pinned in `.github/lint-tools/Dockerfile`, so
a laptop needs only Docker and Dependabot proposes the bumps.

**Why:** the first sizing run found the checks mostly quiet, which is the cheap
moment to turn them into gates. Warnings and errors fail; style notes do not.
The cloud-init files are linted as the templates they are (placeholders and
spliced snippets are not shell errors). Unpinned `apk` packages stay allowed,
because a distribution's security fix must reach a rebuilt image without a
release of ours. The secret scan lets the generic rule pass in tests and docs,
where made-up keys are everywhere; provider-specific rules apply everywhere.
The last 54 exports nothing imported were removed so knip starts from zero.
The full-history secret scan, semgrep and mutation testing run from the
devagents repo, not here.

#### 2026-11-18: Copies shared across the CLI, the template and the e2e harness

One pass removed code that was written more than once: per-provider methods
moved to `BaseProvider` (catalog reads, `deleteServer`, `waitForServer`,
`getServerSummary`, `listServers`, a bare authenticated request and a
delete-if-gone); the DNS backends share their setup flows and record helpers
(`src/lib/dns-backend-helpers.js`); every database-pod command is built by
`dbExecArgv`; the five e2e sweeps share their context, bucket pass and banner
(`tests/e2e/utils/sweep-core.ts`) and one page walker; the template shares its
sidebar items, list controls, request validation and auth page shell. `pnpm
dupes` (jscpd) went from 121 clones to 51, and `pnpm unused` (knip) reports
unused exports.

**Why:** copies had drifted into bugs. Each entry below dated 2026-11-18 is a
bug that existed in one copy and not in its siblings.

**Do not undo:**
- The bare requests stay bare. `bareRequest` sends no JSON `Content-Type`,
  which `apiRequest` adds; folding them together changes what every provider
  receives.
- The compose and k8s failover flows, the two SSH runners (one returns false,
  one throws) and each DNS backend's `HA_TTL` and `deleteApexAndWildcard` stay
  separate on purpose. (Replaced 2026-12-02, #689: one `RECORD_TTL`, and
  `dnsBackend` builds every backend's `deleteApexAndWildcard` but Scaleway's
  sequential one.)
- A k3s database node boots from the worker script with the `db` role
  (`loadCloudInit(script, { role: 'db' })`). It does not include the host
  reporter: the deploy installs that over SSH.

**Guard:** `.jscpd.json` threshold; the censuses each refactor repointed
(`pod-exec-bound-census`, `list-endpoint-pagination-sweep`,
`bucket-gone-census`, `shared-helper-consumers`).

#### 2026-11-18: Second pass: one sweep outline, one ssh helper for the checks, shared test scaffolding

The DigitalOcean, Linode, Vultr and Scaleway sweeps run each resource class
through `sweepClass` and one volume rule (`sweepOwnsVolume`) in
`tests/e2e/utils/sweep-core.ts`. Five e2e checks run their ssh command through
`sshOutput` and `sshExecOnce` (`tests/e2e/utils/ssh.ts`). The four CI sweep
entry points share their skip and exit code (`tests/e2e/utils/sweep-ci.ts`).
Tests read the repository through `REPO_ROOT` and `readRepoFile`, make temp
directories with `createTempDir`, and fake `@clack/prompts` with `clackFake`
or `quietClack` (`tests/_shared/`). `pnpm dupes` went from 51 clones to 42.

**Why:** the same reasons as the first pass, and about 60 tests depended on
the directory they were run from.

**Do not undo:**
- A delete that throws stops at one resource for some classes (`thrown`
  given) and ends the pass for others (`thrown` left out). Each sweep had it
  that way and it is kept per class.
- The CSI volume prefix is `pvc-` on DigitalOcean and `pvc` on the other
  three. The difference is carried, not decided.
- The retry loops in `replication.ts` and `pilot-light.ts` stay in their
  files; only the single attempt under them is shared.
- A prompt fake lists its own functions. Do not give `clackFake` defaults: a
  prompt the test did not name has to throw.
- 14 tests keep a `new URL(..., import.meta.url)` read. knip counts that read
  as the use of four DNS backends, `orchestrator.js` and
  `feature-observability.ts`; converting them fails `pnpm unused`.

**Not proven on real servers:** the sweep outline, the ssh helper and the CI
entry points were proven with fakes only.

**Guard:** `tests/unit/e2e/sweep-pass-transcript.test.ts` (every printed line
and provider call of every pass), `checks-ssh-exec.test.ts`,
`sweep-ci.test.ts`, and the rows in `shared-helper-consumers.test.ts`.

#### 2026-11-18: Leak detection in the e2e sweeps no longer reads "could not look" as clean

- A listing that runs out of its 20-page budget is incomplete, not complete.
- The Hetzner sweep counts a delete only when the API accepted it; a refused
  delete or a pass that throws fails the sweep and names the resource.
- `scripts/sweep-hetzner.js` exits 1 when it has no keys, cannot list buckets
  or a bucket delete fails.
- The sweeps list load balancers and networks themselves, because the
  provider methods answer `[]` on a failed call; a `false` from
  `deleteLoadBalancer` is a failed delete.
- The Vultr banner counts reserved IPs, the Hetzner sweep refuses a project
  name under 4 characters, and preflight reads every page. (Replaced for Vultr
  on 2026-11-27: its clusters make no reserved IP, so its sweep has no
  reserved-IP pass, and the residue audit still lists every one.)

**Why:** each of these let a sweep report success without having looked, and a
leaked resource bills until someone finds it.

**Do not undo:** `complete: true` means the provider said there is no next
page. Do not route a sweep listing back through a provider method that
swallows a failed call.

**Guard:** `tests/unit/e2e/sweep-page-guard.test.ts`,
`sweep-hetzner-compute.test.ts`, `sweep-load-balancers-networks.test.ts`,
`sweep-reserved-ips.test.ts`, `preflight-project-clean.test.ts`,
`tests/unit/scripts/sweep-hetzner-buckets.test.ts`.

#### 2026-11-18: CLI fixes found where copies disagreed

- `diagnose` on k8s checks host keys against the environment's own
  `.vibecarbon/known_hosts_<env>`, not the operator's `~/.ssh/known_hosts`.
- The compose-HA streaming check rejects a replication state it cannot
  recognise, as the k8s check did, so an ssh banner is never recorded as a
  state.
- A provider refusal whose body is not JSON still names what failed (it used
  to raise a SyntaxError), Hetzner's `renameServer` throws on a refusal, and
  `getServer` on Vultr and Scaleway keeps the HTTP status.
- Hetzner's failover upsert writes its own `HA_TTL`, not a literal 60.

**Guard:** the test added with each fix.

#### 2026-11-18: Template fixes

- Deleting an account cancels the user's active subscriptions with whichever
  billing provider the app uses. Before, only Stripe was cancelled, so a
  Paddle or Polar customer kept being billed. The Paddle and Polar calls were
  written from the providers' API references and not sent to a live API.
- The contact notification sends its subject as plain text on one line: an
  `&` no longer arrives as `&amp;`, and a line break cannot start a header.
- The admin theme route answers malformed JSON with 400, not 500. The admin
  organizations list pages in a stable order.
- Admin lists show a failed load, not the empty state. The Billing notice
  names the active provider's variables, sent by the server as `envVars`.
- Stripe: the billing period is read from the subscription item and a failed
  invoice's subscription from `parent.subscription_details`, where Stripe has
  reported them since API version 2025-03-31. Before, the period end was
  stored empty and a failed payment never marked the subscription past due.
  The older locations are still read, since a webhook endpoint keeps the API
  version it was created with. Proven against the SDK's types and signed test
  events, not a live Stripe account.
- An endpoint read by more than one component goes through one hook in
  `src/client/hooks/api/` (`useSubscription`, `useServicesStatus`,
  `useAdminStats`).
- "Save Changes" on the organization page saves the name, through the new
  `PATCH /api/v1/organizations/:orgId` (owner or admin; the name alone is
  written). Before, it only closed edit mode and the typed name was dropped.
  A member who is not an admin no longer gets the edit button.

**Do not undo:** a page-local `useQuery` for an endpoint that already has a
hook fetches twice. A provider-to-variable table in the client trips the
no-session-token invariant, which is unbounded on purpose.

**Guard:** `carbon/tests/integration/server/routes/` (`v1-me-delete-billing`,
`contact`, `theme-validation`, `admin-list-order`, `billing-status`,
`v1-routes`) and `carbon/tests/component/` (`billing-page`,
`organization-rename`).

#### 2026-11-18: Template tests test the template

Twelve files under `tests/unit/template/` re-implemented template logic inside
the test and tested that copy. Their cases now run against the real modules
under `carbon/tests/`, and the copies are deleted. Several copies asserted
behaviour the template does not have (plan names and prices, trust in a
forwarded-IP header the real code refuses).

**Do not undo:** a template test imports the module it tests.

#### 2026-11-17: Agent sessions cannot open an SSH password dialog

`.claude/settings.json` sets `SSH_ASKPASS_REQUIRE=never` for every Claude Code
session in this repository, so no `ssh` an agent runs can ask a person for a
password.

**Why:** the maintainer kept getting SSH password dialogs on the laptop. The
cause is how OpenSSH asks when it has no terminal: a command run by an agent
has none, the desktop sets `DISPLAY`, and `/usr/bin/ssh-askpass` exists, so
ssh opens a password window on the desktop whenever a server refuses the key
and still offers password login. Reproduced against a local sshd: without the
variable the askpass program was called with `root@127.0.0.1's password:`;
with it, or with `BatchMode=yes`, it was not.

The CLI, the e2e harness and the session hooks were already safe (batch mode
on every call, and the CLI sets the same variable). GitHub offers key login
only, so a fetch can never ask for a password. The unit and integration tiers
were run with a logging `ssh` on the path and made no ssh call at all. What
was not covered is `ssh` typed by an agent while debugging a kept rig: session
transcripts from 2026-11-02 to 2026-11-15 hold 27 such commands with no batch
mode. Any of them opens the window if the address now belongs to a server
that refuses the key and offers password login, such as a recycled IP.

**Unproven:** which of those commands opened a dialog. None of their recorded
output shows a refused key, and many discarded stderr.

**Do not undo:** removing the variable lets any agent's `ssh` to a server
that has lost its key stop and wait on a window nobody asked for. It is not in
the template's settings: there it would stop ssh asking for a key passphrase
in a project whose owner relies on that.

**Guard:** the session environment test in
`tests/unit/template/claude-hooks-lockstep.test.ts`.

#### 2026-11-18: The lockfile audit reports an advisory nobody can fix yet

The template job's audit step is now `scripts/audit-shipped-lockfile.mjs`. It
fails on every high or critical advisory, as before, except one listed in its
`NO_FIX_YET` table, which it prints and passes.

**Why:** on 2026-11-17 an advisory against every published picomatch
(GHSA-fc5q-39xc-vjpf, no patched version) reached the audit database. picomatch
comes in through vite and vitest, so every pull request failed a required
check with no lockfile to refresh to. The maintainer chose to set it aside
until upstream ships a fix.

**Do not undo:** do not turn the table into a general ignore list. An entry is
only for an advisory with no fixed release, it names the newest release of the
package when it was written, and the gate fails again the day a newer one is
published or the advisory stops being reported.

**Guard:** `tests/unit/scripts/audit-shipped-lockfile.test.ts`.

#### 2026-11-18: Third pass: per-provider tests as tables, shared test harnesses, three fixes found under load

Per-provider test copies became tables over the provider registry, so a new
provider gets each case without an edit: guided-setup credentials
(`tests/unit/providers/guided-setup-credentials.test.ts`, Linode and Scaleway
had none), IaC dispatch and its laziness (`iac-dispatch.test.ts`; DigitalOcean
compose, Linode, Vultr and Scaleway had none), and the cases every orphan
sweep shares (`tests/unit/e2e/sweep-shared-cases.test.ts`). Repeated test
harnesses moved to `tests/_shared/` (`ast-walk.ts`, `e2e-db-seed.ts`,
`teardown-provider.ts`, `state-passphrase-stub.ts`) and
`tests/unit/helpers/deploy-to-plan.ts`. `scale.js` and the k8s-ha deploy use
`Promise.withResolvers()`; `vibecarbon status` builds its container rows in
one place (`src/lib/status/container-rows.js`).

Fixes:
- `destroy -purge` and the pasted-key fence no longer fall back to the Hetzner
  location `fsn1` for a record with no storage region: they use the
  provider's own storage region. `scale` refuses such a record and names the
  missing field. Only hand-edited records reach either.
- `redactCredentials` is linear. Its three patterns rescanned a long run from
  every position inside it (a 200,000-character word took about 14 s); output
  is unchanged (300,000-case differential fuzz).
- Both restore scripts keep their scratch files under `${TMPDIR:-/tmp}`. A
  fixed `/tmp` path let concurrent test runs on one host overwrite each
  other's recovery settings. Servers are unaffected: TMPDIR is unset in the
  db container.
- The role-file preflight test copies the four files the preflight reads,
  not the whole template (12.9 s to 0.65 s).
- DNS dispatch loads backends through literal `import()`s, so `pnpm unused`
  sees them, and tests read source through `readRepoFile`.

Template: creating an organization trims the name before validating; billing
return URLs follow `SITE_URL` in every environment; a Stripe subscription
fetch that fails after checkout is logged and answered 500 so Stripe
redelivers (a subscription Stripe says does not exist is logged and
acknowledged); the organization settings page renders every string through
`t()`.

**Do not undo:**
- A test that runs a shipped script on the host gives it its own TMPDIR (or
  lock file). A fixed `/tmp` path is shared by every test run on the machine.
- A provider table reads `PROVIDERS` from the registry; do not hand-list
  providers in it.
- `test.yml` pins the Pulumi CLI to the lockfile's SDK for its real-engine
  tests; `e2e-us-perf.yml` installs the latest CLI, as users do. Both are on
  purpose.

**Guard:** `tests/unit/lib/redact-credentials.test.ts` (four 200,000-character
inputs), the TMPDIR case in `tests/unit/walg/restore-script-states.test.ts`,
`dns-registration-census.test.ts`, and the rows in
`shared-helper-consumers.test.ts`.

#### 2026-11-19: `update` installs in one apt transaction and plans a Kubernetes restart honestly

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

#### 2026-11-19: The failover DNS flip trusts the provider's answer to its write

At 05:45:33 UTC (run 44463077640, linode/compose-ha) a failover promoted the
standby, wrote the apex and wildcard A records, and exited 1 with "FAILOVER
COMPLETED, DNS DID NOT ... cil2-df3bd3.linode.appcarbon.dev reads back as
172.234.39.68, not only 172.238.167.61". The write, the read and the failure
fell in one second. Linode's account event log shows the write landed:
`domain_record_update` for both records with target 172.238.167.61 at
05:45:33, and the destroy at 05:45:45 deleted both records still holding it.
`GET /domains/{id}/records` had served a stale copy right after the PUT, so
this was a stale read, not a lost write: the Linode failover the entry above
left open. It is rare: a probe that wrote a record and read it back ran 100
rounds with no mismatch. But a false "DNS DID NOT" during a real incident
tells the user the site is down and sends them to redeploy.

`flipAndVerifyDns` now judges each record it wrote by the provider's response
to the write. Every backend's `upsertApexAndWildcard` returns, by name, the
records that response holds as `{id, value}`: the record in the PUT, PATCH or
POST body on Cloudflare, DigitalOcean, Linode and Scaleway; on Vultr's PATCH
(204, no body) and Hetzner's `set_records` (an Action), the record it addressed
with the value sent, which the 2xx or the Action's `success` confirms.
Hetzner's rrsets give each value the set's key, `<name>/<type>`, as its id, so
the set a write returns is all that is at the name. The record list
(`readARecords`, which replaced `readARecord` and returns ids) still runs, for
one thing: an A record at the name that the write did not name, at an address
other than the promoted one. A missing or different answer, another record, or
a write or list that throws still fails the flip, which never throws.

The class, "a read of a provider's DNS record list right after our own write,
treated as fresher than the write", had these members (lines as of this
change):
- `flipAndVerifyDns` (`src/lib/deploy/failover-guard.js:674`), behind
  `failoverHA`'s DNS step (`src/failover.js:3021`), the k8s-ha failover
  abort's repoint (`src/failover.js:2070`), the compose-ha failover
  (`src/lib/deploy/compose/ha.js:1841`) and the compose-ha reconverge deploy
  (`src/lib/deploy/orchestrator.js:1269`), the last two through
  `flipComposeDnsWith`: fixed as above.
- scale's `readDnsMove` after a failed `updateDNS` (`src/scale.js:1716`): an
  apex write that landed before the wildcard write failed could read as
  `old` in a lagging list, and the rollback would delete the new server with
  the apex pointing at it. A write that throws now carries the answers of the
  writes before it (`error.written`, from `writeARecords`), and `readDnsMove`
  judges those records by them. Fixed.
- The scale resume's re-read after pointing DNS back at the old server
  (`src/scale.js:956`): list only on purpose, 15 s after the write
  (`DNS_RESETTLE_MS`, `src/scale.js:688`). It looks for a late write by the
  stopped run, which only the list can show.
- Every backend's create-or-update lists the zone before it writes
  (`putRecord` in `src/lib/linode-dns.js:210`, `createDNSRecord` in the
  others). A list that missed a record created moments earlier would POST a
  duplicate (Hetzner refuses one instead). Not changed: the only create
  followed by a write to the same name is the deploy's 0.0.0.0 warm-up
  (`src/lib/deploy/orchestrator.js:2118`) and then the real-IP write, which
  awaits it after the servers are provisioned (`effects/index.js:422`,
  `k8s/dns-record.js:68`, `effects/compose-ha.js:947`,
  `effects/k8s-ha.js:849` under `src/lib/deploy/`): tens of seconds against
  a lag seen inside one second. A duplicate at another address now fails the
  next failover's flip, by name.
- `findARecordsAt` before a retired reserved IP is released
  (`src/lib/deploy/orchestrator.js:2775`), destroy's `deleteApexAndWildcard`
  (`src/destroy.js:2847`, `src/lib/deploy/compose/ha.js:1229`), and the e2e
  `dns_flip_verified` check (`tests/e2e/checks/ha-integrity.ts:1233`) read
  minutes after any write of ours, and a stale answer errs safe: the address
  is kept, a record is kept and reported, a check fails. Not changed.

**Do not undo:**
- The flip is judged by the write's response; the list only finds other
  records. Never re-read the list until it agrees: that is a retry ladder
  around a read the check does not need.
- Every backend's `upsertApexAndWildcard` returns `{id, value}[]` by name from
  its write's response, with the ids its `readARecords` lists.

**Guard:** `tests/unit/failover/flip-and-verify-dns.test.ts` (a lagging list,
another record named, and the 2026-11-19 replay through the Linode backend);
`tests/unit/dns/write-response-shape.test.ts`, which walks `DNS_PROVIDERS`
(each backend's answer, its ids against its list, and what a failed wildcard
write carries); the lagging-list case in `failover-state-matrix.test.ts` and
the partial-write case in `compose-scale-fence.test.ts`.

#### 2026-11-19: CSI pods start on the mirrors, so the deploy's re-pin rolls nothing

A Linode k8s-ha standby waited 109 s for its database
(`deploy.k3s.standby.awaitDb`, run 44623637422), against the e2e's 60 s
ceiling for a standby (`STANDBY_AWAIT_DB_MAX_MS`). Linode's database waits
across runs were 15 to 69 s on the primary and 35 to 109 s on the standby;
Hetzner's were 15 to 20 s. db-0 was created on the db node at 23:18:53. At
23:19:23 the CSI node pod on that node was torn down by the deploy's own
re-pin: step 0a of `applyK3sManifests` (`deploy.<prefix>.csiSidecars`) runs
`kubectl set image` to move the CSI sidecars from registry.k8s.io onto our
ghcr mirrors, which rolled the node DaemonSet and the controller. The new node
pod registered the driver at 23:19:34, the controller (provisioner and
attacher) was up at 23:20:06, the volume was provisioned at 23:20:07 to 14 and
attached at 23:20:21 to 40 (Linode takes 19 s), and db-0 was Ready at
23:20:44. The re-pin has a reason (registry.k8s.io 403s by node IP, so one
node's CSI pod never came up, RCA 2026-08-05), and its comment hoped the
rollout would overlap other work. On Linode it did not.

Each master's cloud-init now downloads its pinned CSI manifest and rewrites
the `image:` values before applying it (`csi_fetch_mirrored`,
`carbon/cloud-init/k3s/_csi-image-mirror.sh`, included by all three master
scripts). The pairs come from `csiInstallImageRewrites` in
`src/lib/images.js`, rendered as `${csi_image_rewrites}` by each provider's
`getK8sMasterUserData`, so no caller passes them. That function and
`csiSidecarSetImagePlan` read one per-container list (`CSI_SIDECAR_MIRRORS`,
and `csiUpstreamImagePins`, which now records DigitalOcean's `alpine:3` as
upstream spells it), so the pods start on exactly the refs, digests included,
that step 0a sets. There, kubectl computes an empty patch and sends nothing
(its `set_image.go` skips a `{}` patch): the pod template and its generation
stay, and nothing rolls. Step 0a stays as it was, to move a cluster built
before this change, and one whose alpine the version channel has moved since
its master booted. The rewrite matches whole `image:` values only, and it
stops the install (FATAL) when the manifest lacks a ref it rewrites or still
names an image on registry.k8s.io, so an upstream change cannot quietly put a
node back on registry.k8s.io. A failed download goes back to each install's
retry loop, which keeps its behaviour: Hetzner and DigitalOcean fall through
after three attempts, Linode stops. The standby wait this should shorten is
unmeasured as this is written; only an e2e run on real servers can show it.

It costs user data, and Hetzner rejects more than 32 KiB of it at server
create. The Hetzner master went from 28,284 to 30,924 bytes: the digest-pinned
refs alone are 862, and the snippet is cut to its code and four comment lines
(the reasons live on `csiInstallImageRewrites`). That tripped the 28 KiB
tripwire in `tests/unit/deploy/private-net-guard.test.ts`, now 31 KiB. About
half of every Hetzner render is comment lines, so the next addition makes its
room there.

Pulumi reads a server's user data only at create, so an existing cluster keeps
the manifest it installed, and its next deploy's re-pin moves it onto the
mirrors once, as before.

**Do not undo:**
- CSI workloads start on the mirrors; the deploy re-pin is a no-op on new
  clusters.
- The install rewrite and the re-pin read one list in `src/lib/images.js`.
  Never copy a ref into a cloud-init script by hand.

**Guard:** the install-rewrite census in
`tests/unit/deploy/k8s-image-mirrors.test.ts`, which runs each rendered
master's rewrite over its provider's upstream images (`UPSTREAM_CSI_MANIFESTS`,
`tests/_shared/csi-install-rewrite.ts`), requires the plan's refs on the plan's
containers and upstream's on every other, and requires the install to go
through it; `tests/unit/deploy/csi-install-rewrite.test.ts` (the two FATALs,
whole-value matching, a failed download); and
`tests/integration/docker/csi-repin-noop.test.ts`, which runs step 0a's
command on a real k3s: no patch and no new generation on the rewritten
workloads, a change on upstream's (also in the version channel's k3s smoke, so
the next k3s release proves it too). The Hetzner user-data size stays under
the 31 KiB tripwire in `private-net-guard.test.ts`.

#### 2026-11-20: A k8s destroy deletes CSI volumes after the servers (#562)

A k8s destroy no longer releases, detaches or deletes any CSI volume before
`pulumi destroy`. The servers' own deletes detach the volumes, and
`cleanupOrphanedVolumes` deletes the volume ids captured from the cluster's
PersistentVolumes afterwards, inside its existing 90 s wait for the cloud to
clear each attachment. The namespace release (`cleanupClusterPVCs`), the
pre-destroy detach step (`src/lib/destroy/csi-detach.js`) and the DigitalOcean
provider methods only it used are gone. A captured volume whose first delete
fails now joins that re-sweep and is reported if it never goes, where before it
printed one refused line and the destroy reported clean.

**Why:** e2e run 44653733007, DigitalOcean k8s, destroy exited 2 (LEAKED). The
release deleted the db volume at 01:37:19 to 01:37:51. At 01:37:53 the detach
step read every cluster droplet and found the volume gone. About 3 s later the
DigitalOcean Pulumi provider's own read of the db droplet listed it again
(terraform-provider-digitalocean re-reads `volume_ids` before a droplet
delete, detaches each one, and fails the delete on any error), and the detach
got a 404. The orphan sweep then deleted the droplet by API. csi-detach.js
waited for DigitalOcean to agree, and that cannot hold when one endpoint's
answer flips back.

**Do not undo:** do not delete or release a volume before the servers that
list it are destroyed. Any provider whose server delete walks its volumes
meets a volume that no longer exists.

**Guard:** `tests/unit/destroy/csi-volumes-after-servers.test.ts` runs the real
k8s destroy effect against fakes for DigitalOcean, Hetzner and Linode, k8s and
k8s-ha, with one ordered event log. The fake keeps DigitalOcean's stale read.
It requires that nothing touches a volume before every `pulumi destroy` ends,
and that every captured id is deleted after.

#### 2026-11-20: E2E opens SSH only to the runner's own address (#561)

E2E deploys now admit SSH (22) and the Kubernetes API (6443) only from the
address of the machine running the test, as a customer's firewall admits only
theirs. The runner and `scripts/iter-step.js` detect it once with the
product's `detectOperatorIp` and pass it as `ALLOWED_SSH_IPS`, and
`e2eCliEnv` refuses to build a CLI environment without one host address.
Before, e2e opened both ports to `0.0.0.0/0,::/0`.

**Why:** e2e run 44653733007, Linode k8s-ha. `update`'s final recheck got
`kex_exchange_identification: read: Connection reset by peer` from the standby
db server, which Linode's account events show was up the whole time. Linode
had handed that address (172.238.166.230) to our servers before: in run
44623637422 it belonged to a compose-ha standby and then a k8s-ha standby db,
and it reset key exchanges at 23:26:55 and 00:00:52, outside any restart.
Across both runs every other reset came 5 to 30 s after that server's
"restarting" line, while its sshd shut down. Something on the internet keeps
hitting that address, and it reached sshd only because e2e opened port 22 to
everyone. A customer never meets it.

**Do not undo:** do not widen `ALLOWED_SSH_IPS` in e2e to make a run pass. A
world-open port lets failures in that customers never see, and hides any
traffic that needs a wider firewall than a customer has.

**Guard:** `tests/unit/e2e/runner-cidr.test.ts` requires one detected host
address, never `0.0.0.0/0` or `::/0`, even from an inherited environment.

#### 2026-11-25: Compose HA is not offered to new environments (#582)

The deploy picker, `-mode` help and its error, the failover hints, the cost
grid and the user docs leave `compose-ha` out, and e2e runs it only when named
(#581). It still works on every provider: `-mode compose-ha` deploys one, and
an existing compose-ha environment keeps deploying, scaling, failing over and
restoring. On Vultr and Scaleway, where compose is then the one mode offered,
the picker says so instead of asking.

**Why:** we ship compose, k8s and k8s-ha right now, and leaving compose-ha out
of the default e2e runs takes them from 16 scenarios to 11.

**Do not undo:** offering it again is adding it to `OFFERED_TIERS`
(`src/lib/deploy/tier-registry.js`) and restoring its docs. Deleting its code
would strand the existing compose-ha environments.

**Guard:** `tests/unit/docs/unoffered-tier-surface-census.test.ts`.

#### 2026-11-25: Status lets your address through before its remote reads (#590)

`vibecarbon status`, run in a terminal outside CI, lets the operator's address
through every deployed environment's firewall before its first remote read.
Each environment records the list its firewall was last pushed
(`operatorCidrsPushed`), and status and every command that needs SSH push the
saved list to one whose record lacks the operator's own CIDR.
`vibecarbon access` pushes each environment with its own provider's token,
where it used Hetzner's for all of them, and carries on past a failing
environment.

**Why:** from a new address every SSH read timed out, and remote health showed
as unavailable with no reason. A command saves an address for the whole
project but pushes only its own environment, so "already listed" was not
enough: after `deploy prod` saved an address, `backup staging` from it stayed
locked out. And an `access remove` that stopped at its first failing
environment left the CIDR open on every environment after it.

**Do not undo:** making status read-only again brings the unexplained
"unavailable" back. Pushing only when the address is new leaves every
environment but the one that saved it closed. Pushing whenever the record
differs from the saved list turns a routine command into a sync of the local
list to every firewall: a stale checkout would re-open a CIDR someone removed
with `access remove`, or drop a teammate's newer one. Refreshing `lastUsedAt`
on every run, not at most once a day, rewrites the committed
`.vibecarbon.json` on every status. A status from cron, a CI job or a pipe
must stay a pure read.

**Guard:** `tests/unit/status/operator-ip-access.test.ts`,
`tests/unit/status/operator-ip-detect-budget.test.ts` and
`tests/unit/access/operator-ip-everywhere.test.ts`.

#### 2026-11-26: CI/CD on k8s is pull only (#591)

`vibecarbon configure cicd <env>` hands each k8s cluster to Flux from the
operator's machine: it installs Flux, gives each cluster its own read-only
deploy key (`vibecarbon flux <cluster>`, rotated on every run), writes the app
image's pull Secret when the package is private, applies the cluster file and
waits for the first sync. Nothing at GitHub connects to a cluster any more. The
`deploy.yml` workflow and the GitHub Environment copies it was seeded with
(`KUBECONFIG_B64` among them) are retired: `vibecarbon deploy <env>` applies
the secrets, the certificate and the backup settings from `.env.local` and
`.vibecarbon.json`, and `configure cicd` names an earlier version's copies at
GitHub without deleting them.

**Why:** the workflow could not work. The runner could not reach the k8s API
on 6443, which the firewall opens only to the operator's addresses; the
`GITHUB_TOKEN` Flux cloned with died when the job ended; and no pull Secret
existed, so a private app image could not be pulled.

**Do not undo:** a workflow that reaches the cluster needs a provider token at
GitHub, to open the firewall for the runner, or a 6443 open wider than the
operator's addresses. `destroy` leaves GitHub alone, because vibecarbon creates
no Environment: deleting one would delete an Environment it never made,
possibly the operator's own.

**Guard:** `tests/unit/deploy/gitops-retired-copies.test.ts`,
`tests/unit/deploy/flux-deploy-key.test.ts` and
`tests/unit/deploy/ghcr-pull-secret.test.ts`.

Renamed on 2026-12-02 (#677): `gitops-retired-copies.test.ts` is
`tests/unit/deploy/gitops-pull-only.test.ts`.

#### 2026-11-26: A compose server holds only a read:packages token (#592)

Compose deploys, compose-ha deploys and compose scale resolve the ghcr pull
credential once, before any server is created or provisioned. A public image
stores nothing and removes any ghcr.io login on the server, leaving every other
registry's login alone. A private image uses a `read:packages`-only token
already on one of the environment's servers, then `GHCR_PULL_TOKEN`, then one
ask on a terminal. A headless run with nothing usable refuses before any server
is created or provisioned. The server's docker login file holds only that token
for ghcr.io, and `ensureGhcrLoginOn` is its only writer. Commands that read a
secret run with `secret: true`, so the output never reaches a CI or DEBUG log or
an error.

**Why:** the server held the operator's whole GitHub. Compose logged every
server into ghcr.io with `gh auth token`, which usually carries `repo`,
`workflow` and `read:org`, and docker keeps it in `/root/.docker/config.json`.
Whoever got root on a server got every repo the operator can push to.

**Do not undo:** a server never gets `gh auth token`; `getGHCRToken()` is for
local probes only. A broad stored token is never reused, and the first deploy
after upgrading rewrites the login it left. Anyone who may have had root on a
compose server under an earlier version should revoke GitHub CLI's token at
https://github.com/settings/applications.

**Guard:** `tests/unit/deploy/ghcr-server-login-census.test.ts` for the login
path, and `tests/unit/lib/secret-read-census.test.ts` with its behaviour test
`tests/unit/lib/command-secret-output.test.ts` for secret reads.

#### 2026-11-27: Vultr k8s clusters point DNS at the master, with no reserved IP

A Vultr k8s cluster makes no reserved IP, as on DigitalOcean
(`VultrProvider.K8S_FLOATING_IP = false`): its domain points at the master's
own public IPv4, the program exports no `floatingIp`, and the master is
replaced create-first. The reserved-IP release, label and sweep code that only
Vultr k8s used is gone. No release made the reserved IP, so nothing migrates.

**Why:** every Vultr k8s destroy failed on it. It was the master's main IP, and
Vultr refuses to detach a main IP until its server is gone (400 "The server
must be closed to detach this IP because it is being used as the main IP").
The provider's instance delete returns before the server is gone, so
`pulumi destroy` deleted the instances in 7 s and then failed on the IP, on
both k8s and both k8s-ha stacks (e2e run 45922250720). It also bought nothing:
failover flips DNS between the clusters, and a resize keeps the master's
address.

**Do not undo:** a Vultr reserved IP given at create as an instance's main IP
can never be deleted in the same `pulumi destroy` as that instance. Bringing
one back needs its own assignment step and a delete that waits for the
instance to be gone, a reaping pass in the e2e sweep, and an entry in
`BILLING_EXTRAS`.

**Guard:** `tests/unit/iac/vultr-k8s.test.ts`,
`tests/unit/iac/floating-ip-backstop-census.test.ts` (a k8s program makes an IP
exactly when `K8S_FLOATING_IP` says) and
`tests/unit/e2e/sweep-reserved-ip-coverage.test.ts` (Vultr's sweep may skip
reserved IPs only while both of its flags are false).

#### 2026-11-27: Vultr stacks drop what Vultr has already deleted before each refresh

Before every `pulumi refresh` (pre-up, pre-destroy, and the one that clears
unfinished creates), a Vultr stack's instances, VPCs, reserved IPs and firewall
rules are read by id. A resource is taken out of the state only when Vultr
answers with its own 404 for that id, and each one taken out is logged. Any
other answer leaves the state alone. The refresh warning now names each failing
resource and its provider's error line, not `error: update failed`.

**Why:** in e2e run 45922250720 (vultr k8s, stack civ3) the backstop released
a reserved IP the destroy could not delete. The destroy then ran once more:
its refresh failed with `error: update failed`, its delete got a 404, and the
environment was kept and reported UNVERIFIED. terraform-provider-vultr 2.27.1
drops a missing resource only when the error contains its own phrase, and
Vultr's 404 says something else for four types. Measured 2026-11-27:

| Type | The provider looks for | Vultr's 404 says |
|---|---|---|
| Instance | `invalid instance ID` | `instance not found` |
| Vpc | `Invalid VPC ID` | `VPC not found.` |
| ReservedIp | `Invalid reserved-ip ID` | `reserved ip not found` |
| FirewallRule | `Firewall rule ID not found` | `Firewall Rule Not Found` |
| FirewallGroup | `"status":404` | matches, so its refresh drops it |
| SSHKey | `Invalid ssh key` | matches, so its refresh drops it |

**Do not undo:** do not widen the check to any 404, or to any non-2xx. A
404 for the wrong path, a 403 from an IP allowlist or an outage would take a
live resource out of the state, and the next up would make it again. Do not
retry the refresh instead: it fails the same way every time.

**Guard:** `tests/unit/iac/vultr-gone-resources-census.test.ts` (every Vultr
type the programs declare is classified, with the measured bodies as fixtures),
`tests/unit/iac/vultr-gone-refresh-sites-census.test.ts` (every refresh in
`src` runs after the check), `tests/unit/iac/vultr-gone-prune-wiring.test.ts`
and `tests/integration/iac/vultr-refresh-prune.test.ts`.

#### 2026-11-27: A cluster node that never joins fails the deploy, with the provider's view (#600)

Every node a k8s provisioning made, the k3s server, the database node and
every worker, has 600 s from the moment the k3s server serves to register and
be Ready. The deploy checks that before the first wait that needs one of them
(`awaitNodesJoined`, run by `applyK3sManifests`' db wait and by the
skipped-apply db pod wait). At the deadline the deploy stops on a server that
never registered, or on a k3s server or database node that is registered but
NotReady. It names each one, with what the provider says about it: its status,
when and where it was made, and its recent actions
(`describeServerForDiagnosis`, implemented for all five providers). A worker
that is registered but NotReady gets one warning line with the same view, and
the deploy goes on. The failover's worker wait is the same check, with no
tolerance: it scales onto those workers. Nothing is retried, rebooted or
replaced.

**Why:** twice a Hetzner database node was lost with nothing recorded. On
2026-11-06 one died after its volume attached. On 2026-11-27 (perf run
45922250720) one was created and never came up. Nothing waited for it to
join, so db-0 sat Pending on its node selector for the db wait's whole 900 s,
the failure named only the pod, and the rig was destroyed before anyone read
the provider's view of the server.

**Do not undo:** do not add a retry or an automatic replacement for a node
that never joins (no retry ladders). Do not fail a deploy on a NotReady worker:
it joined once, so it is a server that still exists, and a deploy from scratch
would not replace it, while an app change must still ship. A NotReady k3s
server or database node blocks the deploy's own waits, so it fails with the
clear message. The provider reads are GETs, one attempt
each under a 5 s abort and 30 s in all, because they run on a failure path
and must never replace the failure they describe.

**Guard:** `tests/unit/deploy/node-join-census.test.ts`, with
`tests/unit/deploy/node-join.test.ts` and
`tests/unit/providers/describe-server-for-diagnosis.test.ts`.

#### 2026-11-27: A node that never joins is probed from its own k3s server (#606)

At the join deadline, each server that never registered is probed from the
k3s server it should have joined, in one ssh bounded at 20 s: two pings and a
3 s connect to port 22 on its private and its public address, and the k3s
server's ARP entry for the private one. Each address gets a `[node-join] from
the k3s server:` log line with those facts, and the node's failure line ends
with one sentence reading them. The provider's view now carries the server's
public and private addresses as the provider lists them, prints both, and the
failure says when the public one is not the address the command waited on.
Linode reads its VPC address with one more bounded GET
(`/linode/instances/{id}/ips`); Scaleway's server read has none (IPAM holds
it), so the database node's recorded private address stands in.

**Why:** three servers never became reachable while their provider said they
were running: Hetzner fsn1 (2026-11-06), Hetzner nbg1 (2026-11-27) and, in
Vultr run 45956890734, the k8s-ha standby's database node, whose every ssh
timed out for nine minutes beside a healthy master in the same firewall group
and VPC. The provider's view could not tell a server that never booted from
one whose public network was broken, or from a wait on the wrong address, and
the rig is destroyed at teardown.

**Do not undo:** do not word a silent private address as anything but the
server not being up there unless the cluster firewall changes with it: the
sentence relies on every provider's firewall admitting ping and port 22 from
the private network (DigitalOcean, Linode and Vultr by rule; Hetzner's
firewall and Scaleway's security group never filter it), and on none
admitting ping, or port 22 from anyone but the operator, from outside. Do
not add a retry, a reboot or a replacement here: it is diagnosis, and it never
throws into the failure it describes.

**Guard:** `tests/unit/deploy/node-join-probe-firewall-census.test.ts` (runs
every k8s program and checks its firewall says what the probe says it does),
`tests/unit/deploy/node-join-census.test.ts` (every node wait passes the
probe, every provider view carries both addresses from its real response
shape) and `tests/unit/deploy/node-join-probe.test.ts` (the script, run only
under stub `ping`, `ip` and `timeout`).

**Later (#669, 2026-12-02):** every provider's k8s node now turns UFW off at boot (`_host-firewall-off.sh`, which only Vultr and Scaleway ran), so the cloud firewall is a node's one filter on all five, as the sentence above assumes; where the image has no ufw the snippet does nothing.

#### 2026-11-27: `update`'s check waits for Ubuntu's daily apt job

`update` reads each server's pending updates only after Ubuntu's daily apt
units are done (`aptWaitForDailyUnits()`, at most 300 s). When the dry run
still fails, the reason names the last line it printed. Every ssh call that
runs apt now has a timeout of at least the waits in its own script (300 s for
the daily units, 300 s for each apt-get's lock wait) plus 120 s: 1,020 s for
the check and the WireGuard install, 1,200 s for the Docker upgrade.

**Why:** perf run 45940611622 (vultr/k8s-ha) checked both database nodes about
4 minutes after they booted, while Ubuntu's apt-daily-upgrade was installing
there. unattended-upgrade exits 1 at once when another one holds its lock, so
both nodes were skipped with "unattended-upgrade exited 1" and nothing more.
`update`'s install and Docker upgrade, and the WireGuard install, already
waited; the check was the one post-boot apt script that did not. Two of those
that waited had bounds shorter than their waits: the WireGuard install had
420 s for up to 900 s, the Docker upgrade 900 s for 900 s with no time to
work. This is the outer-timeout rule of 2026-09-01 (#46) again.

**Do not undo:** do not drop the wait for a retry of the check. Every apt
refresh or unattended-upgrade we run over ssh waits first; only cloud-init,
which runs before apt-daily, and a command we print for a person go without.
Do not shorten a bound below the waits its script holds.

**Guard:** `tests/unit/deploy/apt-daily-wait-census.test.ts`, with the wait and
reason cases in `tests/unit/update/inspect.test.ts`.

#### 2026-11-27: A volume the provider refuses to attach stops the db wait, with the provider's view (#607)

A db rollout wait now stops, with VolumeAttachRefusedError, once the db pod's
FailedAttachVolume event carries a refusal its provider class declares
permanent (`ATTACH_REFUSALS_PERMANENT`) and has held 120 s, the same rule as
the stale attachment. The error quotes the provider's words, the volume, how
many times and over how long, and says waiting does not change it. Only
Vultr declares one: `Block storage is not compatible with this server`. In
the deploy path the failure first logs `[db]` lines with the provider's view
of the database server, its plan now included, and of the volume (Vultr:
`GET /v2/blocks/{id}`, the PV's CSI handle). The restore, failover, reseed and
retired-fence waits stop the same way, without the provider view.

**Why:** Vultr runs 45940611622 and 45966805225 (vultr/k8s restore-deploy):
each time a fresh vc2-4c-8gb database server in ewr took no NVMe volume, every
ControllerPublishVolume answering `{"error":"Block storage is not compatible
with this server","status":400}` until awaitDbRollout's 900 s ran out. Across
the last three Vultr runs a fresh vc2-4c-8gb in ewr got it 2 times in 4, a
fresh vc2-1c-2gb 0 times in about 10, and the one vc2-4c-8gb in ord attached.
It never cleared within a server, Vultr's docs and the vultr-csi issues say
nothing of it, and the rig was destroyed with nothing recorded of the server
or the volume.

**Do not undo:** do not add a wording to a provider's list without a run that
measured it; an unlisted refusal keeps the wait's own timeout. Do not turn
the stop into a retry, a server replacement, an HDD fallback or another
StorageClass: our code does not choose where the provider places a server,
and the error names no command because no CLI step is proven to give the db
role a new server that takes the volume back. Do not make it infra: the e2e
classifier names it (`code: provider refused the db volume attach`) by our
own sentence, never by the cluster event, and keeps it out of INFRA_PATTERNS,
because CI's E2E_RETRY_FLAKES=1 would rerun it on a new server and hide the
refusal behind a green row.

**Guard:** `tests/unit/deploy/db-attach-watch.test.ts` (the detector on both
event shapes, the watch under and over 120 s and with an unlisted wording,
every listed pattern held to a measured message, and the census that every
watched db wait is handed its provider's list),
`tests/unit/deploy/attach-refusal-view.test.ts` (bounded reads that never
throw, named fields only) and the refusal cases in
`tests/unit/deploy/k8s-db-statefulset.test.ts` and
`tests/unit/e2e/classify-failure.test.ts`.

#### 2026-11-27: A probe once added is never removed (#608)

The stale-stack sweep kept two civ4 Vultr k8s-ha stacks forever. Both
recorded a `vultr:index/reservedIp:ReservedIp` that #601 had stopped making,
and #601 removed the type's probe in the same change. A type with no probe
reads unknown, so the sweep could not confirm the IPs gone even though Vultr
answered 404 for both and the account held no reserved IP. The census only
asked for a probe for each type the programs make today, so nothing stopped
the removal. DigitalOcean had the same hole: `ReservedIp` and
`ReservedIpAssignment` left its program in #418 and never had a probe.

The probes are back (Vultr `reserved-ips`, DigitalOcean `reserved_ips`). The
DigitalOcean assignment is gone exactly when its IP is gone, and is never
confirmed present from the IP alone, because a live IP does not say which
droplet holds it.

**Do not undo:** do not delete a probe because no program makes its type any
more. An older stack still records it, and without the probe that stack and
its S3 object stay for good.

**Guard:** the frozen `NEVER_DROP` list in
`tests/unit/e2e/stack-probes-census.test.ts` (adding a type is allowed,
dropping one fails) and the restored cases in
`tests/unit/e2e/stack-probes.test.ts`.

#### 2026-11-27: The e2e failure bundle records the provider's view of every server (#609)

The failure diagnostics of an e2e step now include a section `provider view:
servers of <project>` on every mode and provider. It lists the scenario's
servers by the rule the sweeps use (Hetzner by its `project` label, the other
four by name prefix; both live in `tests/e2e/utils/sweep-core.ts` and the
sweeps call them), reads each with the provider class's
`describeServerForDiagnosis`, and writes one line per server of named fields:
id, status, power and subscription detail, plan, region, created, public and
private address, and recent actions. A listing that fails or is incomplete,
and a read that fails or is still pending at the 30 s bound, is one line each.
It records and decides nothing.

**Why:** CI run 45994716507 (vultr/k8s, step scale): a worker went NotReady
two minutes into an in-place resize and was still NotReady 57 minutes later,
until the scale budget killed the CLI. The step read only `Scale exited with
code 1.` The bundle held kubectl and ssh into the master and db, and nothing
of what Vultr said about the worker (still resizing, locked, old plan,
stopped). The same gap hid a database node that never came up, on Hetzner and
Vultr twice each. The rig is destroyed at teardown.

**Do not undo:** do not log the view or the listing as JSON: Vultr's instance
carries `default_password` and a `kvm` console URL, so only named fields are
written. Do not give the section its own ownership rule: a copy would drift
from the sweeps. Do not raise the bound or add a retry: it is a read of what
the provider says at the moment of failure.

**Guard:** `tests/unit/e2e/provider-view.test.ts`, which also runs the section
against every provider in the e2e registry.

#### 2026-11-27: A node that never joins but answers on its private address is read from the inside (#610)

At the join deadline, each server that never registered and whose private
address answered port 22 `open` in the probe from its k3s server (#606) is
read from the inside: one ssh to that private address, hopping through the
k3s server, bounded at 25 s. It reads the boot marks, `cloud-init status` and
its errors, each interface's IPv4 addresses and the default routes,
networkctl's state, a 3 s TCP connect to 1.1.1.1:443, a lookup of get.k3s.io,
an HTTPS GET of https://get.k3s.io, whether the metadata service answers, and
at most 10 failure lines of cloud-init's output log. Each fact is a
`[node-join] on the node itself:` log line, and the node's failure line ends
with one more sentence: no interface holds the public address, there is no
default route, the route leaves by the wrong interface, the network is set up
and its traffic goes unanswered, or outbound works and the boot stopped at a
named mark with its failure line. Both the deploy and the failover's worker
wait read.

**Why:** Vultr run 45994716507 (14:21Z), the first with #606's probe: the
k8s-ha standby's database node answered `ping 2/2, port 22 open` on
10.159.218.4 from the k3s server and nothing on 66.42.120.170, the fourth
database node lost while its provider said it was running (Hetzner fsn1
2026-11-06, Hetzner nbg1 2026-11-27, Vultr ord in runs 45956890734 and
45994716507). From outside, a public interface with no address or route, a
provider network that passes nothing, and a boot script that stopped for its
own reason look the same, and the rig is destroyed at teardown.

**Do not undo:** do not hop with `-J`: the command line's `-i` and `-o`
options never reach a ProxyJump hop, so the hop is a ProxyCommand running the
command's own ssh to the k3s server, pinned in the env's known_hosts. Do not
pin the node's private address there, or multiplex the inner hop: VPC
addresses repeat across clusters (10.159.218.4 was two servers in that run),
so a pinned key would refuse a later read and a shared mux socket could reach
another cluster's server. Taking the node's key on first sight is acceptable
only while the read sends nothing secret and runs only read-only commands.
Do not log or parse anything it prints before `redactNodeRead`: the cluster's
k3s token, `K10<hex>` shapes and credential assignments are replaced and every
line that says `password` is dropped, and the run's stdout is marked secret so
a failed run is never echoed raw in CI. Do not read a node whose probe result
is missing or anything but `open`, and do not add a retry, a reboot or a
replacement: it is diagnosis, and it never throws into the failure it
describes.

**Guard:** `tests/unit/deploy/node-join-read.test.ts` (the script, run only
under stub `ip`, `curl`, `getent`, `timeout`, `cloud-init` and `networkctl`;
the ProxyCommand split by a real shell into the outer hop's argv; the
redaction; each sentence from its facts; the bound; and a NodesNeverJoinedError
unchanged by a read that fails) and `tests/unit/deploy/node-join-census.test.ts`
(every probe passes the read, built with the secrets it redacts).

#### 2026-11-30: The Vultr e2e scenarios leave ewr (#630)

The Vultr e2e primary is now lax, then ord, sjc and ams (`capacityPreferences.vultr.regions` in
`tests/config.ts`); ewr is not in the list. The k8s-ha standby is pinned to ord by a new e2e-only
`standbyRegion` in `CapacityPreferences`, which `resolveCapacityPair` uses instead of the
customer's default standby. A pin equal to the primary, in a region the mode refuses, or unable
to place the standby roles fails preflight naming the provider and the pin. Providers without a
pin are unchanged, and no product default moved.

**Why:** every Vultr e2e run since 2026-11-27 hit a failure on Vultr's side, and all but one were
in ewr: an NVMe block attach refused with "not compatible", an in-place resize that never
finished, and a fresh server stuck in `pending` on a host that answered "Host error (1)". The
other was ord (a fresh standby with no public network, twice on 2026-11-27). This is an
experiment, Brandon's call, to see whether the failures follow ewr. Only ewr, ord and lax sell
the NVMe block storage the k8s tiers need, and the customer's default standby is ewr for both a
lax and an ord primary, so reordering the list alone would have left the standby in ewr. Backups
still go to the `VULTR_STORAGE_REGION` cluster, so their traffic now crosses regions.

**Do not undo:** do not let a bad pin fall back to the default: that puts the standby back in
ewr without a word. Do not read this as a product change: customers still get the default pairing.

**Guard:** `tests/unit/e2e/region-resolver.test.ts` (the pin honoured, each refusal, no pin means
the default) and `tests/unit/e2e/vultr-reference-scenarios.test.ts`.

#### 2026-11-30: A sweep line a second pass made false is withdrawn on the provider's word (#629)

Every LEAK or UNVERIFIED line the k8s sweeps record between a stack's first
`pulumi destroy` and its second goes through `recordSweepLine`, which needs
the read that can prove the resource gone, or the reason no later step can
change the line. After the second passes, `withdrawGoneSweepLines` asks each
read once, only for a stack whose destroy ran again, and takes the line back
only when the provider proves the resource gone: a listing read whole without
it (`backstopResourceListed`, every class on every provider the sweeps record
it for), or a read by address that answers not found. Still there, an error or
an unclear answer keeps the line. It runs before the bucket and config steps,
the report and the exit code. The orphaned-server sweep also names a server by
`serverName`, so a Vultr or Linode server is no longer printed `undefined`.

**Why:** Vultr run 46477456182 (k8s final-destroy): the first pass failed on a
500 detaching the db instance from its VPC. The orphaned-server sweep deleted
both servers, Vultr finished the detach after it answered, and the backstop's
VPC delete seconds later was refused ("servers are attached"). The stack's
second pass then deleted the VPC (its prune dropped the instances and firewall
rules, not the Vpc) and returned `destroyed: true`. The LEAK line stayed: both
buckets were kept and destroy exited 2 over an empty account.

**Do not undo:** do not withdraw a line on anything but a read that answers
`true` for gone: a timeout, a listing that stopped early, a non-boolean, or a
provider with no read for the kind keeps it. Do not retry the backstop delete
or wait for Vultr's detach instead: the second pass already removes what the
stack's state holds, and a retry ladder only hides why the delete was refused.
Do not record a sweep line straight into the ledger in that window.

**Still open on DigitalOcean:** DigitalOcean keeps listing a deleted SSH key
for up to a minute, and a released reserved IP still answers its read by
address for a while, so the read right after the second pass can still find
what that pass removed, and this false leak can still happen there. It fails
safe: the line stays, the buckets are kept, and the re-run finds nothing and
finishes clean. Do not chase it as a regression, and do not add a wait for it.

**Guard:** `tests/unit/destroy/stale-sweep-line.test.ts` (the run end to end
through the -purge bucket step, the line kept when the VPC is still there or
the read fails, each class withdrawn and kept), the AST census
`tests/unit/destroy/sweep-line-recheck-census.test.ts` (nothing reached from
the window writes a leak or unverified line but `recordSweepLine`), and
`tests/unit/providers/backstop-resource-listed.test.ts` (every kind on every
provider: an empty account is `false`, a 503 throws).

#### 2026-11-30: A resize the provider leaves powered off stops the scale, with the server named (#631)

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

#### 2026-11-30: A project made the default way commits and pushes through its own hooks, and template tests run where a customer runs them (#632)

The traefik access-log check moved from `carbon/tests/structural/` to
`tests/unit/template/traefik-accesslog.test.ts`, assertions unchanged: it
greps the CLI's own `carbon/` and `src/`, so it belongs to the CLI. A census
(`tests/unit/template/template-tests-in-project-census.test.ts`) fails on any
file under `carbon/tests` (and `carbon/vitest.config.ts`) that reaches above
its project root: a relative import or mock that leaves `carbon/`; a path
that climbs out, built from `__dirname`, `import.meta`, `process.cwd()` or a
literal first argument, with join/resolve, `dirname()`, a template string or
`+`, directly or through a variable; a file call, glob, `cwd` or command
argument on a `..` literal; `git`, run directly or in a command line; or a
path through `carbon/`. Template-only tests never ship and are exempt.
test.yml's template job now runs in a project `vibecarbon create -pm npm`
makes from the commit in `$RUNNER_TEMP`: its own `npm ci`, typecheck, the
pre-commit and pre-push hooks create wrote, the db tier with no database
(as the project's build workflow runs it in `npm test`, so every file loads
from the project root), and the build. Only the lockfile audit still runs in
`carbon/`; the db suites run against a real database in template-db.
`lint-build.test.ts` also runs the created project's structural tier, so
`pnpm test:template` catches this locally.

The pre-commit hook create writes (`src/lib/project-hooks.js`) skips lint
until `node_modules` exists, as the pre-push hook already did; the secret
scan still runs. vibecarbon's own commits and pushes (`configure cicd`'s
k8s/ tree, a push-mode compose deploy's build workflow) go through
`src/lib/project-git.js`: the hooks still run, what git and they print is
captured and shown only when a step stops, then one line names the step and
the hook and ends with the command to rerun. An old unguarded hook that
fails for want of `node_modules` gets "run npm install in it" instead.
`configure cicd` skips the push when `git ls-remote` on origin's push URL
says its main is already HEAD, and its commit takes only `k8s/`. A
push-mode compose deploy first looks for CI's image of HEAD; when it is
there, the deploy touches nothing in git. When it is not, the deploy decides
from git, not from what this run wrote: it commits only a CI file HEAD lacks
(the workflow or `.nvmrc`), with a pathspec so nothing else staged rides
along, and pushes only when origin's main is behind HEAD or missing. It
stops with one line saying what to do on a branch other than main (the
shipped workflow builds only main), on a detached HEAD, or when origin's
main has commits the checkout lacks. Its commit used to ignore any failure,
so a hook that stopped it went unseen; once that was fixed, the rerun the
error asked for still found the files written and did nothing; and the
first fix for that pushed whenever origin's main was not HEAD, so a
checkout behind origin, whose image CI had built, ran the pre-push suite
and had its push refused. A Ctrl-C during a hook exits 130 like any other
command. When the hooks let a push through untested because the project
has no `node_modules`, the CLI says which gates were skipped, and the
hooks' own notices are one line ending with the install command. Both
`biome.json` files name the installed Biome's schema
(`./node_modules/@biomejs/biome/configuration_schema.json`), so lint stops
printing the version notice.

**Why:** the A3 proof run (hetzner/k8s, 2026-11-30) on a project made the
default way: `configure cicd e3` died at its own `git commit` (`biome: not
found`, then a raw `Error: Command failed: git commit ...`). After `npm ci`
it died at `git push`: the pre-push suite failed on the traefik test with
`fatal: not a git repository`, because its `join(__dirname, '..', '..',
'..')` is the CLI repo inside the checkout and the project's parent dir
everywhere else. The project's build workflow failed the same way (run
46521182220), so no image was built and `configure cicd` would not hand the
cluster to Flux. The test came in with #234 (2026-10-25) and was green in
CI for five weeks because the template job ran inside `carbon/`. Every
rerun also sat through the pre-push suite (about 30 s) to push nothing.

**Existing projects:** a project made from 2026-10-25 on still has the
broken test (`upgrade` never writes `tests/**`): delete
`tests/structural/traefik-accesslog.test.ts`. One made before today keeps
the unguarded pre-commit hook; `configure cicd` now says to run
`npm install` first.

**Do not undo:** do not move the template job back into `carbon/`: that is
where this hid. A check over the CLI's source goes in `tests/unit/`, never
`carbon/tests/`. Do not commit or push past a project's hooks with
`--no-verify`: they are the builder's gate. Do not pick the failure line
from what the hook printed: a hook can print anything, so the line comes
from which hook ran and whether `node_modules` is there. Do not retry the
`ls-remote` look: one that fails or times out just pushes. Do not gate the
compose commit on what `installCiFiles` wrote this run: the rerun after a
stopped commit writes nothing. Do not plan a compose commit or push before
looking for HEAD's image, commit a CI file the builder only edited, or
commit without a pathspec: each pushes something the deploy did not need.

**Guard:** `tests/unit/template/template-tests-in-project-census.test.ts`
(fails on the old test and on each form above), `tests/unit/lib/template-ci-job.test.ts`
(the job creates, installs, runs both hooks, the db tier and the build in
the project, the tiers it runs are every tier `carbon/vitest.config.ts`
defines, and nothing runs in `carbon/` but the audit),
`tests/integration/template/lint-build.test.ts`,
`tests/unit/create/project-hooks.test.ts` (both hooks run for real per
package manager), `tests/unit/deploy/gitops-push-through-hooks.test.ts`
and `tests/unit/lib/ci-setup-workflow-push.test.ts` (real git, a bare
origin whose post-receive hook stands in for CI, stub tools on PATH; each
deploy run twice, the first stopped by a hook; behind, diverged, another
branch, an edited CI file and an unrelated staged file; the image-first
check, the pathspec, the branch stop and the diverged stop are
mutation-checked), and
`tests/unit/template/biome-schema-local.test.ts`.

### 2026-12: stalled resizes, GitOps rollouts, the deploy branch lock, Scaleway prices, add-on workloads, the k8s-ha handover

#### 2026-12-02: A create reuses a server of its name only by its labels, autoscaler workers are reaped by their labels alone, and no environment name ends in -primary or -standby (#701)

Three fixes to ownership by name. Each provider's `createServer` that finds
its name taken (DigitalOcean, Linode, Vultr and Scaleway look before the POST,
Hetzner after its `uniqueness_error`) reuses that server only when it carries
every label the create sends; otherwise it refuses, naming the server and the
labels it lacks, and never uses or deletes it. The check is written once,
`findReusableServer` in `src/lib/providers/base.js`, and its lookup is strict.
`cleanupAutoscalerWorkers` (`src/destroy.js`) takes a worker by its
`cluster-autoscaler/node`, `cluster` and `environment` labels alone: the
fallback that took any unlabelled server in the network named
`<cluster>-network` is gone. And `deploy` refuses an environment name ending
in `-primary` or `-standby` (`environmentNameProblem` in
`src/lib/environment-name.js`), in its prompt, in the `vibecarbon` menu's
prompt, and for a name given on the command line.

**Why:** the five copies took the first server of the name, whoever's it was,
with a soft lookup that read a refused listing as "none". Scale's replacement
is `<project>-<env>[-role]-new`, which project `proj-e2` env `primary-new`, or
an environment of this project called `<env>-new`, also makes. Scale adopted
that server, and deleted it when a later step failed
(`deleteUnusedReplacement`). The autoscaler fallback deleted a server by the
network's name, the proof #651 and #699 removed elsewhere, and was kept only
for pre-Phase-4 workers, of which none are left. An HA environment `e2` gives its sides' stacks, servers
and `environment` labels `e2-primary` and `e2-standby`; an environment
literally called `e2-primary` shared them, so a destroy of either took the
other's servers and firewall, and `environmentForStack` read it as `e2`.
`project` is not needed on the autoscaler match: `cluster` is
`<project>-<env>`, so with `environment` it names one project. `-new` is not
refused: it collides by name only (scale labels its replacement with the
plain environment), and with the label check a collision refuses the scale
instead of taking the server.

**Do not undo:** do not reuse a server found by its name without its labels,
in a create or anywhere else, and do not make the lookup soft again. Do not
bring back a label-less autoscaler match. Do not accept an environment name
that ends in an HA side's suffix.

**Guard:** `tests/unit/providers/create-server-labels.test.ts` (per provider:
reuse with every label, refusal of another project's, another
environment's, an unlabelled and an unmanaged server with nothing deleted, a
strict lookup; an autoscaled worker as created is the one destroy reaps),
`tests/unit/destroy/hyphen-name-collisions.test.ts` (a census: every
`createServer` asks `findReusableServer` and none looks a server up by name
itself; `findReusableServer` asks strictly and compares the labels),
`tests/unit/lib/environment-name.test.ts`.
#### 2026-12-02: k8s scale records each resize before waiting; k8s-ha proves streaming after the primary too; a standby takes a bigger type from the whole catalog; a type the catalog does not list is refused by name (#702)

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

#### 2026-12-02: A deploy never resizes a running HA pair (#698)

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
#### 2026-12-02: Destroy's compose sweep takes a server by its labels, never by its name (#699)

The compose tiers' surviving-server sweep (`sweepEnvironmentServers` in
`src/lib/destroy/server-sweep.js`) deletes a server only when it carries
`managed-by=vibecarbon`, this project and one of this environment's
`environment` values. A server named in the environment's name family
(`<project>-<env>`, `-primary`, `-standby`, each with scale's `-new` twin) was
taken without its labels. The family (`environmentServerNames`,
`src/lib/destroy/server-naming.js`) and its census are gone.

**Why:** the family took another project's server, or one made by hand, on
every compose and compose-ha destroy: project `proj-e2` env `standby-new` makes
`proj-e2-standby-new`, a name project `proj` env `e2` has too. It was the last
name-only ownership path after #651. It was kept for a provider that drops
labels and for servers made before labels. No provider drops them, and there
are no known users with such a server. Every server vibecarbon creates carries
the labels: the Pulumi programs through `stackIdentity`, and scale's
replacement through `buildReplacementServerArgs`, which each provider's
`createServer` sends.

**Do not undo:** do not take a server's name as proof that it is this
environment's, in the sweep or in any other server delete. A server the
labels do not claim is someone else's.

**Guard:** `tests/unit/destroy/scale-replacement-server-leak.test.ts` (on each
provider's encoding: scale's `-new` server as its `createServer` sends it, and
a renamed one, are swept; a server with one of the environment's names and
another pair's labels, no labels, or no `managed-by` is not),
`tests/unit/destroy/compose-teardown-stacks.test.ts`,
`tests/unit/destroy/hyphen-name-collisions.test.ts` (a census over every
server delete and create in `src/`: each delete uses an id it holds or picks
by labels, and no predicate that reads the labels reads the name; scale's
replacement and the autoscaler are the only creates outside Pulumi).
#### 2026-12-02: HA scale resizes the standby first and settles each side's type before anything changes (#700)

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

#### 2026-12-02: compose-ha runs compose's deploy effects and compose's destroy (#697)

A refactor with fixes. compose-ha's deploy runs the compose effects
(`src/lib/deploy/effects/index.js`) on both servers through `composeNodes`
(`effects/compose-nodes.js`): setup, image delivery, registry logins, the
bundle upload, the stack pull, the db ledger check, the role file, the admin
wait, the audit and the backup cron are each written once.
`effects/compose-ha.js` keeps only what a pair has: both regions, the
replication ports and overlay, the standby's stack and ACME role, the
streaming check, the reconverge and the pair's record. compose-ha's destroy
is compose's (`destroyComposeTier` in `src/destroy.js`) over its two stacks;
`destroyComposeHA` and `resolveHaServers` are gone.

**Why:** the copies had drifted. compose-ha had no ledger gates on setup,
logins or the bundle, kept a stale pinned host key for a new machine at a
recycled address, re-pinned every deploy, and waited on the primary's
postgres in a loop that carried on after 30 tries. Its destroy deleted its
firewalls and SSH key by name with no foreign-claim check (#651), deleted
servers found by name without reading their labels, and dropped a failed
health check delete. Single compose ignored an SSH wait that timed out, and
a failed direct build called `process.exit(1)`, as did an unhealthy app at
verify-health, so the deploy's finally blocks never ran.

**Do not undo:** do not give compose-ha its own copy of a compose effect or
of the compose teardown. A difference between the tiers is data on a node
(its stack, role, label, type) or a step only a pair runs. Do not bring back
a wait on the primary's postgres before the replication overlay: the admin
wait and the audit prove it, and the overlay recreates the db right after.

**Guard:** `tests/unit/deploy/compose-nodes.test.ts`,
`tests/unit/deploy/plan/deploy-plan.test.ts` (compose-ha's step order, and
"a step both compose tiers run is one compose effect"),
`tests/unit/destroy/compose-teardown-stacks.test.ts`,
`tests/unit/destroy/hyphen-name-collisions.test.ts` (the claim census over
every file in `src/`), `tests/unit/deploy/deploy-gates.test.ts`.

#### 2026-12-02: compose-ha gets the replication rule, restore exit code, standby view and e2e checks k8s-ha has (#694)

Four places where compose-ha did less than k8s-ha now do the same:

- Every compose program but Vultr's declares the replication rule (UDP
  51821) from the peer stack's recorded server, through the one
  `replicationPeerIpFor` k8s-ha's programs use (#594), and builds it with the
  provider's one rule builder both tiers call (`hetznerReplicationRules`,
  `digitaloceanReplicationRules`, `linodeReplicationRules`, and Scaleway's
  `scalewayInboundRules`, in the REST writers' order). The compose-ha REST
  opener stays the bootstrap writer and Vultr's only writer.
- A compose-ha restore whose standby re-seed fails throws
  `RestoredDatabaseError` and exits 1, as k8s-ha does. k8s-ha now throws it
  for a re-seed failure alone too, so both tiers record the restored lineage
  and never print "Restore failed".
- `status` reads the standby's own view (`buildStandbyReplayQuery`) on
  compose-ha over SSH, through the same psql runner as the primary, started
  beside the primary's queries.
- The e2e firewall read runs on compose-ha at verify-scale, verify-failover
  and reconverge-deploy, and verify-scale checks replication there.

**Why:** an up resets an inline firewall to what its program declares. No
compose program declared the rule the deploy wrote over REST, so any up
after the first (a CLI upgrade, an operator CIDR change, a reconverge)
removed it, and on Hetzner (`replaceOnChanges: ['*']`) replaced the whole
firewall. A restore that left the standby on the old timeline exited 0, and
`status` could not show a standby that had dropped off the primary.

**Do not undo:** do not drop `replicationPeerIp` from a compose program
build, or the rule disappears on the next up. Do not let a failed standby
re-seed return normally from either restore runner. `reseed_in_place` and
the db_created_once checks stay k8s-ha only: they read the CSI volume attach
state, which a compose db on local disk does not have.

**Guard:** `tests/unit/iac/k8s-firewall-round-trip-census.test.ts` (both
tiers' programs, and both compose-ha build sites),
`tests/unit/iac/replication-peer-input.test.ts`,
`tests/unit/deploy/compose-ha-infra-skip.test.ts`,
`tests/unit/restore/compose-ha-reseed.test.ts`,
`tests/unit/status/replication-lag.test.ts`,
`tests/unit/e2e/scale-ha-checks.test.ts`.
#### 2026-12-02: One failover flow for both HA tiers (#695)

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
#### 2026-12-02: One health gate, one TLS gate and one HA DNS writer for every tier (#696)

A refactor, and compose-ha gains the health gate it lacked. Each of these had
a copy per tier, and each is now written once:

- The deploy's last gates are plan steps every tier runs, in this order:
  `verify-health`, `verify-tls`, `snapshot-tls`
  (`src/lib/deploy/effects/gates.js`). Single k8s and k8s-ha ran theirs in
  the orchestrator after the plan (`probePublicHealth`, `verifyK8sTls`);
  single k8s's DNS barrier is its plan's `update-dns` step now. On k8s-ha the
  gates run before the summary, the retired-cluster fence and the backup
  fence.
- What each gate asks stays its runtime's. The health gate asks the app on
  the role primary over SSH on compose and compose-ha (an unhealthy app
  exits 1 with the containers' state and log tail), and the public URL with
  verification off on k8s and k8s-ha (20 minutes, a dump of the cluster,
  then a throw). The TLS gate is one look for every tier
  (`waitForTrustedTls`: a TLS handshake with full verification, resolved
  through public DNS); on k8s it runs the ACME issuance watchdog once a
  minute and names cert-manager as the one retrying, on compose it reads
  the Traefik log tail. The snapshot copies acme.json from the role primary,
  or Secret/vibecarbon-tls from the serving cluster.
- `writeHaRecords` (`src/lib/deploy/dns-result.js`) writes both HA tiers'
  records from the deploy's nodes, at each tier's own target: a compose
  server's IP, a k8s side's ingress IP. `k8sHaSideNode` moved into
  `effects/k8s-ha.js`, which fills `ctx.nodes` as compose-ha's
  persist-pending-config does. Its span is `deploy.ha.dns.setup` for both
  tiers (compose-ha's was `deploy.ha.compose.dns.setup`; nothing reads it).

**Why:** the copies drifted. compose-ha had no health gate, so an unhealthy
primary deployed as a success. The k8s TLS look was an HTTPS request every
10 s while compose's was a handshake every 5 s. The HA writers differed in
whether a rewrite waited for the 0.0.0.0 warm-up, in a `region` field no
backend reads, and in the warning for a managed provider with no token or
zone id, which only k8s-ha printed; compose-ha prints it now.

**Do not undo:** do not run a gate from the orchestrator or give a tier its
own copy: put what differs in `effects/gates.js`, keyed on the tier's
runtime. Keep `deploy.health.probe`, `deploy.tls.ready` and
`deploy.tls.snapshot` on the spans they measure: the e2e deploy budget
subtracts the TLS first look. Do not call a backend's setupHA anywhere but
`writeHaRecords`.

**Guard:** `tests/unit/deploy/deploy-gates.test.ts` (each gate on every
tier; compose-ha's plan fails on an unhealthy primary),
`tests/unit/deploy/verify-tls-ready.test.ts`,
`tests/unit/deploy/plan/deploy-plan.test.ts` (every tier runs the three
steps once each, in order), `tests/unit/deploy/ha-dns-writer.test.ts` (both
HA tiers make the same DNS calls for the same pair).

#### 2026-12-02: k3s boot blocks, k8s node labels, Pulumi state quirks and provider error reads are written once (#692)

A refactor. Each of these had a copy per provider or per role, and each is
now written once:

- The k3s boot scripts' five-attempt install loop, their registries.yaml
  and Hetzner's node-address wait are includes (`_k3s-install.sh`'s
  `k3s_install`, `_k3s-registries.sh` from `REGISTRY_IP`,
  `_hetzner-node-ips.sh`). Every role's install flags and registries.yaml
  render the same; the install log lines no longer name the role, so
  boot-timing's `k3s install attempt` grep sees worker and db retries too.
- `k8sNode` (`src/lib/iac/k8s-node.js`) gives every k8s program's node its
  labels and user data. Hetzner's static nodes now carry `cluster`, as the
  other providers' nodes and Hetzner's autoscaler workers already did.
- `lib/iac/index.js` names no provider: Vultr's gone-resource probes and
  firewall rule repair and DigitalOcean's size-refusal message are provider
  hooks (`STATE_GONE_PROBES`, `repairRefreshedState`, `upFailureExplainer`,
  null on `BaseProvider`).
- `loadCatalog` is DigitalOcean's, Linode's and Vultr's `fetchServerTypes`;
  `refusalReason` with each provider's `errorReason` reads every API error
  body. The lazy-loader statics stay one literal `import()` each: a helper
  would remove nothing, and knip, vite and `vi.mock` need the literal.

**Why:** a fix to one copy missed the others. Hetzner's nodes lacked the
`cluster` label for that reason, four error messages said "unknown error"
in lower case, and DigitalOcean's droplet create threw a JSON parse error on
a non-JSON refusal where every other read said "Unknown error".

**Do not undo:** do not copy the install loop or the registries.yaml heredoc
back into a boot script, and do not branch on a provider id in
`lib/iac/index.js`: give the provider class a hook.

**Guard:** `tests/unit/iac/cloud-init-include.test.ts` (every script takes
the includes), `tests/unit/deploy/k3s-install-snippet.test.ts`,
`tests/unit/iac/k8s-node.test.ts` (every program's nodes carry `cluster`),
`tests/unit/iac/iac-names-no-provider.test.ts`,
`tests/unit/providers/base-template-helpers.test.ts`.
#### 2026-12-02: One saved shape for an HA pair, one reader, one role swap (#693)

A refactor, the base for one failover flow and for merging compose-ha's
deploy steps. The two HA tiers saved their pair in two shapes: compose-ha put
`role: primary|standby` on its two `servers[]` entries, k8s-ha recorded the
clusters under `ha.primary` / `ha.standby` and put the same roles on
`servers[]` too. Two swaps (`swapHaRoles` in failover.js, `swapComposeHaRoles`
in compose/ha.js) flipped them, and readers guessed from either record,
from entry names, or from `servers[]` order.

The shape now, for both tiers:

- `ha.primary` and `ha.standby` are the record of the roles. Each names the
  Pulumi stack serving that role (`stack`, `<env>-primary` or
  `<env>-standby`, the identity a node or cluster is born with). On k8s-ha
  each also carries its cluster's addresses (`masterIp`, `ingressIp`,
  `floatingIp`, `dbIp`, `dbPrivateIp`), `region` and server types;
  `standbyWorkerSpec` and `scaleUpList` stay k8s-only.
- A `servers[]` entry of an HA side carries its `stack` and no role. Array
  order and names say nothing about who is primary. Single k8s entries keep
  `role: master|db|worker`; a single compose entry has none.
- `resolvePair(envConfig)` (src/lib/cli/resolve-primary.js) is the one
  reader: each side is its `ha.<role>` record merged over the `servers[]`
  entry of the stack it names. `resolvePrimary`, `serverRole`, destroy,
  status, scale, update, restore, diagnose and failover read through it.
  Both roles naming one stack is refused with the record to fix: no deploy
  guesses which node holds the live database.
- `swapHaRoles` (src/lib/deploy/failover-guard.js) is the one swap. It
  exchanges the two `ha` objects and nothing else, takes the regions from
  the sides, records the attempt id, and throws on a missing environment or
  pair (the k8s copy only warned).
- Every tier's deploy result lists its nodes in one shape
  (`deployResult.nodes`: role, name, ip, region, stack, types), and the
  final save writes `servers[]` and the pair from it (`nodesRecord`). The
  guesses it replaced (`deployedPrimaryIp`, the per-tier `servers[]`
  builders, "prefer the persisted servers if some have an id") are gone.

No migration: an environment saved in the old shape reads as having no
recorded primary until it is deployed again.

**Why:** a failover that swaps roles in two places can be saved half done,
and every reader that picked one of the two records, or a name, could act on
the retired node.

**Do not undo:** do not put a role back on a `servers[]` entry of an HA side,
and do not read `ha.primary` / `ha.standby` by hand outside resolvePair and
the files that write them. A failover changes the roles in one place only.

**Guard:** `tests/unit/cli/no-positional-primary-census.test.ts` (the pair is
read only through resolvePair), `tests/unit/deploy/ha-records-round-trip.test.ts`
(each tier's final save reads back, and swapped after the swap),
`tests/unit/failover/swap-ha-roles.test.ts`, `tests/unit/cli/resolve-primary.test.ts`.

#### 2026-12-02: A provider is configured only with its storage keys (#690)

`vibecarbon configure` counted Hetzner, Linode and Vultr as configured with
the API token alone, and called their storage keys "needed for backups &
uploads". Every deploy keeps its Pulumi state in the provider's object
storage, and since #683 every command syncs the project's state there, so a
token alone got no further than `create`. Every provider is now configured
only with its token, its companions and its storage keys, as DigitalOcean
already was, and the storage prompt says the keys hold the project's state.

**Do not undo:** do not count a provider as configured on its token alone
while state lives in its object storage.

**Guard:** `tests/unit/configure/providers-menu.test.ts`.

#### 2026-12-02: Provider facts live on the provider classes, and callers stop branching on a provider id (#688)

A refactor: no provider sends or answers anything it did not before. Each
provider has one `OS_IMAGE`, read by both of its Pulumi programs, scale's
replacement server and the autoscaler config. `configure`'s provider menu,
the app key's shared-key reason and destroy's CSI driver table read provider
statics (`OBJECT_STORAGE_LABEL`, `TOKEN_COMPANION_ENV`,
`appKeySharedCause`, `CSI_DRIVER`) instead of tables keyed by provider id.
The default provider for an environment with none on record comes only from
`providerIdFor`. `deleteFirewallByName` (four providers), `k8sRegionProblem`
(Linode, Vultr) and Linode's wait loop share one body each in `base.js`. The
DigitalOcean and Vultr reserved-IP code left from before their k8s clusters
dropped reserved IPs is gone.

**Why:** a fact written in a provider class and again in a table elsewhere
gets changed in one place. A new provider had to be added to each table by
hand, and missing one left it without a menu hint, a CSI reader or a status
reason.

**Do not undo:** the provider facts stay on the classes. (`configure`'s
token-only rule for Hetzner, Linode and Vultr, kept here as an id check, was
decided again the same day: see the entry above.)

**Guard:** `tests/unit/providers/ubuntu-release-census.test.ts` (each
program reads `OS_IMAGE` and restates no image),
`tests/unit/configure/providers-menu.test.ts` (every hint and env key), and
the per-provider tables in `lookup-and-delete-errors.test.ts`.
#### 2026-12-02: The tier registry says what each tier is, and "is HA" has one definition (#687)

`src/lib/deploy/tier-registry.js` holds one table of each tier's traits: its runtime (compose or k8s), whether it is an HA pair, and whether its role primary can be write-fenced. `TIERS`, `isHATier`, `isComposeTier`, `isK8sTier` and the new `runtimeOf` and `hasWriteFence` read it. Six reads that took "is HA" straight off the config, four different ways (restore twice, status, failover, scale twice), ask `isHATier` now. Thirteen comparisons that named one tier are gone: twelve that meant a trait ask the registry (the retired fence's six, status's container targets, failover's abort backend and production gate, the compose scale's stack name), and one in the k8s DNS writer could never be false. Deploy's two write-fence checks ask `hasWriteFence` instead of "HA or compose". No behavior changed for any tier.

**Why:** an audit of the tiers found 65 comparisons with a tier id in `src/` and four definitions of "is HA". Each new "is HA" answer was proven equal to the old one for every record shape a tier writes today before it was replaced.

**Do not undo:** do not write `tier === 'k8s-ha'` where a trait is meant, and add a trait only when a caller reads it. A comparison about one tier (its plan, its record shape, a step only it runs) stays named.

**Guard:** `tests/unit/lib/deploy/tier-traits.test.ts` (every trait of every tier, and the "is HA" proof table) and `tests/unit/lib/deploy/tier-predicate-census.test.ts`, which now also holds the count of one-tier comparisons in each `src/` file.
#### 2026-12-02: Destroy deletes an HA deploy's health checks, and every DNS backend has one shape (#689)

Destroy now deletes the Cloudflare health checks an HA deploy creates. One
function names a node's check, `haHealthCheckName`
(`src/lib/dns-provider.js`): the project and the node's Pulumi stack,
`<env>-primary` or `<env>-standby`. Both HA DNS writers pass that name to
`setupHA`, and destroy derives the same names from the saved config
(`planDestroyTargets`), with the domain's own check (`<domain>-health`,
which the warm-up writes on every tier).

Every DNS backend takes `setupSimple`, `setupHA`, `upsertApexAndWildcard`
and `deleteApexAndWildcard` from `dnsBackend`
(`src/lib/dns-backend-helpers.js`), built from the backend's own record
writer and delete. A backend keeps its own where its model differs:
Scaleway's pair delete, Hetzner's upsert, and Cloudflare's setups and
upsert. One `RECORD_TTL` (60) replaced ten TTL constants. DigitalOcean's,
Linode's and Vultr's DNS backends walk pages with their provider's exported
walk (`walkDigitalOceanPages`, `walkLinodePages`, `walkVultrCursor`), as
Hetzner's already did with `listHetznerPages`.

**Why:** k8s-ha named its checks by region (`<project>-<region>`, so two
environments in the same regions shared them), and destroy deleted
`<server.name>-health` over servers k8s-ha saves as `primary` and
`standby`: every k8s-ha check was left behind. DigitalOcean's and Vultr's
setup and delete functions were a 134-line clone, and each of the three DNS
page walks copied its provider's loop.

**Do not undo:**
- Name a node's check by its stack, never by its role or region: a
  failover swaps the roles, and the stack stays with the node. Destroy
  derives the names from the saved config.
- Scaleway's pair delete stays sequential: two PATCHes in flight race on
  the zone's SOA serial. Hetzner's upsert stays its own: its writes return
  rrsets. Cloudflare's setups create health checks and write at TTL 1
  ("auto").
- A provider walk returns the failed `response` so its DNS backend can
  throw the API's own message. The provider module's own listings drop it,
  so the provider classes answer with the status alone, as before.

**Guard:** `ha-health-check-names.test.ts` (the names deploy creates equal
the names destroy deletes, for both HA tiers, before and after a failover),
`dns-backend.test.ts`, `dns-failover-ttl-census`, `dns-page-walk.test.ts`,
`shared-helper-consumers`.

#### 2026-12-01: Every command stops on a stalled resize, and a server that stops answering counts (#635)

The stall watch (#631) moved into runUp, the one place a Pulumi update
runs (`src/lib/iac/index.js`), and arms on the provider alone: a deploy, a
`deploy -restore` and a failover's converge are watched as the scale was,
and each stop names its own command and the line that runs it again. A
server still on its old plan is down when it is powered off, as before, or
when Vultr reports it running and it no longer answers on its SSH port from
the operator's machine after answering earlier in the same up. 20 minutes
of either, without a break, stops the up. A failover's stop says how many
workers it left on the standby, read from the standby stack's state, and
names the deploy that takes the standby back to 0 workers if the operator
calls the failover off. When the failover's journal is set (a resumed
failover), a deploy refuses, so the stop names
`vibecarbon failover <env> -abort` first. A compose server's stop says the
app may be down, since the app runs on it.

**Why:** #631 watched only the scale, through a rerun command only the
scale passed, and the other commands resize Vultr servers through the same
update. Vultr run 46515843791 (2026-11-30, vultr/k8s scale in lax) showed a
third shape: the database server stopped answering about 16 minutes into
the scale's up (`ssh: connect to host 140.82.17.173 port 22: Connection
timed out`, NodeNotReady from about 21:59Z) while Vultr reported `status
ok, power running, subscription active, plan vc2-1c-2gb` for the rest of
the hour, so the power-only watch never fired. The healthy numbers behind
the 20 minutes (about 7.0 and 9.2 minutes down on the old plan) came from
Postgres's log gaps, which is the guest's downtime, so they bound a quiet
spell as well as a powered-off one. 20 minutes is about twice the longest;
the stall stayed quiet for 44 minutes or more.

**Do not undo:** do not count a running server as down on silence alone.
It counts only after it answered earlier in the same up, so a machine the
firewall does not let through (an operator off the operator CIDRs) never
stops a resize. A probe that could not run (no address, no route, the
network down, an ICMP unreachable) is no news, never silence, and one
answered attempt clears the clock. Each read makes three attempts 2 s
apart, because a home router drops SYNs in bursts. Probe the SSH port, not
the Kubernetes API: the master may be the server resizing. A failover's
stop does not take the standby back to 0 workers: that converge would
reach the stuck server through the same stack again. It counts the workers
it left from the state, not the stack's outputs, which a stopped up never
registers (they still show the last finished up's). It forgets the
standby's `k3s-infra` ledger step: that step's inputs (0 workers) are
unchanged, so without it the deploy it names would skip the standby's up
and leave the workers. Its hint offers no start during the resize: Vultr
documents none, and the rerun asks for the same resize anyway. The deploy's
rerun line leaves out `-full`, and the failover's leaves out `-confirm`,
which production asks for each time. Still no retry, no start and no
replacement.

**Guard:** `tests/unit/iac/resize-stall-every-up-census.test.ts` (the
engine update in runUp alone, counting every call of a member named `up`
whatever its arguments; every upStack caller naming its command, and
upStack never bound under another name; no CLI up and no REST resize on
any provider),
`tests/unit/iac/up-stack-resize-stall-armed.test.ts` (armed with no caller
context, not on the other four providers, a provider that cannot be built
is a failed read), `tests/unit/iac/resize-stall-every-command.test.ts`
(under each command: the healthy 9.2- and 18-minute resizes not stopped, a
stall stopped at 22.0 minutes in that command's words, an hour of failed
reads, a create in flight; run 46515843791's timeline stopped at 35.5
minutes, quiet healthy resizes, one answer clearing the clock, a probe
that could not run),
`tests/integration/iac/resize-stall-every-command.test.ts` (the real
engine: a failover's converge never terminated while a create is in
flight, and its rerun resizing in place and creating nothing; a deploy's
quiet stall and its rerun; the failover's workers counted from the
state, its outputs still the last finished up's),
`tests/unit/lib/tcp-answers.test.ts`, and the failover and deploy wiring in
`tests/unit/failover/pilot-flow.test.ts` (the workers left, the ledger step
forgotten, the deploy line) and
`tests/unit/deploy/deploy-rerun-command.test.ts`.

#### 2026-12-01: A push to main rolls out on a GitOps cluster, and the CLI stops fighting Flux (#636)

The build workflow gained a `deploy-branch` job: once the tests pass and the
image is pushed on a push to `main`, it builds one commit, main's HEAD with
every app image line under `k8s/` pinned to the digest just pushed, records
its source and image as `Vibecarbon-Source:` and `Vibecarbon-Image:`
trailers, and force-pushes it to `vibecarbon/deploy` with a lease. Flux's
GitRepository follows that branch. The job runs one at a time and skips when
the branch already carries a newer source that is still on main; a source no
longer on main does nothing, and a reset of main deploys the older commit. A
newer push cancels an older run's test and build only (job-level groups, and
a rerun waits instead of cancelling), never a move, so the branch ends on
the newest green build; once the branch exists, a build with no image line
of the repo fails.
`configure cicd` refuses a cluster file following another branch, a build
workflow with no `deploy-branch` job (naming `vibecarbon upgrade`) and a
Deployment Flux applies that declares `replicas:`, and its image check reads
the branch (`gh`) and HEADs the pinned digest at ghcr: no branch yet stops
with wait for the build, run it again, which a first run always does.

Before any side gets Flux, `configure cicd` reads each cluster it hands over
(`readFluxHandoverBlockers`, again in `handOverCluster`) and refuses one
whose app Secret's `SITE_URL` is not `https://<domain>`, naming
`vibecarbon deploy <env>`: only a deploy with this version writes it, in
GitOps mode too. After Flux's first apply, the handover writes the counts
again per role (`settleCountsAfterHandover`): the branch's base declares
none, so that apply resets every count Flux's own manager or `kubectl` owned
to 1.

Review round 2 found the first version of that read looping: it also refused
an app that reads `SITE_URL` from the ConfigMap, and on a cluster an older
`configure cicd` handed to Flux following `main`, Flux keeps applying that
app and a deploy (GitOps mode) never touches it, so "deploy once" never
cleared it. What the live app reads does not matter, since Flux replaces it
with the branch's. The count check (a `kubectl*` manager owning a count
other than 1) went too: on that cluster Flux's own manager owns every count,
and the old Flux puts each declared one back, so no deploy could move them.
Writing them after the first apply moves every one.

Review round 3 found the handover could give Flux a branch built from
`main`'s older `k8s/`: `deployK8sGitOps` pushes the upgraded `k8s/` and hands
over seconds later, long before that push's build, so Flux's first apply
was whatever branch an earlier build left. The CLI's own hints (stage 1's
"commit and push" the workflow, the missing `deploy-branch` refusal) make
exactly such a branch: the new workflow over the old base, whose app reads
`SITE_URL` from the ConfigMap (`https://app.example.com`) and declares
`replicas: 2`, which would undo the count step on a standby. Now
`deployK8sGitOps` passes the sha its push left on origin's `main`, and
`assertAppImageBuilt` refuses before the root unless the branch's
`Vibecarbon-Source:` is that commit or a later one
(`builtFromPushOrLater`: GitHub's compare, `identical` or `ahead`; a branch
with no source is not the workflow's). It stops, as no branch at all does,
rather than waiting: the build runs the project's tests and can fail, and a
rerun pushes nothing new, so it passes once the build is green. "Source
contains the push" was chosen over comparing the `k8s/` trees: it is one
call and one sentence to explain, and Flux then runs exactly the build of
the code the operator has; a tree compare would save the wait only on a
push that changed nothing under `k8s/`, which a handover after
`vibecarbon upgrade` never is.

`vibecarbon deploy` reads from the cluster whether Flux runs it (the
Kustomization CRD, then `flux-system/vibecarbon-base`). There it builds,
delivers and patches in no image, applies only what `vibecarbon-base` strips
from its build, still writes both Secrets and runs Pulumi, and says in one
line that ci/cd rolls out the code. The app and add-on Deployments declare no
`replicas:`; every CLI write of a count (deploy's floor raise and standby
zero, restore, failover, the retired fence) is a merge patch of
`spec.replicas` alone under the `flux-client-side-apply` field manager
(`src/lib/deploy/k8s/replicas.js`), as is the app's Secret-versions patch.
`SITE_URL` moved from the shared `vibecarbon-config` ConfigMap into the app
Secret, which the app and the add-ons read it from by key; a deploy refuses
a `k8s/base` that still reads it from the ConfigMap in its preflight, before
any server exists, and names `vibecarbon upgrade`, since nothing fills the
ConfigMap's placeholder now (`site-url-readers.js`; `configure cicd` and
`renderK8sBase` ask too). The dead
`{{IMAGE_TAG}}` render in `gitops-deploy.js` is gone.

**Why:** a code read after #591: the build pushed `:main`, the manifests Flux
applied never changed, and `imagePullPolicy: IfNotPresent` meant only nodes
without a cached copy pulled a new build, so a push rolled out nowhere, or to
some pods. `vibecarbon deploy` on a GitOps cluster sideloaded and patched a
laptop image, reported success, and Flux put `:main` back within ten minutes.
Flux owned `replicas: 2`, so it fought the HPA and undid the standby's zero
and restore's scale-down. Flux's server-side apply takes over fields written
by any `kubectl`-named manager (`kubectl scale`, a plain `kubectl patch`) and
removes those its manifests leave out, but keeps `flux-client-side-apply`'s
(Flux FAQ, "Why are kubectl edits rolled back by Flux?"). #591 is in no
release (`git tag --contains 1e2bc176` is empty), so no released cluster runs
Flux.

**Do not undo:** do not point Flux at `main` or pin `:main` again: a tag every
node caches is the bug. Do not let the job push to main, or run on tag
builds. Do not drop the source check for the concurrency groups alone: a
finished older build still moves the branch, and a rerun of an older build
(the actions tab's "Re-run jobs") finishes after a newer one. Do not put the
cancel back on the whole run: a newer push that then goes red would leave
the newest green build undeployed. Do not put `replicas:` back on a
Deployment Flux applies, or write a count with `kubectl scale` or a plain
patch: Flux would take it over and remove it. Do not have `deploy` decide
GitOps from local config: the cluster is the record, from any checkout.
A cluster deployed by an earlier CLI dips to one app pod once on its first
deploy with this version (the three-way merge drops the count it last
applied). Do not drop the handover read of the app Secret, or Flux starts
the app on .env.local's address. Do not refuse on what the live app reads or
on who owns a count: neither is something a deploy can change on a cluster
an older Flux runs. Do not move the count step before Flux's first apply:
that apply is what resets them. Do not drop the source check or let it
accept a branch built before the push: the count step and the address both
assume Flux's first apply is the pushed `k8s/`.

**Guard:** `tests/unit/deploy/deploy-branch-workflow.test.ts` (the job's shape,
and its own script against throwaway git repositories: every order of three
builds ends on the newest, a reset of main, a source off main, the template's
own `k8s/`, no digest), `tests/unit/deploy/gitops-cluster.test.ts` (the read
against a fake cluster, and the Flux and CLI split of the template's base
under real `kubectl kustomize`), `tests/unit/deploy/gitops-deploy-guard.test.ts`,
the GitOps cases in `tests/unit/deploy/k3s-apply-manifests-ordering.test.ts`,
`tests/unit/deploy/replicas.test.ts`, the `vibecarbon-config` key check in
`tests/unit/deploy/auth-config-wiring.test.ts`, the stale `SITE_URL` refusal in
`tests/unit/deploy/k8s-addon-pvc-storage-class.test.ts`,
`tests/unit/deploy/site-url-readers.test.ts` (either key order, and the
preflight's place in the prompts),
`tests/unit/deploy/flux-owned-writers-census.test.ts`
(every write Flux could undo is recorded with its reason), the branch cases
in `tests/unit/deploy/ghcr-pull-secret.test.ts`, the older-cluster cases in
`tests/unit/deploy/flux-handover.test.ts` (a branch built before the push
stops before the root with the counts untouched, one built from the push
or a newer push hands over; `builtFromPushOrLater` is checked against a
real history in `tests/unit/deploy/ghcr-pull-secret.test.ts`; an older
`configure cicd`'s
cluster passes after one deploy, and its counts end where the CLI keeps
them, per role, after Flux's first apply; the fake is
`tests/_shared/flux-handover-cluster.ts`) and
`tests/unit/configure/cicd-operator-ip-gate.test.ts` (refused before either
side is handed over), and the workflow, branch and `replicas:` refusals in
`tests/unit/deploy/gitops-handover.test.ts`.

Removed on 2026-12-02 (#677): the stale `SITE_URL` refusal, with
`site-url-readers.js`, its test and its case in
`k8s-addon-pvc-storage-class.test.ts`. `auth-config-wiring.test.ts` still
holds the template to reading `SITE_URL` from the app Secret.

#### 2026-12-01: Only a build of main can move vibecarbon/deploy (#637)

`configure cicd <env>` now locks `vibecarbon/deploy`, the branch Flux
applies, so only a build of `main` can move it
(`src/lib/deploy/k8s/deploy-branch-guard.js`). Once per run, after every
check that can refuse the run and before its push to `main`, it checks for
admin rights, then sets up four things on the repo: an Actions environment
`vibecarbon-deploy` whose deployment branches are `main` alone (custom branch
policies, one policy of type branch, any other removed); a ruleset on
`refs/heads/vibecarbon/deploy` (`creation`, `update`, `deletion`,
`non_fast_forward`) whose only bypass is `DeployKey`, found by name and
updated in place, and on the run that first makes it, the branch is deleted
before it and read again after it: unless GitHub confirms it gone (a 404),
the ruleset is deleted again so the next run starts clean, and the run
stops; a new ed25519
deploy key with write access, titled `vibecarbon deploy branch`, whose
private half (OpenSSH's own format, which the runner's ssh reads) goes on
`gh`'s stdin into the environment's `VIBECARBON_DEPLOY_KEY` secret; and the
repo variable `VIBECARBON_GITOPS=true`. Then it removes every other key with
that title, and names once any other deploy key that can write, since the
bypass covers every one. The build's `deploy-branch` job runs only where
that variable is set, declares the environment, drops `contents: write`
(every job's token is read-only for contents now), and pushes over ssh with
that key, trusting only GitHub's published host keys, pinned in the
workflow; a refused push names a key `configure cicd` replaced mid-build.
`configure cicd` refuses a build workflow whose job does not use the key,
naming `vibecarbon upgrade`, and the missing-branch refusal says to run the
build workflow on `main` when there is nothing new to push. Where the plan
lacks a part (GitHub's 403 "Upgrade to GitHub Pro or make this repository
public"), `main` decides: unprotected goes on with one line, protected
stops. A private repo on GitHub Free has environments but no rulesets or
branch protection (probed live on an organization's repo, 2026-12-01), so
the branch stays open there and the key stays in the environment; only a
plan that refuses the environment itself puts the key in a repo secret. Any
other failure stops the run before a key exists.

**Why:** #636's job pushed with the run's `GITHUB_TOKEN`. Flux runs what the
branch holds, so whoever can push it decides what runs in production, and
anyone with write access can get a `GITHUB_TOKEN` with `contents: write` from
a workflow on a branch of their own. Every such push is the same Actions
actor, so no rule can tell main's build from theirs. On a repo whose `main`
requires review, that was a way around the review. A branch a writer pushed
before the first lock would have been handed to Flux by that same run, so
the first lock deletes it. The variable keeps a compose project from naming
an environment GitHub would create and recording a deployment on every
build.

**Do not undo:** do not push the branch with the run's `GITHUB_TOKEN` or give
the job `contents: write` again: the ruleset refuses it, and it was the hole.
Do not drop the environment from the job or widen its branch policy past
`main`: the policy is what keeps the key from a workflow on another branch.
Do not move the key to a repo secret for a ruleset that could not be made,
or for any failure but the plan's refusal of the environment: a repo secret
is readable from every branch, and that would hand any writer a key to every
branch. Do not trust a host key on first use (`accept-new`, `ssh-keyscan`):
the job holds a key that can change production. Do not keep the key in both
secret stores: an environment's copy wins, so a stale repo copy would be a
second key nobody rotates. Do not skip the first-lock delete: no build can
make the branch before the key exists, so one already there is not main's.
Do not set the lock up before the cluster checks or after the push: a
refused run must change nothing at GitHub, and the push's build needs the
key and the variable to make the branch.

**Guard:** `tests/unit/deploy/deploy-branch-guard.test.ts` (against a fake
GitHub: a first setup, a branch deleted before the first ruleset, one that
comes back or a read that fails (the ruleset taken off again, by name when
the POST names no id, a rerun that deletes it first, and a rollback that
fails), a rerun that rotates and updates in place, a free private
repo keeping the key in the environment, the plan refusing the environment,
a 502 or a 500 that stops, the protected path, unreadable protection, not an
admin, the gate variable, other write keys, and the key's format read back
by `ssh-keygen`), `tests/unit/deploy/deploy-branch-writer-census.test.ts`
(every workflow job that pushes the branch uses the environment's key over
pinned ssh, nothing else reads the secret, no workflow that can reach it runs
on `pull_request_target` or `workflow_run`, which run as main for a branch
main never reviewed, or calls a reusable workflow, and bite tests),
`tests/unit/deploy/deploy-branch-workflow.test.ts` (the job's shape and its
gate, the pinned host keys against GitHub's published fingerprints, and its
script pushing through a stand-in ssh, refused or not), the lock's place in
`tests/unit/configure/cicd-operator-ip-gate.test.ts` (after the cluster
checks and the pull credential, before the handover's missing-branch
refusal), and the stale-workflow refusal in
`tests/unit/deploy/gitops-handover.test.ts`.

#### 2026-12-01: Scaleway prices come from the product catalog, and a zero price is never a price (#638)

Scaleway's server prices now come from its public product catalog
(`GET /product-catalog/v2alpha1/public-catalog/products`, Instances, per
zone, every page), joined to each type by the billing `sku` the Instance API
gives it: the hourly retail price (by the minute for GPU types) x 730
(`ScalewayProvider.productMonthlyPrice`). The Instance API still gives the
specs, arch and availability. Every catalog price parse, for every provider,
and `priceFor` itself read through `catalogPrice` (`src/lib/sizing.js`): a
missing, zero, negative or non-finite price is unknown, so it sorts after
the known ones, and a catalog with none known picks in declared order with
no monthly price, as the offline catalog does. A failed product catalog page
fails the whole fetch, as a failed Instance page does, and the fallback
catalog stands. The README's cost grid is refreshed, and its Scaleway root
and db volumes are priced as the product catalog's Volume Low Latency 5K
(€0.000129999 per GB-hour), the SKU of the SBS volume at the default 5,000
IOPS that both are. The grid used €0.000118, read from the pricing page on
2026-10-22, and no block storage product in the catalog carries that rate
today. That moves Scaleway's row from €21.84 / €58.27 / €94.71 to
€22.19 / €59.42 / €96.65.

**Why:** on 2026-12-01 the Instance API answered `monthly_price: 0` and
`hourly_price: 0` for every type, with or without a token (Scaleway's Go SDK
marks both deprecated), and the parse stored any number. Every Scaleway
type ranked as free: a new project's defaults came from a tie
(BASIC3-X2C-4G, €28.80, for compose and the master, where DEV1-M is €14.74),
and `scripts/cost-grid.js` priced Scaleway compose at €7.10, the IPv4 and
root volume alone. The product catalog's hourly prices x 730 are exactly
what the Instance API used to say (DEV1-M 14.74308 = €0.020196 x 730), and
730 is the basis of the grid's IPv4 and volume figures too. v2alpha1 is the
only version there is: the Go SDK has no other, and v1, v2 and v2beta1
answer 404.

**Do not undo:** do not read the Instance API's `monthly_price` or
`hourly_price` again, even as a fallback: they are deprecated and 0. Do not
take 0 as a price anywhere: a server the provider will not price must rank
as unknown, never as free. A declared `IPV4_MONTHLY` of 0 (DigitalOcean,
Linode and Vultr include the address in the plan) is a stated fact, not a
catalog read, and stays (since 2026-12-03 an `included` record in each
provider's DOC_PRICES). Do not join on the product name or `offer_id`: the
API docs' own example names a product "POP2-HC-2C-4G Instance", and retired
types' `offer_id` drops the dash (VC1L); the sku is the billing system's key
on both sides. Do not end the product walk on a `total_count` that is not a
positive number: fr-par-1's DEV1-M, DEV1-S and PLAY2 types are on its
second page, so a walk that stopped after a full first page beside a null
or 0 count would price BASIC3-X2C-4G alone, and every role would take it.

**Guard:** `tests/unit/providers/zero-price-census.test.ts` (each registered
provider's own parse fed a type priced 0, negative and missing beside a
priced one, a registry check so a new provider needs a row, the Hetzner
pricing, cost-grid and e2e cost snapshot parses, and every provider's
seeded catalog with every price 0 picking in declared order with no
monthly; mutation-checked against DigitalOcean's old parse and the old
`priceFor`), the Scaleway fetch tests in
`tests/unit/providers/price-for.test.ts` (against
`tests/unit/fixtures/catalogs/scaleway-product-catalog.json`, hand-written
from the 2026-12-01 answers: two zones, a second page, a GPU type priced by
the minute, the fr-par-1 defaults DEV1-M and DEV1-S, a catalog that prices
nothing, a failed first or later page, a `total_count` that is null, 0 or
missing beside a full page, the 20-page bound, and pages that run out short
of the count), the `catalogPrice` row in
`tests/unit/lib/shared-helper-consumers.test.ts`, and in
`tests/unit/scripts/cost-grid.test.ts` a check that no Scaleway root volume
and no StorageClass parameter asks for an IOPS class, so a move to 15K
has to move the grid's volume price with it.

#### 2026-12-01: An add-on's k8s workloads pass a project's security test only through the add-on's own declaration (#639)

A project's security test (`carbon/tests/structural/security-invariants.test.ts`)
allowed an exact list of k8s workloads, the stack's six, so a project that
took an add-on with k8s manifests failed it. Each such add-on now declares
its workloads in `services/<add-on>/k8s/addon-workloads.json`, which `add`
copies to `k8s/base/<add-on>/`, and the test allows the stack's own plus
exactly what each add-on `.vibecarbon.json` records as installed declares.
The list counts every kind that runs pods (bare Pods, Jobs, CronJobs and
ReplicaSets too), so the stack's own is eight: the six, the HA registry
relay Pod and the backup CronJob.
A declared workload must sit in its add-on's directory and have no way in
from outside the cluster (a Traefik route, straight or through a
TraefikService, or an Ingress to a Service that selects its pods, a
LoadBalancer or NodePort Service, a Service's externalIPs, a host port or
the node's network) unless the add-on declares it public and says why, and
then every way in carries `admin-auth`. A HelmRelease, whose pods the
manifests do not show, is declared public or not at all. Every `admin-auth`
asks the app's own super_admin check, at that one address. The stack's own
workloads keep exactly the ways in they are built with (the edge's host
ports, the relays' and the autoscaler's node network, the registry's port
on the master's private IP), so an add-on's route to the db fails too.
Grafana, Metabase and n8n are declared public behind `admin-auth`;
Prometheus, Loki and Redis are not public. Each declaration names the same
workloads as its manifest's `standby.k8s`. The test now parses the
manifests with the `yaml` package, placeholders read as plain words,
instead of matching lines. The Template Tests job runs the
project's pre-push hook with each add-on `add` offers that ships k8s files
installed, then removes it.

**Why:** a project with the observability add-on failed its own test
(`grafana`, `loki` and `prometheus` beside the six; seen at v0.54.1), which
refused its pre-push hook and the build workflow's `npm run test:security`,
so its CI/CD built no image. The Template Tests job (#632) never installed
an add-on, so nothing here was red.

`vibecarbon upgrade` brings an existing project all three. The test and
`tests/_helpers/k8s-workloads.ts` are the only template tests upgrade
ships (SAFE_PATTERNS, `src/lib/upgrade-policy.js`), since they move in
lockstep with the declaration it ships as the add-on's file: an old test
beside a new declaration, or the reverse, fails the hook and the build.
`create` recorded no checksum for the test before, so a copy from then is
known by its bytes (`SHIPPED_UNRECORDED_TESTS`,
`src/lib/shipped-workflows.js`, closed at 37bce2b8): an untouched one is
replaced, and one the user changed keeps their edit with the new version
beside it as `.upgrade-new`.

**Do not undo:** do not add an add-on's workloads to the stack's list, or
allow whatever sits under `k8s/base/<add-on>/`: a declaration counts only
while `.vibecarbon.json` records its add-on, and the routing check is what
keeps an admin console like Grafana behind `admin-auth`. Keep the
declaration inside the add-on's `k8s/` directory: `add` and `upgrade` copy
that directory from the manifest's files map, and `remove` deletes it with
the add-on.
Do not widen the safe patterns to `tests/structural/**` or `tests/**`: the
other structural tests check the project's own code (db access, i18n
parity, route indexing), and upgrade adds a missing safe file back without
a prompt, which would undo a test the user deleted on purpose.

**Guard:** the test itself, with `tests/unit/template/addon-workloads.test.ts`
(each add-on's declaration against its manifests and its `standby.k8s`,
parked add-ons included, through the same helper and parser),
`tests/unit/template/k8s-workloads-helper.test.ts` (one synthetic failing
case for each way in, each kind and each rule of the helper) and the add-on
step in
`tests/unit/lib/template-ci-job.test.ts` (the job's list against every
offered add-on that ships k8s files). For upgrade:
`tests/unit/lib/upgrade-test-lockstep-census.test.ts` (a template test
that reads `addon-workloads.json` ships, and so does every file a shipped
test imports), `tests/unit/lib/shipped-workflows.test.ts` (the listed
versions are exactly those git history holds up to 37bce2b8), and the
upgrade suite's two runs of a project from before this
(`tests/integration/cli/upgrade/upgrade.test.ts`), untouched and edited.

Removed on 2026-12-02 (#677): `SHIPPED_UNRECORDED_TESTS`. `create` records
the test's checksum, so a copy with no record is the user's and keeps its
place with the new version beside it as `.upgrade-new`.
`shipped-workflows.test.ts` holds the 37bce2b8 copy to not listed, and the
upgrade suite keeps the edited run.

#### 2026-12-01: Configure cicd hands over a real k8s-ha pair, checks before it writes, and clears the old push model's copies (#640)

Four fixes from the second real-infrastructure proof of the GitOps mode,
then a round of fixes from three reviews of them.

`configure cicd` reads an environment's mode through the tier registry
(`resolveTier`, `tierOrNull` and `RECORDED_DEPLOY_MODES` in
`src/lib/deploy/tier-registry.js`), so a k8s-ha pair, recorded as
`deployMode: 'kubernetes'` plus `ha.enabled`, is handed over as two
clusters. So does every other place in `src/` that compared a deployMode
with a string, `status` among them. The same family: `destroy`'s identity
keeps the HA bit, so a destroyed k8s-ha environment comes back as a pair
(`src/lib/env-identity.js`); `-mode` naming another tier than a live
environment's record is refused with the rebuild commands, and on a
destroyed record it wins (`resolveDeployMode` in
`src/lib/deploy/prompts.js`); `diagnose`, `shell` and the deploy's checks
find a k8s-ha kubeconfig through `resolveKubeconfigPath`
(`src/lib/kubeconfig.js`); telemetry, `scale` and `next` show the tier.

`deployK8sGitOps` (`src/lib/deploy/k8s/gitops-deploy.js`) takes every side
of the environment, the primary first, and runs every check that can
refuse the run before its first write, at GitHub or on a cluster: each
cluster ready for Flux and the branch its Flux follows, the local commit,
origin's main (a checkout behind or diverged is refused), whether the
build already has its key (`readDeployBranchGuard`, which reads a plan
without environments as such and refuses an answer it cannot read), and
the branch and the image it pins. Then come the writes: the lock, the
push, and each cluster's handover, which now only writes. With the guard
in place the lock keeps the build's write key when exactly one read-write
key has its title, so it never revokes the key a running build holds. The
branch and image are checked once more after the push, because the push's
build is what makes the branch; on a run that pushes, the pull credential
is asked for after that read, once. A refusal or a stop says what each
cluster holds, prints, and exits 1 with no crash report.

`configure cicd` removes what the old push model (v0.54.1 and earlier)
seeded into each cluster's GitHub Environment
(`src/lib/deploy/k8s/retired-gitops-copies.js`), after the lock and before
the push: the secrets and variables, `KUBECONFIG_B64` last and only once
every other copy in that Environment is gone, then the Environment once it
is empty with no protection rule and no branch policy. It touches only an
Environment named for one of the environment's clusters that holds
`KUBECONFIG_B64`, only the frozen list of names the old seeding wrote,
never a name a workflow still reads in any case, nothing while a workflow
reads every name at once (`toJSON(secrets)`, a lookup by expression,
`secrets: inherit`, a reusable workflow from another repo), and never
`vibecarbon-deploy`. A 404 is a copy already gone; what stays is named,
each with its `gh` command, and a rerun finishes the job. The repo-level
secrets v0.39.15 to v0.50.1 wrote are named, never deleted.
`vibecarbon upgrade` removes `.github/workflows/deploy.yml` when it is
byte for byte one a release shipped, CRLF line endings too
(`RETIRED_WORKFLOWS` in `src/lib/shipped-workflows.js`), and warns about
a changed one only while it still reads `KUBECONFIG_B64`.

`vibecarbon deploy` asks a cluster on record whether Flux runs it before
the early docker build would start, alongside provisioning
(`fluxRunsBeforeBuild` and `earlyBuildAfterFluxProbe` in
`src/lib/deploy/k8s/k3s.js`), and on a cluster Flux runs records no
`deployedCommit` but `cicd: true`, which `configure cicd` also writes once
Flux has the primary (`fluxShipsCode` and `recordShippedCode` in
`src/lib/deploy/flux-ships-code.js`): `status` and the deploy summary say
ci/cd ships the code. A build the deploy stopped is timed `(stopped)`.

**Why:** the proof found `configure cicd` taking a real k8s-ha pair for one
cluster and looping on its own advice; a refused k8s-ha run that had
already rotated the deploy branch's write key and re-keyed the primary's
Flux Secret, then said the primary was not handed over while Flux ran
there; a v0.54.1 `KUBECONFIG_B64`, a cluster-admin credential nothing uses
now, named and left at GitHub; and a GitOps deploy that started a docker
build, stopped it 7 s later as `image.localBuild ... (failed)`, and
recorded a commit it never shipped. The tests had built the same
unwritable `k8s-ha` record the code compared with, so they agreed with the
bug. The reviews then found `status` telling a GitOps environment to
redeploy, which records nothing there; a plan without environments read
as "no guard", and every guarded run minting a new key; the pull token
asked twice; a workflow reading `toJSON(secrets)` or `secrets.db_password`
counted as reading nothing, and `KUBECONFIG_B64` deleted while the copies
beside it failed; and a destroyed k8s-ha environment coming back as one
cluster, which `-mode k8s-ha` could not override.

**Do not undo:** do not compare a deployMode with anything but
`undefined` or `null` outside the tier registry, or key a lookup by it:
the writer records `kubernetes` plus `ha.enabled`, never `k8s-ha`. Do not
drop `ha.enabled` from the identity a destroy keeps. Do not put a write
before a check that can refuse the run, on any side: a refused run must
change nothing. Do not mint a new write key while the one titled key is
in place. Do not remove copies from an Environment without
`KUBECONFIG_B64`, or while a workflow reads every name at once: a `prod`
Environment of the operator's own may hold a `DB_PASSWORD` of its own.
Do not delete `KUBECONFIG_B64` while another copy stays: it is the sign
the next run looks for. Do not delete an Environment that still holds
anything or has rules, or a repo-level secret that may be the
operator's. Do not let upgrade remove a `deploy.yml` that is not byte for
byte one a release shipped. Do not record a commit on a deploy that
shipped no code. Removing the copy does not revoke the credential on the
cluster, and the CLI has no command that does: the `configure cicd` docs
say to back up and rebuild (`backup`, `destroy`, `deploy -restore
latest`, `configure cicd`) for anyone worried.

**Guard:** `tests/unit/lib/deploy-mode-literal-census.test.ts` (no
deployMode compared with anything but nothing or keying a lookup outside
the registry, aliases to a fixed point; no test writing a mode or a
record shape the CLI never writes), `tests/unit/lib/recorded-env.test.ts`
(held to `resolveDeployMode`, the k8s-ha shape held to the real save in
`tests/unit/deploy/skeleton-env-persists-types.test.ts`),
`tests/unit/deploy/resolve-deploy-mode.test.ts` (the `-mode` rule and the
destroy, seed, deploy round trip), `tests/unit/lib/mode-display-census.test.ts`
and `tests/unit/deploy/kubeconfig-role-resolution.test.ts` (the
kubeconfig path census);
`tests/unit/deploy/gitops-refusal-writes-nothing.test.ts` (the real
`deployK8sGitOps` and `handOverCluster` against two fake clusters and a
fake GitHub: a refused k8s-ha run makes no key, Secret, Flux or count
write, and leaves the working tree as it was; bite-checked by moving the
lock before the branch check), `tests/unit/deploy/deploy-branch-guard.test.ts`
(every answer of the guard read, the one-key keep);
`tests/unit/deploy/gitops-retired-copies.test.ts` (a fake `gh`: present,
k8s-ha with the lock's Environment, absent, unsigned, an operator's own
names and rules, a 404 race, a failure then the rerun that finishes,
every whole-context reader, any case, and the frozen list against
v0.54.1's own seeding and registry in git),
`tests/unit/deploy/gitops-provider-token.test.ts` (the repo-level names);
`tests/unit/lib/retired-workflows.test.ts` (`RETIRED_WORKFLOWS` against
git history) and `tests/integration/cli/upgrade/retired-deploy-workflow.test.ts`;
and `tests/unit/deploy/flux-ships-code.test.ts`, the status and delta
render tests, and the Flux probe in
`tests/unit/deploy/gitops-deploy-guard.test.ts`.

Removed on 2026-12-02 (#677): `configure cicd` no longer looks for or
removes the old push model's copies at GitHub, and `upgrade` no longer
removes a `deploy.yml`, so the rules above about those removals bind nothing.
Gone with them: `gitops-provider-token.test.ts`, `retired-workflows.test.ts`,
`retired-deploy-workflow.test.ts` and the removal cases of
`gitops-retired-copies.test.ts`, whose live cases are
`tests/unit/deploy/gitops-pull-only.test.ts`.

#### 2026-12-01: An old GitHub copy stays only where a job naming its Environment can read it, and #640's review notes close (#641)

The non-blocking notes from #640's three re-reviews, in one follow-up.

`configure cicd` keeps a copy the old push model left in a GitHub
Environment only where something can read it
(`src/lib/deploy/k8s/retired-gitops-copies.js`). GitHub hands a job an
Environment's secrets and variables only when the job names that
Environment, so a read by name, `toJSON(secrets)`, a lookup by
expression or the `secrets.*` filter counts only in a job whose
`environment:` names it (an expression the run can't resolve counts as
naming it), in a reusable workflow in this repo that such a job calls,
or in one that names it itself. `secrets: inherit` alone keeps nothing.
A reusable workflow from another repo still keeps every copy wherever a
workflow names one (`org/repo/.github/workflows/x.yml@v1` anywhere in its
text: a flow mapping, a quoted key, a folded scalar or an alias calls it
too), and the warning says that is why. A workflow whose jobs can't be
read apart by indentation counts as a whole, a double-quoted Environment
name with an escape may name any, and a local callee missing from the
project keeps every copy. The `KUBECONFIG_B64` lines and the rerun are
said once, the look command lists variables too, and the repo-level
token note skips a retired `deploy.yml` exactly as shipped.

Before any write, `configure cicd` now refuses a user without admin
rights on the repo with the admin message (`readDeployBranchGuard`
reads `permissions.admin` first). A look at origin's main that fails
(null: git would have had to ask for a login, or it took over 20 s) is
still no refusal: the push asks, as it always did. A handover failure
that is a bug reaches the crash report as its innermost bug error
(`gitopsBug`), never as a message carrying the stack name, domain or
`SITE_URL`; the stop's own words, which say which side Flux has, are
printed on the terminal first, and what it handed over is recorded. An
answer from kubectl that is not JSON is a stop again, not a bug. A
finished handover whose record can't be written warns and exits 0. A pull token ghcr turns down
says whether a rerun checks the stored one again or asks for it.

`-mode` naming another tier than a first deploy that never finished
says to destroy and deploy, since there is no database to back up; the
backup line is `backup <env> -action create`, and on compose the advice
says restore will ask which lineage. The census
(`tests/unit/lib/deploy-mode-literal-census.test.ts`) adds rule 5, no
comparison with `kubernetes` or `kubernetes-ha` anywhere in `src/` or
`scripts/` outside the registry; rule 1 follows a deployMode into the
parameter of a helper the file names; and rule 4 refuses a k8s-ha
fixture with no `secondaryRegion`, or one unlike `ha.standby`'s region,
and a record with a boolean `ha`.

GitOps environments an earlier version handed over carry no `cicd`
mark, so `status` shows their recorded `deployedCommit` as deployed,
commits ahead, until the next deploy reads Flux on the cluster and
writes the mark. One deploy fixes it, so nothing migrates it.

**Why:** a repo-level read of a same-named secret, or a bare
`secrets: inherit`, kept a cluster-admin `KUBECONFIG_B64` at GitHub that
no job could read; a non-admin was told to try again; a wrapped error
could carry the project's names into a crash report; and a helper taking
the mode could compare it past the census. A refusal of a failed origin
look, tried in review, would have stopped for good every builder whose
git reaches origin only by asking for a login, since the look never
asks.

**Do not undo:** do not count a read outside a job naming the
Environment (or a local workflow such a job calls) as keeping a copy,
and do not count `secrets: inherit` alone: it passes only repo and
organization secrets. Do not stop counting a reusable workflow from
another repo as reading every name, or look for one only after a `uses:`
at the start of a line. Do not write before the admin read. Do not
refuse a null origin relation: the look never asks, so a remote that
needs a login would be refused on every run
(`tests/unit/deploy/gitops-refusal-writes-nothing.test.ts`, "git can
reach origin only by asking for a login"). Do not report a handover
failure by its wrapper, or keep its words off the terminal.

**Guard:** `tests/unit/deploy/gitops-retired-copies.test.ts` (each
read form under and outside a naming job, inherit alone, a local callee
that names it or is called by a naming job, a missing callee, a remote
caller, anchors, the stock project, the signature once, the variable
look command, a remote reference in each form, a block or flow form
naming another Environment, an escaped name, the docs),
`tests/unit/deploy/gitops-provider-token.test.ts`,
`tests/unit/deploy/deploy-branch-guard.test.ts`,
`tests/unit/deploy/gitops-refusal-writes-nothing.test.ts` (non-admin,
a null relation that pushes, the lock stop's clusters line),
`tests/unit/configure/cicd-operator-ip-gate.test.ts` (innermost bug, the
stop's words printed, what it handed recorded, record failure),
`tests/unit/deploy/gitops-cluster.test.ts` (a non-JSON answer is a
stop), `tests/unit/deploy/ghcr-pull-secret.test.ts`,
`tests/unit/deploy/resolve-deploy-mode.test.ts` and the census's
self-tests (a helper's parameter a call hands a deployMode to, a k8s-ha
record's regions matching its sides).

Removed on 2026-12-02 (#677): the cleanup of old GitHub copies, with
`gitops-provider-token.test.ts` and the reader cases of
`gitops-retired-copies.test.ts` (its live cases are
`tests/unit/deploy/gitops-pull-only.test.ts`).

#### 2026-12-01: What CI/CD proof run 3 found: true previews, quiet kubectl, both clusters of a pair, and commit lines that name what is left (#642)

The third real proof of the GitOps mode (the published v0.55.1 on a
Hetzner k8s-ha pair) passed its claims and listed eleven concerns. Ten
are fixed here; one, below, needed no change.

`status` takes the environment as a positional, like every other command
that takes one, and keeps `-env`; a census over the command registry holds
every env command to it (`tests/unit/cli/env-positional-census.test.ts`).
The destroy preview lists only what destroy deletes, and everything it
deletes: its GitHub section is one line saying destroy leaves the repo,
its Environments, secrets and deploy keys alone, and a cluster's volumes,
private network, floating or reserved IP, load balancers, autoscaler
workers and a pair's shared `-ha-key` each get a red line, grouped where
the preview cannot count them (`src/lib/destroy/preview.js`). The "Environment: <env>"
line it printed in red was a leftover of `deleteGitHubEnvironment`, which
destroy ran from the first public release (32afb12d) until #591 removed the
step but not the preview line. A pasted storage key, which destroy keeps,
is now yellow. A deploy of an environment Flux ships the code of pulls no
runtime base (`runtimeBaseToPull` in `src/lib/deploy/k8s/image-delivery.js`):
nothing on such a cluster runs it. kubectl's own lines (`configured`,
`patched (no change)`, the rollout's progress) go to the deploy log, never
the terminal (`src/lib/deploy/k8s/k3s.js`); a Traefik rollout that times
out writes kubectl's stderr there too, and its warning ends with the last
line (`waitForTraefikRollout`).

`configure cicd` says how many keys titled "vibecarbon deploy branch" a
rotation found and removed, and why it keeps exactly one
(`rotatedKeysLine` in `src/lib/deploy/k8s/deploy-branch-guard.js`); while a
build of main is queued or running it names the run and its URL instead
of saying to start one (`readRunningBuild` in
`src/lib/deploy/k8s/ghcr-pull-secret.js`, one read-only `gh api` call). Every
end after Stage 1 (an outro, a refusal, the firewall gate, a cancelled
prompt) names, once, exactly the files this run changed that are still
uncommitted, `.vibecarbon.json` among them, with the command that commits
and pushes those, last on its own line, and says nothing about committing
when there are none (`src/lib/uncommitted-changes.js`; an exit says it from
the process's `exit` event). A missing build workflow is refused naming
`configure cicd`, which installs it. The old "Next:"
line came in Stage 1 of every run and named two files.

`upgrade` adds only a file `create` puts in a new project, and every file
it puts there: `cloud-init/` is no longer the project's (the CLI boots
servers from its own copy), and the build workflow `configure cicd`
installs is updated where it is, added back only where the manifest says
CI/CD is on (`upgradeAddsWhenMissing` in `src/lib/upgrade-policy.js`).
Other template workflows are added like any file. Copies an earlier
upgrade left stay.

On a k8s-ha pair, `diagnose` reads both clusters, the same kubectl sections
on each through its own kubeconfig and master, every section labelled
`<stack>: <side> side, role <role>`. A cluster no request reaches (a
connection error, or no answer to a 15 s probe) is said once, labelled,
in kubectl's words with the command that reads it by hand, and its
kubectl sections skipped; one that answers, even "not ready", is read.
The report is written as it is collected, and a Ctrl-C ends the run with
130 and keeps it, deleting the egress section's pod first (or saying the
command that does). `shell` keeps the role primary's
KUBECONFIG and names the standby's kubeconfig with
`export KUBECONFIG="$VC_STANDBY_KUBECONFIG"` and the command back
(`clusterKubeconfigs` in `src/lib/kubeconfig.js`).

**No change, with evidence:** `spec.replicas` on the app Deployment owned
by `flux-client-side-apply` is the CLI's own write (`replicasPatchArgv` in
`src/lib/deploy/k8s/replicas.js`), under the one manager Flux leaves alone
when its manifests leave the field out. No Deployment Flux applies
declares `replicas:` (the app's leaves it out on purpose, and the cluster
file strips Traefik's and the registry's), so a reconcile cannot reset an
HPA scale-up. Run against a real kube-apiserver and HPA controller (k3s
v1.37.2 in a local container): the HPA scaled the app from 2 to 4 under
manager `k3s` (scale subresource), two forced applies as
`kustomize-controller` left it at 4, a standby at 0 stayed at 0 with the
HPA's scaling disabled, and only a manifest declaring `replicas: 2` reset
it, which `configure cicd` refuses (`refuseFluxDeclaredReplicas`).

**Why:** the preview promised a deletion destroy never makes, and left out
volumes and a key it does make; a GitOps
deploy pulled an image nothing used; `status e4` was refused; kubectl's
lines broke the CLI's own output; the commit line was wrong on every run
and left `.vibecarbon.json` uncommitted; upgrade added 21 files `create`
never copies, and the build workflow where CI/CD was never set up; and
half of a k8s-ha pair was out of sight of `diagnose` and `shell`.

**Do not undo:** do not print a destroy preview line in red that no step
of that tier's plan deletes, nor delete anything without one. Do not let
`upgrade` add a path a fresh project does not hold, nor keep out one it
does. Do not write kubectl's stdout to the terminal
during a deploy. Do not write an app tier count under a manager whose
name starts with `kubectl`, or declare `replicas:` on a Deployment Flux
applies.

**Guard:** `tests/unit/destroy/destroy-preview-deletions.test.ts`,
`tests/unit/cli/env-positional-census.test.ts`,
`tests/unit/deploy/kubectl-terminal-output-census.test.ts`,
`tests/unit/deploy/k8s-image-delivery.test.ts`,
`tests/integration/cli/upgrade/upgrade-adds-census.test.ts`,
`tests/integration/cli/configure/cicd-uncommitted.test.ts`,
`tests/unit/lib/uncommitted-changes.test.ts`,
`tests/integration/cli/diagnose/diagnose-k8s-ha.test.ts`,
`tests/unit/lib/shell-pair-banner.test.ts`,
`tests/unit/deploy/traefik-rollout-wait.test.ts`,
`tests/unit/deploy/gitops-handover.test.ts`,
`tests/unit/deploy/deploy-branch-guard.test.ts` and
`tests/unit/deploy/ghcr-pull-secret.test.ts`.

#### 2026-12-01: Failover never resizes a server, and prints the scale line that sizes the promoted side (#643)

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

#### 2026-12-01: The template lifts every esbuild below 0.25.0 (#644)

The template's `overrides` and `pnpm.overrides` both carry `"esbuild@<0.25.0": ">=0.25.0"`, and `carbon/package-lock.json` no longer holds esbuild 0.18.20. That copy sat under `@esbuild-kit/core-utils`, which `drizzle-kit` 0.31.x still depends on.

**Why:** Dependabot alert #1 flagged esbuild 0.24.2 and older (any website can send requests to esbuild's dev server). The `serve` API is never called there, so the exposure was close to nil, but every new project copies this lockfile, so it shipped a flagged version. `drizzle-kit generate`, `check`, `migrate` and `pull` still work on esbuild 0.28.2.

**Do not undo:** do not pin an exact version. The range lets security fixes arrive without a CLI release. Do not drop the pnpm copy, since the two blocks must agree.

**Guard:** `tests/unit/template/package-overrides-parity.test.ts` and `tests/unit/template/shipped-lockfile.test.ts`.

#### 2026-12-01: CodeQL's open alerts are fixed in the code, and none is dismissed (#645)

The generated project's `docker:up`, `docker:down` and `docker:logs` scripts (`carbon/scripts/`) run docker with one argument per compose file, service and init script, never through a shell, and print a quoted command for `--dry-run` and `-v`. A db init script reaches the container's bash on stdin. `vibecarbon console` no longer runs `hcloud server request-console`: it prints the Cloud Console link and names that command for the operator to run, so the console password never reaches its output. The autoscaler draws its server name suffixes with `crypto.randomInt`. The k8s Secret helpers in `src/lib/deploy/k8s/k3s.js` take the kubeconfig path, not a copy of the whole environment, and build every by-hand line from that path alone. In the e2e harness, `runCreate` prints the admin password as `<hidden>`, the e2e env messages name a variable and never its value, and the failure bundle's ssh capture runs on an ssh-only runner. That closes 18 of the 20 open alerts. The two in `tests/e2e/checks/health.ts` (#106, #107) stay open, not dismissed: the app checks there run while Traefik may still serve its self-signed certificate, before Let's Encrypt has issued the real one, so verifying it there needs a run on real servers to time against issuance. The strict `ssl_valid` check is unchanged.

**Why:** a compose file name is whatever sits in the project directory, and the scripts joined the names into one shell string, so a file named `docker-compose.x$(touch y).yml` ran `touch`. The console password opens the server's console, and it landed in the terminal and in any log that captured it. A random byte modulo 36 gave '0' to '3' 8 chances in 256 and every other character 7.

**Do not undo:** do not join compose arguments into a string for `execSync`, or pass `shell: true`. Do not fetch the console password into the CLI's output. Do not dismiss a CodeQL alert or add a suppression comment: fix the code, or leave the alert open and say why in the pull request.

**Guard:** `tests/integration/template/compose-scripts-argv.test.ts`, `tests/integration/cli/console/console.test.ts`, `tests/unit/autoscaler/name-suffix-unbiased.test.ts`, `tests/unit/deploy/k8s-cloud-secrets.test.ts`, `tests/unit/e2e/cli-runner-hidden-password.test.ts` and `tests/unit/e2e/staging-ca-trust.test.ts`.

Replaced for #106 and #107 on 2026-12-01 (#651): both transports verify the certificate, and the checks that ride them wait for `ssl_valid` as the TLS gate.

#### 2026-12-01: No workflow pipes a downloaded script into a shell (#646)

The two Pulumi installs in `test.yml` use `pulumi/actions` in install-only mode, pinned by commit SHA, with the version read from the installed `@pulumi/pulumi` package by a step before it, so the CLI and the SDK still move together. `e2e-us-perf.yml` installs the latest Pulumi the same way, the latest stable kubectl with `azure/setup-kubectl`, and the latest Helm 3 by resolving the newest stable v3 release and checking the archive against the `.sha256sum` that release publishes. That closes Scorecard alerts #151, #204, #67 and #173.

**Why:** `curl | sh` runs whatever the server returns that second, and Scorecard cannot pin it. Helm is not an action because `azure/setup-helm`'s `latest` is Helm 4 and the action cannot pick a major.

**Do not undo:** do not pin a tool version to satisfy a scanner; the setup actions take `latest`. Do not pipe a download into a shell.

**Guard:** `tests/unit/meta/workflows-no-pipe-to-shell.test.ts`.

#### 2026-12-01: Small leftovers from the reviews and proof runs close: what upgrade, destroy and the lock stop say, and what the censuses reach (#647)

Ten items the reviews of #635 to #642 and proof runs 2 and 3 left behind. The
stop after a repo's first run on a new lock now says that the run deleted the
branch Flux follows, and that Flux keeps what it has until a build makes it
again. `destroy`'s help names the write side it leaves at GitHub next to the
read-only Flux keys. `upgrade` says to look at the diff, commit and push, names
each file it parked as `.upgrade-new`, and no longer prints a template line
that points at itself. A stalled failover's stand-down lines warn that any
deploy before the provider settles asks for the same resize again, and the
worker count it reports includes the old half of a replace, which still bills.

**Why:** proof run 2 read the public flip as a first-run message, and a
`-y` upgrade left 3 files as `.upgrade-new` with no next step and printed
"0.41.0 to 0.41.0" over 63 updated files. #635's reviewer found that the count
skipped a replace's old half, so a standby could read as holding nothing while
a server still billed.

**Do not undo:** counting the old half in `serversInState`. It is a count of
what exists and bills, not of what the program wants.

**Guard:** `tests/unit/upgrade/outro.test.ts`, the destroy help test in
`provider-neutral-strings.test.ts`, the stand-down lines in `pilot-flow.test.ts`,
the census follow-through in `deploy-branch-writer-census.test.ts` (a reusable
workflow takes its callers' triggers, however many calls deep), rule 4's
`status: 'deploying'` exception in `deploy-mode-literal-census.test.ts`, and
`tests/unit/diagnose/api-probe.test.ts` (the 15 s no-answer path, with a fake
child that is stopped at the bound it was given).
#### 2026-12-02: Status names the platform pods that are not healthy, and the e2e failure dump covers them (#648)

`vibecarbon status` rolls each platform namespace up as `healthy` and `total` and now also lists the pods that are not healthy, in the JSON as `unhealthy: [{name, reason, detail, health}]` and in the Servers block as one `namespace/workload` row per pod with the reason `classifyPod` gives (pending, CrashLoopBackOff, starting). A pod is named by its workload, as the app rows are. The e2e `status-health` failure line carries the same names (`standby: kube-system 6/7 (csi-vultr-controller-1 pending 0/2 nodes are available ...)`). The failure dump for `verify-status` now takes the cluster-wide bundle, and that bundle describes and logs (current and `--previous`) every not-Ready pod in the namespaces outside `kube-system` and `vibecarbon` too, with the same caps.

**Why:** Vultr k8s-ha run 46783862586 failed `verify-status` on "standby: kube-system 6/7" and neither the status output nor the dump could say which pod. The dump was cluster-wide only for deploy, scale, restore and failover steps, and in the other steps it listed the `vibecarbon` namespace alone.

**Do not undo:** do not turn the pod list back into a count. A rollup that cannot name its shortfall costs a rerun to diagnose.

**Guard:** `tests/unit/status/remote-containers.test.ts`, `tests/unit/status/render-environment.test.ts`, `tests/unit/e2e/status-health-check.test.ts`, `tests/unit/e2e/cluster-scoped-diagnostics.test.ts`.

#### 2026-12-01: Four security cleanups: the magic-link cleanup lock, verified e2e HTTPS behind ssl_valid, Secrets with no plain-text copy, and a pre-commit check for e2e credentials (#651)

The template's magic-link sign-in clears an expired cleanup lock before the cleanup that removes a password and second factor nobody proved, and a magic-link session on an address that is still unverified (a live lock held the cleanup off) is deleted and refused with "request a new sign-in link". The e2e harness's HTTPS transports, `dnsSafeFetch` and `waitForHealthy`, verify the certificate against the trust store `ssl_valid` uses, and `ssl_valid` runs first in the verify step as the TLS gate: until it passes, each check that needs a trusted certificate is reported as a skip blocked by `ssl_valid`, and the checks over SSH, a provider's API or DNS still run. Every Secret the CLI renders is written by a server-side apply under `vibecarbon-cli` or replaced whole, and each deploy removes kubectl's last-applied annotation from Secrets an earlier version applied client-side, so the first deploy after the upgrade rolls the app pods once. The pre-commit hook stops a commit when a file git tracks or is about to commit holds a credential from `tests/.env.e2e`: a value of 12 characters or more under a key naming a token, secret, key, password, passphrase, private key, credential, auth or PAT. It reads the main checkout's copy as well as the current checkout's, so a commit from a linked worktree is checked too, and it names the key and the file, never the value.

**Why:** a lock left by an interrupted sign-in, or one held during a second, signed the user in without the cleanup, so a password an attacker set on the address before its owner proved it survived the owner's first magic link (Better Auth review F3). CodeQL #106 and #107: the two transports accepted any certificate, so an app check could pass against the wrong server. A client-side `kubectl apply` keeps every value it applied in plain text in the Secret's `kubectl.kubernetes.io/last-applied-configuration` annotation, which also keeps the old values after a rotation. A value copied out of `tests/.env.e2e` into a fixture or a note is a credential in a public repository. The same file holds public names (the Docker Hub org, a bucket) that tracked files hold on purpose, so only credential-named keys count, and agents commit from worktrees, where the file is absent.

**Do not undo:** do not let a magic-link session stand on an unverified address. Do not turn certificate verification off in an e2e transport to get past a certificate that is still being issued: that is `ssl_valid` failing, and the gate reports it that way. Do not write a Secret with a client-side `kubectl apply` or `--save-config`. Do not make the leak check read only the current checkout's env file: it would be silent in every worktree.

**Guard:** `carbon/tests/db/auth-mfa.test.ts`, `carbon/tests/db/auth-account-linking.test.ts`, `tests/unit/e2e/tls-gate.test.ts`, `tests/unit/deploy/secret-writer-census.test.ts`, `tests/integration/docker/k8s-secret-last-applied.test.ts`, `tests/unit/security/env-e2e-leak.test.ts` and `tests/integration/hooks/env-e2e-leak.test.ts`.

Removed on 2026-12-02 (#677): a deploy no longer removes the last-applied annotation from a Secret an earlier version applied client-side. The rule against client-side applies stands, and the two guards still hold it.

#### 2026-12-02: Every kube-system workload fits a cluster with one schedulable node (#651)

Vultr's CSI controller ships 2 replicas with required hostname anti-affinity, so on a pilot-light standby (the master plus a db node tainted `dedicated=db:NoSchedule`, no workers) the second replica waited Pending for good and `verify-status` read "standby: kube-system 6/7" (run 46783862586). The Vultr master now patches that term from required to preferred, same selector and topology key, right after the install. Two replicas still spread across nodes when there is room. The pod count held: a standby runs coredns, metrics-server, local-path-provisioner, 2 CSI controllers and 2 CSI nodes (7), and a primary adds the worker's CSI node and the cluster autoscaler (9). Vultr has no CCM. Every other provider's workloads were read at the release its master installs and already fit: one replica each, on the master, with node plugins tolerating the db taint.

The same change moves the images those installs pull from Docker Hub onto our ghcr mirrors, as the sidecars already were: the driver container of all five providers (vultr/vultr-csi, hcloud-csi-driver, do-csi-plugin, linode-blockstorage-csi-driver, scaleway-csi) and the cloud controller managers of Hetzner and DigitalOcean. A fresh server inherits an address that has often spent Docker Hub's anonymous pull quota. Linode, Vultr and Scaleway install no CCM manifest. The three single-manifest images (DigitalOcean's two and Linode's) have no upstream index, so the mirror job reads their digest from the tag.

**Why:** a StatefulSet pod on a dead node is not replaced until the node is gone, so one replica is not an option; the second replica on another node keeps attach and detach working when a worker dies. A toleration for the db taint would put the controller on the db node, where it has no business.

**Compatibility note:** a cluster built before this keeps its cloud-init install. An existing Vultr cluster with no second schedulable node can run the same `kubectl patch statefulset csi-vultr-controller` once (the line is in `carbon/cloud-init/k3s/vultr-master-init.sh`). The deploy's `kubectl set image` moves an existing cluster's driver and CCM images onto the mirrors on its next deploy. The new ghcr packages must be flipped public after the first publish run.

**Do not undo:** do not drop the controller to 1 replica or tolerate the db taint to make a standby read green. A new workload with 2 or more replicas and required hostname anti-affinity must be relaxed by its master.

**Guard:** `tests/unit/deploy/kube-system-placement-census.test.ts` (the upstream releases are kept in `tests/fixtures/kube-system-manifests/`), `tests/unit/providers/vultr-k8s-user-data.test.ts` and `tests/integration/docker/kube-system-placement.test.ts`, which asks a real k3s scheduler.

Replaced on 2026-12-04 (#728): the patch after the install did not fix it, and the same patch run once on an existing cluster does not either. The rule is now built into the manifest before its one apply; see "A master builds its pod template changes into the manifest it applies".
#### 2026-12-02: A project sweep never waits on a silent API, and one provider's failure does not stop the rest (#651)

Every network call the e2e sweeps make now has a bound that fails. The REST calls go through `boundedFetch` (`tests/e2e/utils/bounded-fetch.js`, 30 s, no retry), the DigitalOcean Spaces ListBuckets client has a 10 s connect and 15 s silence bound with one try, and `fetchWithRetry` gives each attempt 60 s. `tests/e2e/sweep-project.ts` loads the network defaults, prints `<project> (<provider>): sweeping...` before each provider, carries on past a provider that throws, and exits 1 listing every provider that threw or could not read a listing.

**Why:** proof run 2's teardown ran `sweep-project.ts` for a k8s-ha project. Hetzner finished, then nothing printed for 600 s until the operator's `timeout` killed it, and Linode, Vultr and Scaleway were never swept. The DigitalOcean section built a bare `S3Client` for ListBuckets (the AWS SDK has no bound by default, so a silent endpoint holds a call about 15 minutes, and the sweep asks ten regions in turn) and made every REST call with a bare `fetch`. `tests/unit/lib/s3-client-timeouts.test.ts` kept `src/` on bounded clients but never looked at `tests/e2e`.

**Compatibility note:** one cloud API attempt that gets no answer in 60 s now fails the command at once, where it used to wait up to 5 x 300 s.

**Do not undo:** do not add a retry around a sweep call; an unreadable listing marks the sweep incomplete and says so. Do not lift the bound to the CLI's 60 s for Spaces: ten silent regions at 60 s is the 600 s hang again.

**Guard:** `tests/unit/e2e/sweep-network-bounds.test.ts` (a real silent server under the DigitalOcean sweep, and a census over every sweep file for a bare `fetch(` or an unbounded `S3Client`), `tests/unit/lib/fetch-retry-timeout.test.ts`, `tests/unit/e2e/sweep-project-cli.test.ts` (`sweepAll`, the loop under `sweep-project.ts`, with fakes: a throw, an unreadable listing, a hang that ends at its own bound).
#### 2026-12-02: Destroy, sweeps and lookups never read an error as "gone" or "not found", and never take another project's resource by name (#651)

`findFirewallByName` throws on every provider when it could not read the listing whole (an error status, a failed later page, a walk past its guard), where Hetzner, DigitalOcean, Linode and Vultr answered null. `deleteFirewallByName` reports a refused DELETE (403, 409, 500) as `apiError` on all five, where DigitalOcean, Linode, Vultr and Scaleway answered "Firewall not found". `deleteSSHKeyByName` throws on an unreadable listing and on a refused DELETE, where it answered false ("SSH key not found") on Hetzner, Linode, Vultr and Scaleway and read DigitalOcean's short walk as "no key". Destroy also reads the load balancers, the servers and the networks it acts on whole (`listLoadBalancersDetailed`, and Hetzner's new `listNetworksDetailed`), so a refused page is reported unverified instead of "No load balancers found" or "No CA-spawned workers found". A server found by name is deleted only when its labels name this project and environment, and the lookup is strict.

Names are `<project>-<env>-...`, so project `a-b` env `c` and project `a` env `b-c` both make `a-b-c-firewall`, and DigitalOcean and Vultr keep both. A firewall, VPC, SSH key or CCM load balancer sweep by a name another pair's server also makes is no longer deleted by name: the sweep reads the servers' `project` and `environment` labels (a cluster-autoscaler worker's `cluster` and `environment`) and reports the resource unverified. `cleanupAutoscalerWorkers` takes a worker only by its `cluster` and `environment` labels, and the label-less pre-Phase-4 fallback only in the one network of that name. The fallback was removed on 2026-12-02 (#701): a worker is taken by its labels alone. Resources made before this change keep their names and are still found.

**Why:** a destroy that reads an API error as "nothing there" leaves servers and firewalls billing behind a clean report, and a delete by name alone can remove another project's resource. DigitalOcean, Vultr and Linode networks, firewalls and keys carry no project or environment of their own, so the servers' labels are the only proof of ownership short of ids from state.

**Do not undo:** do not turn a failed read back into null, false or an empty list in a lookup a destroy or a push acts on. Do not delete a firewall, VPC or SSH key by name without `assertNoForeignNameClaim`.

**Guard:** `tests/unit/providers/lookup-and-delete-errors.test.ts` (per provider, with a census over every find and delete by name), `tests/unit/destroy/hyphen-name-collisions.test.ts` (the claim check, the autoscaler sweep, a source census over destroy.js).
#### 2026-12-02: Every released CLI keeps its own minor's patches after main moves a minor (#651)

The version channel publishes two lists. `channel.json` keeps the one shape v0.51.0 to v0.55.2 read and stays on the lines v0.55.2 bundles, so only patches move in it. `lines.json` holds one set per line set a release bundles, and every CLI from the next release on reads only the set on its own minors. The job finds the lines from the release tags, reading each tag's `src/lib/images.js` as text without running it, and never drops one.

**Why:** the channel held one line per key, the minor main bundles. Once main bundled Traefik 3.8 (#651), the next run would have moved the list to 3.8: v0.55.2 would have fallen back to its bundled v3.7.19 and lost three advisory fixes, and v0.51.0 to v0.54.1, whose reader takes any minor on its major, would have run Traefik 3.8, a minor their templates were never tested with. A k3s minor move would have done the same to the Kubernetes set.

**Do not undo:** do not fold the lists back into one, or plan only main's set. Do not let the job drop a line upstream stopped patching: its CLIs would go back to their bundled copy, which is never newer. Do not change `channel.json`'s shape: v0.55.2 rejects anything else.

**Guard:** `tests/unit/lib/version-channel-lines.test.ts` runs the planner on a Traefik and a k3s minor move and reads the result with v0.55.2's and v0.54.1's own parsers, imported from the tags into `tests/fixtures/` and checked by blob hash. `tests/unit/lib/version-channel.test.ts` and `tests/unit/lib/version-channel-plan.test.ts` cover the reader and the job.
#### 2026-12-02: The parked GitOps and configure cicd leftovers close (#651)

`diagnose` and `shell` under `CI=true` no longer detect, save or push the runner's address, as `status` already did not: the wrapper they share passed `yes: false`, which is what let CI through. A lock timeout while recording a push that worked is said and no longer read as a failed push. `configure cicd` writes flux's Secret only if it is still the version read before the new deploy key was added, so a run that loses to another removes its own key and never the winner's. A stored pull token is no longer called stale for a rate limit (a 403 carrying `x-ratelimit-remaining: 0` or `retry-after`, from GitHub or ghcr), and one stored under another username is kept and written again under its owner's login. `configure cicd <k8s env>` seeds the repo's `VITE_*` build variables from the environment, which a k8s-only project never did. Flux older than the pinned release is upgraded with the same server-side apply, and the retired root Kustomizations an earlier cluster file left (`vibecarbon-production-*`, the cert-manager webhook's) are switched to `prune: false` and then deleted. The three renderers moved from `carbon/scripts/` to `src/lib/deploy/renderers/`: only the CLI runs them, and a new project got three files nothing there ran.

**Why:** each was parked from the CI/CD reviews (#590 to #592, #636 to #642). Already fixed on main and checked, not changed: the notes for the repo secrets `seedOrgSecrets` left (#640), the app image no longer flipping between the local registry and `:main` and a push to main rolling out (#636), Flux no longer owning replica counts so a k8s-ha standby stays at zero (#636), and a committed `{{IMAGE_TAG}}` being refused (#636).

**Do not undo:** do not delete a root Kustomization before turning its pruning off. It prunes, and what it applied is what `vibecarbon-base` applies now, the database included. Do not put the renderers back under `carbon/`. Known limit, documented in `cli.mdx`: the `VITE_*` variables are repo-wide, so with several GitOps environments on different domains the last one to run `configure cicd` sets the link-preview address and Plausible domain for all. That limit ended 2026-12-02, when per-environment client settings became runtime values (below). The unused `clusters/standby/vibecarbon.yaml` is deleted: `applyFluxRoot` puts the primary file on every cluster, a zeroed standby included, so a second copy was dead template content in every project.

**Guard:** `tests/unit/access/operator-ip-everywhere.test.ts`, `tests/unit/deploy/flux-deploy-key.test.ts`, `tests/unit/deploy/ghcr-pull-secret.test.ts`, `tests/unit/deploy/flux-bootstrap.test.ts`, `tests/unit/configure/cicd-operator-ip-gate.test.ts`, and the renderer census in `tests/unit/deploy/gitops-retired-copies.test.ts`.

Changed on 2026-12-02 (#677): the cleanup of retired root Kustomizations is removed, so nothing deletes one now, and the renderer census is in `tests/unit/deploy/gitops-pull-only.test.ts`.

#### 2026-12-02: The commit hook lints only, the push hook stops at unit, and CI drops repeated work (#650)

The pre-commit hook runs `pnpm lint` and nothing else; the pre-push hook runs
lint and the unit tier, and the integration tier is left to CI's required
check. In `test.yml` a new push to a pull request cancels that pull request's
older run, the `engines-min` leg runs on pushes to main and on Dependabot's
pull requests only, and the Codecov upload is gone. CodeQL cancels the same
way, and Scorecard runs weekly instead of on every push to main.

**Why:** the unit tier had grown to 1,214 files and about 205 s, and it ran on
every commit (3.3 per pull request) and again on every push, with integration
after it. Seven agents committing at once took the dev host to load 112 and
their hooks failed on timeouts, not on code. In CI, 4 to 6 pushes per pull
request each ran to the end, and `engines-min` (523 s average, the slowest
job) repeated both tiers on changes that cannot move the Node floor.
`pnpm test:unit` writes no coverage file, so the upload sent nothing.

**Do not undo:** do not key the `test.yml` concurrency group on the branch for
pushes to main, or let them cancel: `release.yml` needs a finished run for the
exact commit. Do not drop the Dependabot condition on `engines-min`: an
auto-merged bump gets no run on main, and a dependency bump is what moves the
floor.

**Guard:** `tests/unit/deploy/git-hooks-ci-guard.test.ts` (the hooks still
skip under CI), `tests/unit/lib/node-version-pins.test.ts` (the floor leg still
runs both tiers on the pinned version).
#### 2026-12-02: Parked leftovers close: the Vultr volume floor gates the apply, the build holds only the deploy's registry login, and a server with no python3 stops (#651)

Five items parked from reviews. Two were already fixed on main: a cluster autoscaler that cannot resolve its firewall refuses the scale-up (`firewall-not-found`, #595), and a failover that stops while provisioning says what is true for its mode (`provisionAbortCopy`, #643). `savedReservedIpOwner` keeping only the last stack's tags was not real: both providers that read tags return the address's own tags whatever stack they are asked about.

The k3s-apply skip gate now keys on the provider's volume floor (`K8S_MIN_VOLUME_GI`), which the apply uses to raise every volume request and no manifest digest sees. The reserved-IP sweep's reason now says the holder "is still there" rather than "was not deleted", which it cannot know. `dockerLoginOnServer` fails when the server has no python3 instead of overwriting the whole docker login file. Rule two of the secret-read census holds any call handed an `['ssh', ...]` argv, not only the named runners. A direct-mode build (`DOCKER_HOST=ssh://`) runs with a docker config of its own that holds only the deploy's registry login. The `composeRunningProbe` test held its lock with `sleep 1`, a stretch of wall-clock time a loaded machine can outlast; the holder now keeps the lock until its stdin closes. The same class failed a commit's hook: the autoscaler's `NodeGroupIncreaseSize` test bounded the response at 100 ms and read 137. It now proves the response arrived while the create call was still pending, five more sub-second bounds (telemetry, db attach watch, file upload, operator IP detect) went the same way, and `tests/unit/meta/no-wall-clock-assertions.test.ts` refuses a new wall-clock duration assertion outside a reasoned allowlist of second-scale hang ceilings.

**Why:** BuildKit answers a registry challenge from the daemon with the client's docker logins. Run against a local dind daemon with no logins of its own, a fake registry saw the operator's Basic credential on four of five requests with the operator's config and none with an empty one. The operator's personal logins reached the server's daemon. The overwrite fallback would have dropped every other registry's login, and cloud-init needs python3, so the branch was only reachable on a server that had already failed.

**Do not undo:** pointing the remote build back at `~/.docker/config.json`. The deploy's own Docker Hub login is still given to the build, so the pull-limit protection stays. The build's config also carries the operator's `cliPluginsExtraDirs`, their `cli-plugins` directory and `proxies`, never `auths`, `credsStore` or `credHelpers`: moving `DOCKER_CONFIG` moves where the CLI finds buildx, and Docker Desktop and Homebrew point at it from the operator's config.

**Guard:** `tests/unit/deploy/remote-build.test.ts`, `tests/unit/deploy/compose-docker-login-no-python.test.ts`, `tests/unit/deploy/k3s-apply-gate-inputs.test.ts`, `tests/unit/lib/secret-read-census.test.ts`.

**Compatibility note:** the first redeploy after this release re-runs `k3s-apply` once on every k8s environment (the gate gained an input).
#### 2026-12-01: Traefik 3.8 is the bundled proxy, and the edge options it warns about are set (#651)

The bundled Traefik moves from v3.7.19 to v3.8.0 (`TRAEFIK_MIRROR` in `src/lib/images.js` and the local pin in `carbon/docker-compose.yml`). The k8s CRDs follow on their own, since their URL carries the tag the deploy runs. The upgrade itself needed no config change: nothing in v3.8.0's migration notes touches what we configure (no Gateway API, no `**` host rules, no ServersTransport, no BasicAuth, no plugins), the ten CRD kinds and their `v1alpha1` version are the same, upstream's CRD RBAC is unchanged and ours covers it, and ACME renewal reuses the key as before for our default RSA4096 key type. The tests that used `v3.7.99` and `v3.8.0` as "one patch up" and "the next minor" now derive both from `TRAEFIK_MIRROR.tag`.

The four warnings both versions logged at every start are answered on every Traefik we ship (dev compose, prod compose, k8s). `--global.aliasHeadersStrategy=delete` drops a request header whose name holds anything but letters, digits and dashes, so a client's `X_User_Id` cannot stand in for the `X-User-Id` ForwardAuth sets once a backend reads both as one variable. Every entry point refuses `%2F`, `%5C`, `%00` and `%25` in the path with a 400, and keeps `%3B`, `%3F` and `%23` allowed. On k8s, `--providers.kubernetescrd.safeNaming=true` gives the generated routers, services and middlewares collision-safe names (`vibecarbon_vibecarbon-app_0@kubernetescrd`). Every ForwardAuth block sets `maxResponseBodySize: 4096`. The observability add-on's k8s `admin-auth` also gains the `trustForwardHeader: false` its base copy has. The ForwardAuth census had read carbon/ only, so it missed that file.

**Why:** issue #574. The version channel moves patches only, so a new minor reaches deploys only through a CLI release that bundles it. v3.8.0 fixes GHSA-3rh5-223h-cpwr, GHSA-42x2-976f-ph52 and GHSA-9657-c2gv-wjpj, which v3.7.19 carries. A local rehearsal ran both tiers on 3.8.0 and on 3.7.19 with the shipped config: compose prod behind the socket proxy issued the apex certificate and the default certificate over HTTP-01 from Pebble, k3s with `master-init.sh`'s flags served the IngressRoutes and a cert-manager-shaped solver Ingress, an existing 3.7.19 cluster moved to 3.8.0 in place, and both versions logged the same warnings, none of them a deprecation or an unknown key. Each answer was then chosen against what we serve. No path we serve holds the four refused characters: object keys are kind/userId/uuid.ext, auth tokens are url-safe, and Metabase's own server already refuses all four. Metabase puts the text typed into a dashboard filter search in the path (`/api/dashboard/:id/params/:param/search/:query`), and its server takes `%3B`, `%3F` and `%23`, so refusing those would break a search for "C#". The check never reads the query string. With the real app built from the template behind the dev Traefik, Better Auth still read encoded callback URLs (`callbackURL=%2Fdashboard%3Ftab%3Dbilling` redirected to `/dashboard?tab=billing&error=INVALID_TOKEN`). Nothing we ship names a generated router, so safe naming changes only the names. verify-role answers with a few bytes. After the change compose issued over HTTP-01 again, a 3.8.0 cluster redeployed in place, and neither logged a warning.

**Do not undo:** do not write Traefik versions into tests as literals. Derive them from `TRAEFIK_MIRROR.tag`, so the next minor is the images.js edit and the compose pin, as a patch is. Do not refuse `%3B`, `%3F` or `%23` in the path while the Metabase add-on ships. Do not set the header strategy per entry point: the global one also covers the internal `traefik` entry point.

**Guard:** `tests/unit/lib/images.test.ts` (the bundled Traefik is v3.8.0 or newer), `tests/unit/template/traefik-crd-version.test.ts` and `tests/unit/deploy/core-images-from-mirror-census.test.ts` (the compose pin, the mirror and the CRDs on one tag), `tests/unit/template/traefik-edge-options.test.ts` (every Traefik in carbon/ and services/ sets the edge flags), `tests/unit/template/forward-auth-trust-census.test.ts` (every ForwardAuth block, add-ons included, sets `trustForwardHeader` and `maxResponseBodySize`), and `tests/integration/docker/traefik-socket-proxy.test.ts` (on the bundled Traefik the prod flags drop an aliasing header, refuse the four characters and pass the rest and the query).

#### 2026-12-02: AGENTS.md holds the rules and docs/internals.md the detail; the lint fails on a warning (#663)

AGENTS.md went from 49 KB to 22 KB: the destroy contract, the Node version
sites, the image, mirror and version-channel sections, the hook behavior and
the dotenv grammar moved word for word to `docs/internals.md`, and a rule and
a link stayed behind for each. `pnpm lint` now fails on a Biome warning and
runs `pnpm node:check`. The add-on compose files quote a container name that
begins with a placeholder.

**Why:** AGENTS.md is read into every agent session and every subagent, and
more than half of it was reference for one area at a time. The lint printed 43
warnings (about 400 lines) on every commit, which hid a real error.
`pnpm node:check` had exited 1 since #349 wrapped the `NODE_RUNTIME_IMAGE`
line, and nothing ran it. Dependabot's compose update had failed on every run
from 2026-10-31: `container_name: {{PROJECT_NAME}}-redis` is not YAML until
the placeholder is filled, and one file that does not parse fails the whole
update.

**Do not undo:** do not move a section back into AGENTS.md because a rule
there reads thin; add the missing rule as a line. Do not unquote a compose
value that begins with `{{`.

**Guard:** `tests/unit/services/compose-files-parse-census.test.ts`; the lint
itself for warnings and Node pins; `tests/unit/docs/doc-fact-census.test.ts`
and `terminology-census.test.ts` read `docs/internals.md` as they read
AGENTS.md.

#### 2026-12-02: Traefik recreates on a rollout, so a deploy cannot leave the old one serving (#665)

The k8s Traefik Deployment has `strategy: Recreate`, like the registry and the
replication gateway. A project gets it through its own
`k8s/base/traefik/deployment.yaml`: a new project at create, an existing one
from `vibecarbon upgrade`.

**Why:** Traefik holds hostPort 80 and 443, which fit one pod. Under the
default rolling update a changed pod template (a new image from the version
channel, new flags) made a second ReplicaSet whose pod waited Pending behind
the old one. The deploy's Traefik restart then deleted both pods, each
ReplicaSet made a new one, and the scheduler gave the ports to whichever came
first. In 2 of 3 rehearsed redeploys for #651 the old pod won:
`rollout status` timed out into a warning and the deploy passed with the old
Traefik still serving, so a cluster could miss a security patch it had just
been deployed. A local k3s v1.37.2 rehearsal of the deploy's own steps (apply
v3.7.19, apply v3.8.0, recycle the pods, wait for the rollout): main's
manifest kept v3.7.19 in 3 of 3; a cluster on main's manifest taking the fixed
one served v3.8.0 in 3 of 3, the client-side apply switching the strategy type
with no error; fixed to fixed, 3 of 3.

**Do not undo:** do not give a Deployment that binds a host port a rolling
update, with or without a surge setting. A project that has not run
`vibecarbon upgrade` since this change still has the old file and the old
behavior: the deploy applies the project's copy and does not rewrite it.

**Guard:** `tests/unit/template/host-port-recreate-census.test.ts` (every
Deployment in `carbon/k8s` and the add-ons' k8s folders that binds a host port
recreates).

#### 2026-12-02: A billing provider answers null only for "no such subscription" (#666)

Paddle's and Polar's `getSubscription` return null only when the provider answers 404, and throw on anything else (a 5xx, a refused or unreachable request, a 200 with no subscription in it), as Stripe's already did. Polar's `deleteCustomer` follows the same rule: a 404 means the customer is already gone, and any other failure throws.

**Why:** the checkout webhook stores the subscription it fetches, and relies on a failed fetch throwing, so that it answers 500 and the provider delivers the event again. Paddle and Polar caught every error and returned null, so an outage at either was acknowledged as "not found" and the subscription was never stored.

**Do not undo:** do not catch a provider error and return null, false or nothing. Null is an answer the provider gave, never a failure to ask.

**Guard:** `carbon/tests/unit/server/billing-get-subscription.test.ts` (both providers against a fetch stub) and `carbon/tests/integration/server/routes/billing-webhook-paddle-polar.test.ts` (the webhook answers 500 and stores nothing).

#### 2026-12-02: The template names Better Auth at one exact version (#666)

`carbon/package.json` and the root entry of `carbon/package-lock.json` name `"better-auth": "1.7.29"` with no range, and `carbon/tests/structural/auth-session-paths.test.ts` fails a project whose `package.json` names anything else.

**Why:** the template's auth code is reviewed against one Better Auth version, and that test already fails on any other installed version. An npm project replays the template lockfile, but `create` resolves the tree fresh for pnpm and bun, so under `^1.7.29` the first Better Auth patch after a release would have handed every new pnpm or bun project a version nobody had reviewed, and a failing `test:prepush` on a project its owner had not touched. A project has a lockfile after `create` either way, so the range only ever acted at create time. Better Auth names its own `@better-auth/*` packages and `better-call` at exact versions, so the one pin holds the whole reviewed set. This is the case the rule against version pins allows. Dependabot still proposes each new version, and its pull request stays red until `src/server/auth/` is re-reviewed.

**Do not undo:** do not loosen it to a range. To upgrade, re-review `src/server/auth/` against the new version, then move the version in `package.json`, the lockfile and `PINNED_VERSION` together.

**Guard:** `carbon/tests/structural/auth-session-paths.test.ts` (the spec in `package.json` and the installed version) and `tests/unit/template/shipped-lockfile.test.ts` (the lockfile's root entry names the same spec).

#### 2026-12-02: Per-environment client settings are runtime values (#667)

The app server fills in the values that differ between a project's
environments when it serves them, from its own environment: the public origin
(`SITE_URL`) in index.html's link-preview tags, the canonical links and JSON-LD
of the SEO shell, the sitemap, robots.txt, RSS and llms.txt, and the Plausible
tag (`PLAUSIBLE_DOMAIN`, `PLAUSIBLE_SCRIPT_URL`) with its CSP origin. The
build leaves a token for them (`carbon/src/server/lib/client-settings.ts`, one
function for the server and for `vite` dev). `VITE_PUBLIC_URL` and the
`VITE_PLAUSIBLE_*` pair are gone: nothing seeds them as GitHub variables or
passes them as build args, and the k8s build gate no longer keys on the
domain.

**Why:** a GitOps build makes one app image per push, and every k8s
environment of the project runs it. With the values baked in at build time
from repo-wide variables, a project with staging and production on two domains
showed the last-configured domain in both environments' link previews,
sitemap and canonical links. A compose build baked the domain per deploy, so
one image could not serve two environments either.

**Do not undo:** do not add a build-time `VITE_*` value, or a build arg, that
differs between environments: Vite bakes it into the one image every
environment runs. Put it in `client-settings.ts` and the app's runtime env.

**Guard:** `tests/unit/template/client-settings-runtime-census.test.ts` (the
retired names appear nowhere in the template or the CLI, and every `VITE_*`
value the client reads is listed as project-wide);
`carbon/tests/unit/server/seo.test.ts` (one built index.html served under two
environments differs); `tests/integration/template/lint-build.test.ts` (every
built file that names the origin carries the token, and the server fills each
one).

#### 2026-12-02: A rewrapped SSH or kubectl error keeps the CLI's own error code (#668)

A handler that catches an error from an SSH or kubectl runner and throws a new
one first passes a changed operator IP through as it is
(`if (err?.code === 'OPERATOR_IP_CHANGED') throw err;`), or gives the caught
error as the new one's `cause`. `runKubectlWithRetry`, the Flux reconcile wait
and seven other handlers now pass it through, and `readOldAppEnv` words its
reason in one line (`errorReason`).

**Why:** the operator IP guard throws an error whose message says what changed
and what to do, with a code and no exit status or stderr.
`runKubectlWithRetry` rebuilt every failure as
`<what> failed with exit <status>: <stderr>`, so each kubectl call through it
reported `failed with exit ?:` and nothing else. 26 handlers rewrap a runner's
error, and one checked the code.

**Do not undo:** eleven handlers in seven functions are listed in the census
and left as they were: their message says what state the server was left in,
or they replace the one failure they recognise. Do not give those a `cause` to
get them off the list. `cause` is printed and walked elsewhere
(`deploy/k8s/index.js`, `iac/state-error.js`), so adding it changes what the
user reads.

**Guard:** `tests/unit/lib/own-error-code-census.test.ts`.

#### 2026-12-02: A listing that was not read whole is an error, never "not found" (#668)

`createSSHKey` on Linode, Vultr and Scaleway throws when its key listing
failed or stopped at the page guard, where it created the key anyway. The key
lookups on Linode and DigitalOcean, and DigitalOcean's size lookup, say the
listing was incomplete where they said "not found". Hetzner DNS reads zones
and rrsets through `listHetznerPages`, at most 100 pages, and throws past that
or on a failed page.

**Why:** Linode, Vultr and Scaleway take the same key material twice, so a
create off a failed listing left a second key that destroy never derives, the
leak the material dedupe was written to stop. The two Hetzner DNS walks
followed `next_page` in a `while (true)` with no bound.

**Do not undo:** do not bring back "a failed listing degrades to
create-anyway". Hetzner's `createSSHKey` stays best effort because its API
refuses a second key with the same name or the same material.

**Guard:** `tests/unit/providers/listing-incomplete-is-an-error.test.ts`,
`tests/unit/dns/hetzner-listings-bounded.test.ts`, and the Hetzner row of
`tests/unit/dns/find-a-records-at.test.ts`.

#### 2026-12-02: The Pulumi backend URL has no default region (#668)

`resolveBackendUrl` throws when the state bucket has no region on record, and
the error says a deploy records it. It signed with `nbg1`, a Hetzner location,
for every provider.

**Why:** every deploy records the storage region, so only a record edited by
hand reaches this, and for four providers of five the guess named a region
their store does not have. #550 removed the same guess from destroy and scale
and left this one for a later change.

**Do not undo:** do not add a default here, a provider's own included. The
state bucket can live in another region than the app bucket, so no default is
right.

**Guard:** `tests/unit/iac/state-bucket.test.ts`.

#### 2026-12-02: The host key scan asks for one key type (#668)

`seedKnownHosts` runs `ssh-keyscan -t ed25519`, one connection a scan, and the
pinned file holds the server's ed25519 key alone.

**Why:** with no `-t`, ssh-keyscan opens one connection per key type and
authenticates on none, and sshd's `PerSourcePenalties` (OpenSSH 9.8 and later)
counts each against the address. Measured against the sshd of Ubuntu 26.04
(OpenSSH 10.2p1, its default `noauth:1 min:15`) with the ssh-keyscan of
OpenSSH 9.6: one scan was 5 connections and three were 15; by 35 sshd had
logged `activating ipv4 penalty of 16 seconds` and reset the next real ssh
from that address. With `-t ed25519` a scan is 1 connection.

**Do not undo:** do not scan every type to pin more keys. One pinned key is as
strict: ssh refused a server at the pinned address that offered only new rsa
and ecdsa keys (`REMOTE HOST IDENTIFICATION HAS CHANGED`). Do not add a scan
cache for the deploy either. The pin needs every server to have an ed25519
host key: Ubuntu's sshd makes one at install, and no boot script here removes
it.

**Guard:** `tests/unit/lib/host-keys.test.ts` (the scan's arguments).

#### 2026-12-02: The compose SSH wait ends at a deadline (#668)

`waitForSSH` probes until a deadline: the time its attempt count was worth when
every probe timed out, 410 s for 30 attempts and 560 s for scale's 40.

**Why:** it made a fixed number of probes. A probe of a port that times out
runs 10 s and one of a port that refuses is back at once, so thirty refusals
were over in about 113 s, and a server whose sshd started later than that was
given up on.

**Do not undo:** do not count probes again, and do not lower the budget to the
265 s that the probe's `ConnectTimeout=5` suggests. ssh takes the first
`ConnectTimeout` it is given, which is the shared options' 10 s, so 410 s is
what a dead address already took.

**Guard:** `tests/unit/deploy/wait-for-ssh-deadline.test.ts`.

#### 2026-12-02: Comment and blank lines are not sent to a k8s node (#669)

The one render behind every provider's k8s user data drops the lines of a boot
script that are only a comment or only whitespace (`stripShellComments` in
`src/lib/iac/cloud-init.js`, called from `BaseProvider`'s k8s user-data
render). The shebang stays, and so does every line inside a heredoc, inside a
quoted string, or after a backslash continuation. The scripts in
`carbon/cloud-init/k3s/` keep every comment: only what is sent changes.

**Why:** Hetzner refuses more than 32 KiB of user data at server create, which
is the middle of a deploy or of an autoscaler scale-up. The Hetzner master was
31,571 bytes, 173 under the test's bound, and half of it was comments, so the
next addition had no room and the only room to make was deleting the reasons.
Sent without them it is 17,888 bytes. Every provider's scripts shrink by 35 to
57 percent.

**Do not undo:**
- Do not send the comments again so a node's copy of its user data reads
  better. The script in the repo is the readable copy.
- Do not strip the compose cloud-config (`docker-ce-setup.yaml`) this way. It
  is YAML, and a `#` line inside a block scalar is the content of a file it
  writes. The same holds inside a heredoc, which is why those lines stay.
- The lines are dropped from the template before any value is filled in, so
  which lines go depends on the repo's files alone. Do not move the strip
  after the render.

A running server keeps the user data it booted with (every server resource
ignores changes to it), so nothing is replaced. The cluster autoscaler's config
Secret carries the worker script, so the nodes it creates after a cluster's
next deploy boot the shorter one.

**Guard:** `tests/unit/iac/cloud-init-strip.test.ts`. For every provider and
role, `bash -c 'f() { <script> }; declare -f f'` prints the same text for the
sent script and for the script with its comments: bash parses both to one
program, heredocs verbatim. It also checks that only whole comment or blank
lines are gone and that `bash -n` passes. If it fails, the stripper is wrong:
fix the stripper, never the test. The size tripwire in
`tests/unit/deploy/private-net-guard.test.ts` moved from 31 KiB to 24 KiB, 8
KiB under the cap.

#### 2026-12-02: The e2e preflight fails on a 401 for every provider (#670)

The e2e preflight's Hetzner API check and its Cloudflare token check fail on a
401, as the DigitalOcean, Linode, Vultr and Scaleway checks already did. A run
with a bad `HETZNER_API_TOKEN` stops at the `hetzner` line with
`unauthorized (401)` before anything is provisioned.

**Why:** the checks are each written out, and the option that makes a 401 fail
came with DigitalOcean's and was copied to the three after it. Hetzner's and
Cloudflare's never got it, so a bad token read as a healthy API and the run
went on. Proven with a fake: one table of answers (200, 401, 403, 503, a
network error) reads the same on all five providers and Cloudflare. Not proven
against the real APIs: that each answers a bad token with a 401.

**Do not undo:** a check that sends the run's token fails on a 401. Only the
checks that send none (Docker Hub, the object-storage HEADs) read a 401 as
"the endpoint is up". A 403 still reads as up on every provider: that is the
same for all five, and nobody has decided what a 403 should mean.

**Guard:** `tests/unit/e2e/preflight-api-health.test.ts`.

#### 2026-12-02: The residue audit asks each Scaleway API for pages in that API's own dialect (#670)

The residue audit's Scaleway walk sends `page_size` to Block Storage, Load
Balancer, VPC, IAM and Domains, and `per_page` only to the Instance API. It
sent `per_page` to all six. A `total_count` now counts only when it is a
positive number, as in the product catalog walk.

**Why:** the walk ends a list on its count, or without one on a page shorter
than the 100 rows it asked for. An API sent the wrong parameter pages at its
own default size, so a full default page read as the last one whenever the
answer carried no usable count, and the audit called the listing complete.
Against a fake that pages the way those APIs are documented to, the old walk
read 20 of 101 volumes and reported a complete inventory; with a count in the
answer it read all 101, in six requests. Not proven against the real APIs:
whether they ignore `per_page`, and whether every answer carries a count. If
both hold, the audit already read everything and now only asks for fewer
pages.

**Do not undo:** the short-page rule is true only for the page size the API
was asked for in its own parameter. The sweeps and the preflight page these
APIs through the `scaleway-page-size` dialect of `walkProviderPages`; the
audit keeps its own walker, so it has to name the parameter per listing.

**Guard:** `tests/unit/e2e/residue-audit.test.ts` (every Scaleway listing
against a two-page fake that sends no count, and a count of 0 beside a full
page).

#### 2026-12-02: The operator SSH rules of a Vultr compose firewall have one writer (#672)

The Vultr compose program declares only the web rules (80 and 443), each named
by what it admits, as the Vultr k8s program does. The compose and compose-ha
deploys write the operator's SSH rules over REST right after their up and
before their first ssh, with the function the k8s deploy already called
(`writeOperatorRulesAfterUp`, which takes `k8sApi` for a cluster's port 6443).
The flag that turns it on is `OPERATOR_RULES_AFTER_UP`, renamed from
`K8S_OPERATOR_RULES_AFTER_UP`, and it now means every mode. No state is moved
for a stack an earlier release made: there are no known users.

**Why:** Vultr rules are separate resources with their own ids, and
`vibecarbon access` and every command's operator IP check rewrite the port 22
ones over REST. The compose program declared the same rules, one per operator
CIDR, named by their place in the list. Run under Pulumi's mock runtime against
a fake of Vultr's rule API, an `access add` followed by an up declared a rule
REST had already made, which Vultr refuses ("This rule is already defined").
The k8s program already left these rules to REST for that reason; compose was
missed. It was found by reading, not on a server: a compose deploy runs its up
only while the environment records no server, so it took a first deploy that
stopped before the record, or compose-ha, whose ups run again whenever an
operator CIDR changes.

**Do not undo:** do not declare a port 22 rule in `vultr-compose.js`. Do not
run a compose program's up without `writeOperatorRulesAfterUp` right behind
it: on Vultr the new firewall lets no operator in until that write, so a deploy
that reaches its first ssh without it waits out the whole SSH budget and fails.

**Guard:** `tests/unit/deploy/compose-operator-rules-after-up.test.ts` (every
compose program declares port 22 or its provider leaves it to REST; the Vultr
compose and compose-ha provisions run with a faked up, the rules written before
the first ssh, and a failed write stopping the deploy) and
`tests/unit/deploy/k8s-operator-rules-after-up.test.ts`.

#### 2026-12-02: An operator token in `.env` is kept off the server in every form the parser reads (#673)

`stripOperatorSecretLines` takes a provider token out of the project's `.env`
before the compose deploy echoes that file into the server's. It found a line
by `^KEY=`. The line filters and in-place rewriters now ask one function,
`dotenvLineKey` in `src/lib/dotenv.js`, which names the key a line assigns in
every form Node's parser, Docker Compose and Vite read: `KEY=`, `export KEY=`,
indented, a space before the `=`. Four callers use it: the strip, the bundle's
`COMPOSE_PROJECT_NAME` filter, the bundle's override merge and
`mergeRemoteDotenv`.

**Why:** the CLI never writes a provider token to `.env` (`setEnvVar`'s
`localOnly`), so a hand edit is the only way one gets there, and a hand edit
takes any form. `export HETZNER_API_TOKEN=...` or an indented line passed the
strip and was shipped to the server's `.env`, where a provider token has no
reader. An independent review of the bridge removal found it; it is older than
that branch. The two merges had the same narrow locator, with a milder result:
an override for `export FOO=old` was appended while the old line stayed, so the
file held the key twice and the last one won.

**Guard:** `tests/unit/deploy/bundle-operator-secret-strip.test.ts` writes every
key of `operatorSecretKeys()` in four forms and reads the staged `.env` back
with the parser: no operator key and no value remain. `tests/unit/lib/dotenv.test.ts`
holds `dotenvLineKey` to the parser on seven assignment forms and six lines
that assign nothing. `tests/unit/deploy/bundle-env-overrides.test.ts` holds one
line per overridden key.

#### 2026-12-02: The app server says which add-ons are on and where their panels are, and the image carries neither (#674)

The admin pages learn three things from the app server at request time, in
one answer of the services-status API: which add-ons the environment runs
(`enabledAddons`, from the app's own `<NAME>_ENABLED` values), how it routes
the admin panels (`adminRouting`: `path` on k8s, `subdomain` on compose) and
what the operator calls it (`environment`, from `VIBECARBON_ENV`). A link
shows when the server names the add-on or its container runs, healthy or not,
and it goes where that environment routes the panel. The four
`VITE_*_ENABLED` build arguments, `VITE_ROUTING_MODE` and `VITE_ENVIRONMENT`
are gone from the Dockerfile, from what `add`, `create` and `dev-init` write,
and from `.env.example`. `vibecarbon remove` now writes
`<NAME>_ENABLED=false`.

**Why:** the same defect as the public origin and analytics (#667): one app
image serves every environment of a project, on compose and on k8s. A build
by the CLI (compose or k8s) passed every `VITE_*` line of `.env.local` as a
build argument and the GitOps build passes two named ones, so a GitOps image
never carried the flag a CLI-built image of the same project did, and one
GitOps image could not be right for two environments with different add-ons.
`remove` never touched either flag, so the Grafana link stayed after the
add-on was gone, in every mode.

`VITE_ROUTING_MODE` was a Dockerfile argument that nothing passed, so every
image built its links the compose way. On k8s the Grafana and Traefik links
went to `grafana.<domain>` and `traefik.<domain>`, which k8s does not route:
it routes `/admin/grafana` and `/admin/traefik`. `VITE_ENVIRONMENT` was never
an argument at all, so every deployed environment called itself `production`.

**Do not undo:**
- Do not give the client a build-time add-on flag again. The server already
  holds the answer in every mode: `add` writes the flag to `.env` and
  `.env.local`, and both `app.env` (compose) and the app Secret (k8s, GitOps
  included) are built from the one allowlist that carries it
  (`src/lib/deploy/app-runtime-env.js`).
- Do not make `remove` drop the line in place of writing `false`. A k8s Secret
  applied with `stringData` keeps a key its manifest leaves out, so a dropped
  line would leave `true` in the cluster and the link in the sidebar.
  (Replaced on 2026-12-02, "A Secret the CLI applies holds the keys of the
  last apply, no more": a key left out now leaves the Secret. The explicit
  `false` stays, as the one answer `.env`, `.env.local`, compose and k8s all
  give.)
- Enabled means shown. Do not hide the link of an enabled add-on that is
  unhealthy or still starting: that is when its operator goes looking for it.
- Do not derive the routing from the build or from the hostname. The two
  modes do differ: compose routes each panel by `Host`
  (`carbon/docker-compose.yml`, each add-on's `docker-compose.prod.yml`) and
  k8s by `PathPrefix` (`carbon/k8s/base/traefik/ingressroute.yaml`, each
  add-on's `k8s/ingressroute.yaml`). Only the server knows which it runs in
  (`isKubernetes` in `carbon/src/server/lib/runtime-env.ts`).
- A panel with no known URL is not shown. Off localhost that is every panel
  until the server answers. Do not link to a guess in the meantime.

**Guard:** `tests/unit/template/client-settings-runtime-census.test.ts` (no
file but this one names a build-time add-on flag; the client reads no `VITE_*`
value by a computed name, the form that hid the flags from the #667 census;
the Dockerfile, the GitOps workflow and the compose files take exactly the
listed project-wide `VITE_*` build arguments, so a per-environment or per-mode
one cannot come back); `tests/unit/deploy/app-runtime-env-census.test.ts`
(every add-on's flag reaches `app.env` and the app Secret, on or off);
`carbon/tests/component/enabled-services.test.tsx` and
`carbon/tests/integration/server/routes/services-status-core.test.ts` (an
enabled add-on shows on compose and k8s, unhealthy included, and one that is
not enabled does not; a k8s answer gives the paths k8s routes, a compose
answer the subdomains compose routes, and no link shows before the answer);
`tests/integration/cli/remove/remove.test.ts` (true after `add`, false after
`remove`).

#### 2026-12-02: State moved out of `.vibecarbon.json` into `.vibecarbon/state.json` (#675)

`.vibecarbon.json` now holds only project config and stays in git. Environments, destroyed environments, operator addresses and retired key ids live in the git-ignored `.vibecarbon/state.json`. One table in `src/lib/config.js` says which file owns each top-level key, and a key it does not list cannot be saved. The fields `version`, `lastAttempt`, `envName` and `retainedStateBucket` are gone. A project created before this change does not work with this CLI: its `.vibecarbon.json` still holds `version`, so the first save is refused. There is no migration; create a new project.

**Why:** every deploy rewrote the committed file, so it always showed as modified, and its history was a log of the operator's addresses and of each deploy. Safety journals were shared only if someone committed mid-incident, and a `git pull` or `git checkout` could replace them.

**Do not undo:** do not write a state key back into `.vibecarbon.json` or read either file by hand. `readProjectConfigFile` and `updateProjectConfig` return and take the merged object, and the config file is written before the state file so that a crash between the two leaves a state `destroy` can finish.

**Guard:** `tests/unit/config/project-key-census.test.ts`, `tests/unit/config/project-state-split.test.ts`, `tests/unit/lib/project-config-access-census.test.ts`.

#### 2026-12-02: The compatibility bridges for what an older CLI made are removed (#677)

Code that only a project, cluster, server, bucket or state made by an older
CLI could reach is gone, with its tests, fixtures and docs. Nothing migrates,
cleans up, repairs, recognizes or refuses one now. An older project must
create a new project with this CLI.

- State: the migration from the empty state passphrase
  (`StateMigrationError`) and the copy of Pulumi state out of the app bucket.
  A first deploy makes two fewer LISTs of buckets it has just created.
- Env files: the repair of `.env` lines in the old shell quoting
  (`src/lib/dotenv-heal.js`). `setEnvVar` changes one line and leaves every
  other byte as it found it. `status` names a key whose value the parser cuts
  short at a quote, in `.env` or `.env.local`, and changes nothing.
- Clusters and servers: the DigitalOcean reserved IP migration (the state
  surgery in `iac/retired-resources.js`, the release in
  `k8s/retired-reserved-ip.js`, and `findARecordsAt` and
  `dns-authoritative.js`, which only they called), the removal of provider
  token copies from clusters (`K8S_RETIRED_CLOUD_SECRETS`) and of kubectl's
  last-applied annotation from Secrets, the DNS token filter on a compose
  scale's env replay, the deletes of the bare repl-gateway Pod, the
  `vibecarbon-secrets` Secret and the `grafana-tls` certificate, and the sweep
  of temp file names only v0.52.0 and earlier made.
- Old project layouts, each a refusal that named `vibecarbon upgrade`: the
  retired database stack in `docker-compose.yml`, the scaffold from before
  the wal-g role file (`assertScaffoldSupportsRoleFile`), the k8s base from
  before the db StatefulSet, a cluster still running the retired Helm
  chart's database (`assertNoRetiredChartDb`), the stale `SITE_URL` readers
  (`k8s/site-url-readers.js`), and the stale observability certificate and
  issuers (`k8s/one-certificate.js`).
- CI/CD: the removal of the old push model's copies at GitHub
  (`k8s/retired-gitops-copies.js`, with the list and delete helpers of
  `github-environments.js`), the note naming old repository secrets, and the
  cleanup of retired root Kustomizations in `applyFluxRoot`, which is now one
  `kubectl apply`.
- Upgrade: the removal of the old `deploy.yml` (`RETIRED_WORKFLOWS`), the list
  of old security test copies (`SHIPPED_UNRECORDED_TESTS`), the
  `VITE_PROJECT_NAME` and `POSTGRES_PASSWORD` fallbacks, and the "fresh
  database" warning printed beside a generated `BETTER_AUTH_SECRET`.

What a new deploy sends is the same, less the calls that found nothing:
`applyCloudSecrets` is one read per Secret and the apply, `applySecrets` is the
apply, each with the argv and stdin it had before. DigitalOcean and Vultr k8s
still record no floating IP and point DNS at the master; Hetzner, Linode and
Scaleway record and use theirs.

Kept, because a project created today reaches each: the state seal and its
marker; the first read of a stack, where a refused passphrase is
`StateUndecryptableError`; the refusal of a project that lacks a file it
cannot deploy without (`docker-compose.yml`, and on k8s
`k8s/base/db/statefulset.yaml`, asked once the tier is known and before
anything is provisioned), worded as a missing file; the `stateBucket ?? bucket`
fallback of the state backend, which serves the record a deploy saves before
s3-setup settles the state bucket; the upgrade of a Flux older than
`FLUX_VERSION`, which is how a cluster handed over today follows the next bump;
`ensureBetterAuthSecret` and `ensureAppDbPassword`, which copy a key between
`.env.local` and `.env` or generate one neither has; `SHIPPED_WORKFLOWS`; the
flow-label sysctl over SSH; and every refusal that is one verdict of a read a
restore, failover or destroy needs anyway. n8n and Metabase stay parked: a
hidden feature, not a bridge.

**Why:** Brandon, 2026-12-02: "We have no known users, backwards compatibility
isn't a priority", and "The existing backwards compatibility bridges can go
too, this is a significant overhaul and we are prioritizing clean
implementations, and as much similarity and reuse as possible across our
providers and scenarios." Each bridge cost a new project something on every
run (a kubectl read that finds nothing, a `gh` list, a LIST of a bucket made
seconds earlier) or a branch per provider that only one provider's old
clusters took.

**Do not undo:** do not add a migration, a detector of an older project, a
repair of what an older CLI wrote, or a message about an old layout while
there are no known users: build the one shape. Do not read the kept items
above as bridges and remove them. Two things an older project loses for good:
a stack last written with the empty passphrase no longer opens, and a
DigitalOcean k8s cluster last deployed by 0.52.0 or earlier has its reserved
IP deleted by the next up while DNS may still point at it. Both are created
again, never deployed over.

**Guard:** `tests/unit/deploy/backups-bucket-regions.test.ts` (a first
deploy adds no bucket read of its own), `tests/unit/iac/state-passphrase-probe.test.ts`,
`tests/unit/iac/k8s-floating-ip-output-census.test.ts` (each provider's
program outputs against what the deploy records and points DNS at),
`tests/unit/deploy/k3s-apply-manifests-ordering.test.ts` (the db preflight
reads the StorageClass and nothing else in the app namespace),
`tests/unit/deploy/flux-bootstrap.test.ts` (the root apply makes no other
call), `tests/unit/deploy/gitops-pull-only.test.ts` (nothing deletes at a
GitHub Environment), `tests/unit/lib/github-environments.test.ts`,
`tests/unit/lib/shipped-workflows.test.ts` (an old security test copy is not
listed), `tests/unit/security/better-auth-secret.test.ts` (the generated note
is one line), and the two Docker Secret tests,
`tests/integration/docker/k8s-cloud-secrets-takeover.test.ts` and
`tests/integration/docker/k8s-secret-last-applied.test.ts`. For what is
kept: `tests/unit/deploy/gather-missing-k8s-file.test.ts` (the missing file
refusal comes before any prompt), `tests/unit/status/configuration-line.test.ts`
(the cut short line), `tests/unit/destroy/never-provisioned-k8s-destroy.test.ts`
(the fallback) and `tests/unit/iac/state-drop.test.ts`. The template is
still held to what the removed refusals read by `walg-archive-script-parity`,
`compose-role-bind`, `in-place-restart`, `auth-config-wiring`,
`one-certificate-per-name-census` and `k8s-http01-only-census`.

#### 2026-12-02: The commands say each shared thing once: one confirmation, the registry's tier predicates, one apex record write (#678)

Three things the commands each wrote out by hand now have one definition. `confirmOrExit` in `src/lib/cli/exit-guard.js` is the yes/no question of `backup`, `restore`, `failover` (all three forms) and the compose `scale`. The CLI and the e2e harness ask `isHATier`, `isComposeTier` and `isK8sTier` from `src/lib/deploy/tier-registry.js` instead of comparing mode strings, in 42 places. `writeApexRecord` in `src/lib/deploy/dns-result.js` is the gated apex record write that compose and single-cluster k8s both make. No behavior changed: the exit codes, the printed lines, the step names on disk (`compose-dns-update`, `k8s-dns-update`) and the perf markers are the same.

**Why:** a similarity survey found twelve copies of the confirmation block, 45 hand-written tier tests and two copies of the record write. Each tier test was proven equal to the registry's on every tier id, the hidden compose-ha included, before it was replaced, so a tier that is added or renamed now changes one file.

**Do not undo:** do not write a new `mode === 'k8s' || mode === 'k8s-ha'` or `mode.startsWith('compose')`: the census fails on one it does not list. Six confirmations keep their own block because each names its own default answer (`reset`, `access`, `update`, `destroy` twice and the deploy's "Proceed?"). `src/lib/walg/post-promote-backup.js` keeps its comparison: it checks an argument, and `isHATier` would let a value that is no tier id through.

**Guard:** `tests/unit/lib/cli/confirm-prompt-exits.test.ts`, `tests/unit/lib/deploy/tier-predicate-census.test.ts`, `tests/unit/deploy/apex-record-write.test.ts`.

#### 2026-12-02: A Secret the CLI applies holds the keys of the last apply, no more (#679)

Every Secret the CLI renders has one manifest (`secretManifest`,
`src/lib/deploy/k8s/secret-apply.js`), with its values base64 under `data`
where they were plain text under `stringData`: the app and infra Secrets,
Grafana's, the cluster autoscaler's, each provider's cloud Secrets, the GHCR
pull Secret and Flux's deploy key. A key a deploy stops sending now leaves the
Secret, as compose's `app.env`, rewritten whole, always dropped it. The `''`
written over unset analytics keys (#667) is gone with the reason for it.

**Why:** the CLI applies its Secrets server-side under the field manager
`vibecarbon-cli`, and a server-side apply removes only fields its manager
owns. `stringData` is write-only: the apiserver folds it into `data` and
stores nothing under it, so the CLI owned `stringData.<KEY>` and nobody owned
the key it became. Every key ever sent stayed. After `vibecarbon remove redis`
the app Secret kept `REDIS_URL` and the app kept dialing a Redis that was
gone, a cleared OAuth or SMTP key stayed set, and k8s and compose gave two
answers for one project. Measured on k3s v1.37.2: `data` A and B, then A
alone, leaves A; the same two applies as `stringData` leave A and B. It also
cost one needless app roll after every `deploy -restore`: the next deploy
dropped the marker from the CLI's `stringData` fields, which moved the infra
Secret's resourceVersion with no value changed.

**Do not undo:**
- Do not write a Secret as `stringData` again, in the renderer or in a new
  one beside it. Nothing fails when you do. Keys just stop leaving.
- Do not switch to delete and create, or to `kubectl replace`, to get the
  same effect. A Secret that is gone for a moment fails every pod that starts
  in that moment, and a replace takes the restore marker with it:
  `vibecarbon restore` patches the marker into the infra Secret, and it
  survives a deploy only because its keys are the patch's fields and not the
  apply's.
- Every writer of one Secret sends every key each time (the cluster
  autoscaler's has two writers, deploy and `scale`). A writer that leaves a
  key out now removes it.
- An add-on's password follows the file: it is sent whenever `.env` holds
  it, never gated on the add-on's `*_ENABLED` flag (`INFRA_SECRET_KEYS`).
  `vibecarbon remove` only flips the flag, and the leftover workload of a
  removed add-on keeps running until it is deleted (Flux prunes it; a deploy
  the CLI applies does not), which this change leaves as it was. With
  `REDIS_PASSWORD` gated on the flag, that pod lost a key it requires: its
  next start failed, and `scale` and `update`, which wait for every pod,
  failed with it. Only the app's `REDIS_URL` follows the flag.
- Do not loosen the refusal of a plain deploy while the restore marker is
  set (`assertRestoreMarkerState`). Ownership of a marker key follows the
  last writer that changed its value, so after a `deploy -restore` that died
  before its clear and a `vibecarbon restore` over it, a plain apply would
  now take some marker keys and leave others, and the db's restore init
  stops on a half marker.

A Secret an older CLI wrote keeps the keys it had, since nobody owns them as
`data`. Clusters are created again, never deployed over.

**Guard:** `tests/integration/docker/k8s-secret-last-applied.test.ts` (on
the k3s the CLI installs: a `data` key the CLI stops applying leaves and a
`stringData` one never does; `REDIS_URL` and an autoscaler env key leave
when a deploy stops sending them, and `REDIS_PASSWORD` stays after `remove
redis`; the app Secret's
resourceVersion moves when a key only leaves and stays on an unchanged
deploy; the restore marker survives a deploy when a patch set it, when the
patch cleared it, and when `deploy -restore` applied it and the patch then
cleared it), `tests/unit/deploy/secret-writer-census.test.ts` (one renderer,
and no `stringData:` manifest line in `src/`),
`tests/unit/deploy/secret-manifest.test.ts` (the bytes),
`tests/integration/cli/remove/remove.test.ts` (`remove redis`, then the
render has no `REDIS_URL`).

#### 2026-12-02: `.env` is what ships, in every mode (#679)

A k8s deploy takes the app's keys and the infra passwords from the project's
`.env`, the file compose's bundle always shipped, through one read both modes
share (`readShippedEnv` / `readShippedEnvText`, `src/lib/project.js`). The
app and infra Secrets, Grafana's admin Secret, the issuer pick
(`ACME_CA_SERVER`), the k3s-apply gate's digest and the replication password
(both HA tiers) all moved from `.env.local`. `.env.local` is this machine:
local dev reads it and the operator's own credentials live there. A k8s
deploy no longer needs one, and `create` writes a header into each file that
says which is which.

**Why:** compose built the app's env from `.env` and k8s built it from
`.env.local`. Every command writes an app key to both, so the two agreed
until someone edited one by hand, and then one project deployed two values:
a test Stripe key pasted into `.env.local` for local dev went to a k8s
production and not to a compose one, and an edit to `.env` alone reached
compose and never k8s. The deploy's warning ("the deployed app will NOT see
them") described compose only and was false on k8s. compose-ha gave the
replication user the `.env.local` password and the db container the `.env`
one.

**Do not undo:**
- Do not read `.env.local` in a deploy for anything a server or a cluster
  receives. It holds provider tokens, the state passphrase and every other
  environment's storage key, and the rule that none of them ships rests on
  the file never being a deploy's source.
- Do not layer the two files (`.env.local` over `.env`) for what ships.
  That is the app's local dev order, and it sends every local override to
  production.
- A missing `.env`, or one that lacks a key the deploy needs, stops the
  deploy: in the preflight before anything is provisioned, and again in
  `loadShippedEnv`, the one door to the Secret apply. One list for every mode
  (`findMissingRequiredEnv`): compose's `${KEY:?}` markers plus
  `DEPLOY_REQUIRED_ENV` (`APP_DB_PASSWORD`, `BETTER_AUTH_SECRET`,
  `DB_PASSWORD`, `REPL_PASSWORD`), which `create` writes for every project.
  Do not turn either into a warning or an empty map: the Secrets are applied
  whole, so a key the file lacks leaves a live cluster, and without
  `DB_PASSWORD` the database does not come back from its next restart.
- `findEnvDrift` warns one way only and skips a key both files set
  differently. Under this rule that is right in every mode: the `.env.local`
  value is a local override.
- Operator credentials still come from the shell or `.env.local`
  (`readOperatorVar`, `bootstrapOperatorEnv`). None was ever read out of the
  map this change moved.

A k8s project that hand-edited a deployed value in `.env.local` only copies
that line to `.env`; the deploy's warning names the key.

**Guard:** `tests/unit/deploy/env-required-preflight.test.ts` (one list for
every mode, held to every required `secretKeyRef` of `carbon/k8s/base` that
comes from `.env`, and `create` writes each one),
`tests/unit/deploy/k8s-reads-shipped-env.test.ts` (`loadShippedEnv` refuses a
`.env` that lacks one; the two files held apart: an app key, an infra password, the issuer, the replication
password, the gate's digest; a project with no `.env.local`; a census that no
file under `src/lib/deploy/k8s/` opens `.env.local`),
`tests/unit/lib/shared-helper-consumers.test.ts` (one reader, both modes),
`tests/integration/cli/remove/remove.test.ts` (a created project renders the
same Secrets with `.env.local` deleted).

#### 2026-12-02: The five provider classes say each shared thing once (#680)

A refactor: no provider sends or answers anything it did not before. The tag
encoding is written once in `tag-labels.js` (`plainTag`, `encodeTags`), and
Linode passes its capped encoder to the same walk. The cloud-init budget
(600 s) and the firewall port sets are declared once in `base.js`.
`conventionalStandbyRegion` is one base method over each provider's
`STANDBY_PAIRS` and `STANDBY_LAST_RESORT`. `listNetworks` and
`listLoadBalancers` are base methods on Hetzner, DigitalOcean and Linode.
Hetzner's page walks go through one private wrapper, the object storage
modules no longer re-export the bucket name helpers, `getProvider` is built
on `getProviderClass`, and `providers/index.js` uses `isK8sTier` from the
tier registry.

**Why:** a similarity survey found the same lines in four or five provider
files: the tag expression four times, the 600 s budget five times beside a
stale 180 s default, the port sets five times, the standby walk five times.
A value written five times gets changed in four. `src` is 210 lines shorter.

**Do not undo:**

- A tag is how destroy, the sweeps and the autoscaler recognise a resource
  as ours. A tag that differs from the recording by one byte is a tag no
  live resource carries, and those resources keep billing. Never edit
  `tests/unit/fixtures/tag-encoding-corpus.json` to make a change pass.
- `WG_PORT` in `base.js` is declared there and held equal to
  `deploy/wireguard.js` by a test. Importing it would put `ssh.js`,
  `command.js` and the `which` package on the path the autoscaler loads at
  start. Its image installs five packages, `which` is not one, and the
  autoscaler would stop at `ERR_MODULE_NOT_FOUND`.
- Scaleway's port sets are built with `Number` from the shared ones. Its API
  lists and takes ports as numbers, and a set of strings would stop
  recognising the operator's rules on 22 and 6443.
- Vultr's and Scaleway's `listNetworks` and `listLoadBalancers` stay their
  own. They answer `[]` once any read came back with an HTTP error, where
  the base answers the pages already read. Making the five agree changes
  what destroy and the autoscaler see after a failed read, and is its own
  decision.

**Guard:** in `tests/unit/providers/`: `tag-encoding-corpus.test.ts` (408
key and value pairs per provider, recorded from the code before the move),
`provider-constants.test.ts`, `conventional-standby-region.test.ts` (every
region of every provider), `list-networks-load-balancers.test.ts` and
`hetzner-page-walks.test.ts`. `tests/unit/autoscaler/image-ref.test.ts`
checks that every package the autoscaler loads at start is installed in its
image.

#### 2026-12-02: The project's state is copied to its state bucket (#683)

Once a deploy has created the state bucket, `.vibecarbon/state.json` is also
kept there as `vibecarbon/<project>/state.json`, and `.vibecarbon.json`
records where under `stateStore`. Commands that work on deployed environments
read the copy when they start and send their changes when they end
(`syncsState` in the command registry). On a machine with no state file, a
command stops when the copy cannot be read or the bucket holds none.
`destroy -purge` of the last environment deletes the copy and the pointer, and
`destroy` with no environments left looks for leftover stacks in the pointer's
bucket (it read `projectConfig.s3Config`, which nothing writes), and says the
bucket could not be checked when its listing could not be read.

A journal (the failover in flight, the write fence, the scale cutover, a
server replacement) is written to the state file on this machine at once and
reaches the bucket with the command's end sync, so a second machine sees it
only after that. A failover, a scale and a deploy never need the copy once
this machine has the state file.

**Why:** with state out of git, a second machine had no environments, and a
lost laptop took the safety journals with it. A clone with the credentials
and no `.vibecarbon/` folder also passed the deploy key check as a first
deploy and made a new key, which on DigitalOcean replaces the server and its
database.

**Do not undo:** do not send from inside `updateProjectConfig` (it is
synchronous under a lock), do not add a retry around these calls (one
attempt, 10 s, and the next command sends what is left), and do not let
either side overwrite the other when both changed: the operator chooses. The
bucket is never created or probed for this; the first write happens only
after the deploy's own bucket check returned. Do not let a command go on when
`stateStore` is set, this machine has no state file and the copy could not be
had: that is the clone above. Deploy keys and kubeconfigs are never copied.
Do not make a failover or a scale wait on the bucket before a guarded step: a
version that refused the step when its journal could not be sent was written
and taken out before this merged. The bucket may sit in the region that is
down, and the round trips fell inside the time writes are off.

**Guard:** `tests/unit/lib/state-copy.test.ts`,
`tests/unit/cli/command-registry.test.ts`,
`tests/unit/deploy/deploy-key-on-a-clone.test.ts`,
`tests/unit/deploy/state-copy-first-deploy.test.ts`,
`tests/unit/destroy/state-copy-removal.test.ts`,
`tests/unit/destroy/orphan-gate.test.ts`,
`tests/integration/cli/_global/state-copy.test.ts`, the e2e check
`checkStateCopy`.

#### 2026-12-02: Compose starts at 2 GB; the observability add-on keeps 4 GB

A compose or compose-ha server defaults to the cheapest type with 2 GB of RAM.
A project with `services.observability` on keeps the 4 GB floor
(`composeFloor` in `src/lib/sizing.js`, passed as `minRamGb` by the deploy
wizard and `scale`). k8s floors are unchanged.

**Why:** the 2x rule from #242 on newer measurements
(`tests/results/e2e.db`, `memory_used_mb`). Compose without add-ons peaked at
782 MB (Hetzner, 2026-11-17), so 1.56 GB, the 2 GB tier. With observability,
compose peaked at 1,223 MB and compose-ha at 1,303 MB per node (all
providers, 2026-11-12/13), so 2.6 GB, the 4 GB tier. Since #194 the stack has
far fewer containers, and the app image is built on the operator's machine,
so the server needs no build memory.

**Do not undo:** recorded types still win: an environment deployed on 4 GB
stays there, and `scale` keeps its recorded type. The 2 GB types are 1 vCPU
on DigitalOcean, Vultr and Linode; compose peaked at 46% of 2 vCPU.

**Guard:** `tests/unit/lib/sizing.test.ts` (composeFloor),
`tests/unit/providers/role-candidates-census.test.ts`.

#### 2026-12-03: Every price is read live, cached per user, or marked est

Each provider has two price members: `fetchPrices`, every price its APIs
state as price records (`{item, amount, currency, unit, location, source,
url, checked}`), and `DOC_PRICES`, the few no API states. One resolver,
`priceOf` (src/lib/sizing.js), answers live record, then the per-user cache
of the last live read (`~/.vibecarbon/prices/<provider>.json`,
src/lib/price-cache.js), then the documented price. The wizard and
`scripts/cost-grid.js` print `est` after any total with a price that is not
from this run's live read. `IPV4_MONTHLY`, the Hetzner floating IP and
volume fallbacks and the cost grid's `BILLING_EXTRAS` table are gone.

**Why:** a hard-coded price goes stale with nobody seeing it, and a
fallback that silently stood in for a failed read printed an old price as
if it were today's. The documented
prices are exactly the ones no API states (2026-12-03): Scaleway's flexible
IPv4 (not in its product catalog), Hetzner object storage (not in
/v1/pricing), DigitalOcean volumes and Spaces, and Vultr block storage. IPv4
on DigitalOcean, Vultr and Linode is in the server price: an `included`
record, a billing fact, never an estimate.

**Do not undo:** do not add a price constant for something an API states,
even as a fallback: a failed read falls back to the cache and says `est`.
Do not use a record in another currency than the account's (a Hetzner EUR
account must never see a USD price). Do not let a cached price decide which
type is picked: offline the picks keep declared order, for stock
reliability, and the cache only labels them.

**Guard:** `tests/unit/providers/provider-contract.test.ts` (each
provider's DOC_PRICES is exactly its documented set),
`tests/unit/lib/sizing.test.ts` (priceOf),
`tests/unit/lib/price-cache.test.ts`,
`tests/unit/providers/fetch-prices.test.ts`.

#### 2026-12-04: A probe waits for a slow boot and never starts an interpreter (#727)

Every Kubernetes workload boots behind a startup probe that waits at least
120 s (the app had 5 s), and every compose healthcheck counts no failure in
its first 120 s (300 s for Grafana, n8n and Metabase, which migrate before
they answer). The carbon-autoscaler's probes are `httpGet` on a loopback
health port its server now serves (`127.0.0.1:8087`, `/healthz` and
`/readyz`, image 0.1.8). `healthcheck.js`, the gRPC Health service and the
image's `HEALTHCHECK` are gone.

**Why:** scaleway/k8s-ha, run 47266814350. After a failover the promoted
master (3 shared vCPU) ran at load 5. The app needed 9 s and more to listen
against its 5 s budget, so the kubelet killed it 7 times in 8 minutes, each
kill another cold boot. The autoscaler's probes were `exec node
src/autoscaler/healthcheck.js`: a Node process per attempt, inside the
sidecar's 200m CPU limit, every 2 s during startup. The probe timed out 25
times at 15 s while the server was listening. The failover took 9m23s
against 2.5 to 3.7 minutes on the other providers, and `status` then found
the app in CrashLoopBackOff. The same exec probe had crash-looped a
DigitalOcean master before, and the fix then was a longer timeout.

**Do not undo:** do not shorten a startup budget to fail fast. A process
that crashes exits and restarts at once whatever the budget says; the budget
only bounds a boot that hangs. Do not probe by `exec` of node, a shell or
any other interpreter. Do not bind the autoscaler's ports beyond loopback to
use a `grpc` probe: its gRPC port has no authentication.

**Guard:** `tests/unit/k8s/startup-probe-census.test.ts` (every manifest,
compose file and Dockerfile), `tests/unit/template/addon-first-boot.test.ts`,
`tests/unit/autoscaler/manifest.test.ts` and
`tests/unit/autoscaler/service-roundtrip.test.ts` (the health port).

#### 2026-12-04: A master builds its pod template changes into the manifest it applies (#728)

Every change a master makes to an upstream CSI pod template is now a kustomize patch built into the fetched manifest before its one `kubectl apply` (`csi_patch` in `carbon/cloud-init/k3s/_csi-image-mirror.sh`, with the script's `CSI_PATCHES`): Vultr's preferred anti-affinity on `csi-vultr-controller` and the universal toleration on `csi-vultr-node`, DigitalOcean's toleration on `csi-do-node`, and Hetzner's `HCLOUD_VOLUME_EXTRA_LABELS` on `hcloud-csi-controller`. No boot script patches or sets anything on a workload after an apply. A build that fails stops the boot before anything is applied, and the Vultr install also stops if the built manifest still carries the required term. DigitalOcean's driver install now stops the boot when its three tries run out, as the Linode, Vultr and Scaleway installs do; before, only its toleration patch did.

**Why:** vultr/k8s-ha failed `verify-status` with "standby: kube-system 6/7" and `csi-vultr-controller-1` Pending for good (run 47266814350), the failure #651 was meant to end. #651 relaxed the rule with a `kubectl patch` after the apply. By then pod 0 existed with upstream's required term. The scheduler holds a new pod to an existing pod's required anti-affinity ("didn't satisfy existing pods anti-affinity rules"), so pod 1, made from the patched template, could not share the standby's one schedulable node, and an OrderedReady StatefulSet never remakes pod 0 while pod 1 is not Ready. The earlier Docker test passed because it started both replicas at once and deleted every pod after the patch, which no master does. The toleration patches and the `set env` were the same shape with a milder cost: a DaemonSet or Deployment rolls its pods, so they could not deadlock, but each rolled a workload during boot, and the `set env` only warned when it failed, which leaves volumes with no project label.

**Compatibility note:** a cluster built before this keeps its cloud-init install. An existing Vultr cluster with one schedulable node whose second controller replica is Pending needs `kubectl -n kube-system delete pod csi-vultr-controller-0` once, after the #651 patch is on the StatefulSet: pod 0 comes back from the patched template and pod 1 can then share its node.

**Do not undo:** do not move a pod template change back to a `kubectl patch`, `kubectl set` or a rollout restart after the apply, on any provider. A pod made between the apply and the patch keeps the old value, and whether its controller ever replaces it depends on the kind. Do not apply the fetched manifest when the build fails.

**Guard:** `tests/unit/deploy/boot-no-post-apply-patch-census.test.ts` (walks every script in `carbon/cloud-init/k3s/` for an in-place kubectl line, and runs each master's install steps against a recording kubectl), `tests/unit/deploy/kube-system-placement-census.test.ts`, `tests/unit/providers/vultr-k8s-user-data.test.ts`, and `tests/integration/docker/kube-system-placement.test.ts`, which builds each manifest with a real kustomize, places it with a real k3s scheduler as a StatefulSet orders its pods, and keeps the retired order as a case that must deadlock.

#### 2026-12-04: systemd-networkd owns the Hetzner Floating IP (#729)

A Hetzner k8s master binds its Floating IP, the address the domain points
at, through a networkd drop-in for the unit that configures eth0
(`/etc/systemd/network/10-netplan-eth0.network.d/10-floating-ip.conf`, then
`networkctl reload`), and fails its boot if the address is not on eth0
afterwards. The bare `ip addr add` and `floating-ip.service`, the loop that
re-added the address every 30 s, are gone
(`carbon/cloud-init/k3s/_hetzner-floating-ip.sh`).

**Why:** hetzner/k8s failed `update` in run 47266814350 with 30.008 s of
public downtime against a plan of 0 s, and no server had restarted.
systemd-networkd removes every address it did not configure from a link it
manages when it restarts, and a restart is routine: after
`unattended-upgrade` installs a libc or systemd update, needrestart
re-executes systemd and restarts its services. On a kept rig (2026-12-04)
networkd restarted at 14:20:03.6, the kernel logged
`Deleted 2: eth0 inet <floating ip>/32` at 14:20:04.4, a 1 s outside probe
timed out from 14:20:05 to 14:20:11, and the loop re-added the address at
14:20:14; in CI the same event cost 30 s. Every node stayed Ready. An address
from the drop-in stayed through two networkd restarts, a `netplan apply` and
a reboot with no probe lost.

**Do not undo:** do not bind a public address with `ip addr add` on a link
networkd manages, and do not bring back a loop that re-adds one: the loop
only turns an outage into a shorter one. Do
not move the address into a second netplan file: one that redefines
`ethernets.eth0` can drop the primary address, and netplan and cloud-init
never rewrite a networkd drop-in. The private-NIC guard
(`_private-net-guard.sh`) is a different case and stays: that address has an
owner, hc-utils' DHCP client, a networkd restart did not remove it on the
same rig, and the guard covers that client losing its lease.

**Guard:** `tests/unit/deploy/hand-added-address-census.test.ts` (every
hand-added address or route in the boot scripts and `src/` is listed with
its owner; no master binds one by hand),
`tests/integration/docker/floating-ip-networkd.test.ts` (on a real
systemd-networkd 259: a hand-added address goes at a restart, the boot
block's address stays, and the block fails the boot when eth0 has no unit or
the address never appears).

#### 2026-12-04: The e2e harness reaches servers through the CLI's ssh runner (#731)

Every ssh call the e2e harness makes (the checks, the resource metrics, the
failure diagnostics, verify-autoscale's kubectl) goes through `sshOutput` or
`sshExecOnce` in `tests/e2e/utils/ssh.ts`, which call the CLI's own `sshRun`
(`src/lib/ssh.js`). The harness no longer spawns ssh: its own option list
(`e2eSshOpts`), its six spawn sites, and the two retry ladders with their
classifier in `tests/e2e/checks/replication.ts` and
`tests/e2e/checks/pilot-light.ts` are gone, and the `ssh-transport-blips`
class in `docs/mitigations.yml` dropped from seven sites to five. A caller
that polls on its own bound, or only collects diagnostics, passes
`ONE_ATTEMPT`.

The failure bundle grew in the same change. A failed `update` step collects,
from every node of every mode and provider, the newest of
`/var/log/apt/history.log` and `/var/log/dpkg.log`, the load and pressure
averages, and the system journal since the step began; on compose and
compose-ha also `docker compose ps` and the Traefik and app logs for the same
window (`collectUpdateDiagnostics` in `tests/e2e/utils/host-diagnostics.ts`).
Every k8s failure bundle now carries what sshd logged since boot.

`runCommandAsync` (`src/lib/command.js`) now listens for an error on the
stdin it writes. A child that exits before it has read its input fails with
its own exit status; before, the write's EPIPE was an uncaught exception
that ended the CLI. The move surfaced it: the harness's ssh calls end their
stdin, and a unit run on a loaded machine ended on the EPIPE of a stand-in
ssh that exits at once.

**Why:** two failures of CI run 47266814350. On vultr/k8s, `scale` passed and
two seconds later verify-scale's WAL probe failed with "Connection timed out
during banner exchange" on the resized master; the failure bundle, which
already used `sshRun`, reached the same server one second after that. The
harness had its own ssh, a new connection per call with one attempt, so it
read an sshd that had not started answering as a verdict, where the CLI's
next command on that server would have gone through. `scale` itself was
right: its k8s tail proves the API, the node Leases, the CSI rollout and the
pods through the kubeconfig and never needs ssh. Why the banner took over
10 s a minute after boot is not known; the sshd journal section is there to
name it. On digitalocean/compose-ha the harness sign-in stalled in its TLS
handshake right after `update` returned, although `update` had waited for the
app, every compose healthcheck and a fresh verified HTTPS answer on the
domain. That cause is not known either, and the bundle held neither the load
nor the app's log, so the fix there is evidence, not a wait.

**Do not undo:** do not spawn ssh, scp or rsync from `tests/e2e`, and do not
give the harness an ssh option list or a retry of its own: two ssh behaviors
is how a scenario fails where a customer's command passes. Do not add a retry
around the sign-in in `tests/e2e/checks/host-restart.ts`; read the update
sections of the next failure first. A harness call that now passes on the
runner's second attempt logs `[ssh] transport failure`; that line is the
banner stall still happening, not proof that it is understood.

**Guard:** `tests/unit/e2e/harness-ssh-census.test.ts` (no spawn, no own
options), `tests/unit/e2e/harness-ssh-first-call-after-restart.test.ts` (the
WAL probe through the real runner), `tests/unit/e2e/checks-ssh-exec.test.ts`
(each check's call), `tests/unit/e2e/host-diagnostics.test.ts` (the update
sections, their bounds and redaction),
`tests/unit/lib/command-stdin-epipe.test.ts`.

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
