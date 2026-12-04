# 2026-12-02: The compatibility bridges for what an older CLI made are removed (#677)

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
