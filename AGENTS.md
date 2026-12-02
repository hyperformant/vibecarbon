# AGENTS.md

Guidance for AI coding agents working on this repository.

> **Security rules are not optional.** Read [`docs/security.md`](./docs/security.md) before writing or modifying any code that runs a subprocess, touches a credential, renders a template placeholder, or gates a destructive operation. `pnpm lint` enforces the mechanical subset via `scripts/check-shell-safety.js`.

## Project Overview

Vibecarbon is a CLI tool, MIT licensed, that generates production-ready software applications with Hono + Vite + React 19 on its own Postgres 17 (Better Auth for sign-in, Drizzle for data, Traefik at the edge; extras such as observability and Redis arrive through `vibecarbon add`). The repository contains:

1. **CLI tools** (`src/`): `cli.js` (entry point) + command modules (`next.js`, `create.js`, `up.js`, `down.js`, `status.js`, `reset.js`, `add.js`, `remove.js`, `configure.js`, `upgrade.js`, `telemetry.js`, `deploy.js`, `destroy.js`, `backup.js`, `restore.js`, `failover.js`, `scale.js`, `update.js`, `shell.js`, `diagnose.js`, `console.js`, `access.js`)
2. **Template directory** (`carbon/`): The complete template that gets copied and configured when users run `vibecarbon create`
3. **Test suite** (`tests/`): Comprehensive Vitest test suite

### CLI Commands

The block below is generated from each command's `SPEC` by `pnpm docs:cli`. Don't edit inside the markers.

<!-- BEGIN GENERATED: commands -->
```bash
vibecarbon ?  /  vibecarbon next  # Tell me what to do next, and offer to run it
vibecarbon create <project-name>  # Create a new Vibecarbon project
vibecarbon up                     # Start the local development environment
vibecarbon down                   # Stop the local development environment
vibecarbon down -orphans          # Remove local stacks whose project folder is gone or moved
vibecarbon status [env]           # Show project and deployment status
vibecarbon reset                  # Reset the local environment (removes all data)
vibecarbon add [feature]          # Add features (observability, redis)
vibecarbon remove [feature]       # Remove features from a project
vibecarbon configure              # Configure external services and settings: billing, OAuth, SMTP, CI/CD, globalization, and more
vibecarbon upgrade                # Upgrade infrastructure files to the latest template
vibecarbon telemetry [on|off]     # Control anonymous usage analytics (status by default)
vibecarbon deploy [env]           # Deploy an environment (interactive picker for mode and region)
vibecarbon destroy [env]          # Tear down a cloud environment
vibecarbon backup [env]           # Create or list database backups
vibecarbon restore [env]          # Restore the database from a backup
vibecarbon failover [env]         # Initiate failover to the standby region
vibecarbon scale [env]            # Scale worker nodes and instance sizes
vibecarbon update [env]           # Install system updates and restart servers when needed
vibecarbon shell [env]            # Open an interactive bash with KUBECONFIG and cloud credentials exported
vibecarbon diagnose [env]         # Dump cluster state (nodes, pods, Flux, network) to ~/.vibecarbon/diag-*
vibecarbon console <node>         # Open Hetzner's web VNC console for a node
vibecarbon access [subcommand]    # Manage the SSH and k8s-API operator-CIDR allowlist
```
<!-- END GENERATED: commands -->

### `destroy` exit codes

Teardown is best-effort per resource (one class failing never aborts the rest),
so the exit code (not the absence of red text) is the verdict. Every failed
delete, gated survivor, incomplete provider listing and thrown step is tallied
in a leak ledger (`src/lib/destroy/leak-ledger.js`) and printed as a leak report
at the end: one line per surviving resource (`LEAK` / `UNVERIFIED` / `FOREIGN` /
`AT-RISK`, class, identity, why it survived), then a summary count. A clean
destroy prints a one-line all-clear.

On the k8s tiers a failed `pulumi destroy` is written to the ledger only after
the sweeps that follow it. A stack whose destroy ran and left resources, and
that the sweeps then removed something of, gets that destroy exactly once more
(`settleFailedStackDestroys` in `src/destroy.js`), which removes the stack's
state when they removed what blocked it. It is one pass, gated on that change,
never a loop or a wait, and never run for a stack nothing was removed of or
one another run holds.

One survival is sanctioned and deliberately OUTSIDE the ledger: the dedicated
Pulumi state bucket is KEPT on destroy (announced in its own step line, deleted
only with `-purge`). Recreating a just-deleted same-name bucket is how acked
state writes were lost on 2026-08-07, and a warm bucket is what a redeploy
resumes against; a kept-by-design bucket is neither a leak, unverified,
foreign, nor a predicted leak, so it takes none of those labels. The kept
name is recorded as project-level `retainedStateBucket` in `.vibecarbon.json`
(it also covers a state bucket derived under an older name, so the next
deploy never derives a fresh bucket and orphans the kept one);
`resolveStateBucketName` reads it after the operator pin and before
derivation. The app uploads bucket is separate: one per environment
(`deriveEnvAppBucketName`, read only through `resolveEnvStorage`), kept on
plain destroy and deleted by `-purge`. Backups are one bucket per project and
storage region (`<project>-<salt>-backups` for the first region,
`<project>-<salt>-<region>-backups` after), chosen only by
`chooseBackupsBucket`, read only through `backupsTargetOf` and reached only
through `backupStorageConfig`, at its own region and endpoint
(`src/lib/backups-bucket.js`); destroy keeps it, `-purge` deletes it with its
last holder. The derived state bucket is project-level, so `-purge` deletes it
only with the last live environment, then clears the record and rotates
`stateBucketGeneration` so the next deploy derives a fresh name instead of
recreating the deleted one. A destroy that keeps the environment's entry
(`entryKeptReason`: an unverified Pulumi destroy, or a leak or unverified line
a re-run of `vibecarbon destroy <env>` can still find and remove, per the class
table `ENTRY_KEEP_BY_CLASS` in `src/destroy.js`) keeps the state bucket too,
`-purge` or not, because the retry opens its stacks there, and on the compose
tiers it keeps the Pulumi stack state, which is removed exactly when the entry
is. Under `-purge` it keeps the app bucket and the environment's backups as
well: a kept entry is a live environment, and another environment's fenced
deploy stops on a live record whose bucket is gone. Its kept lines name the
`-purge` rerun, and that clean `-purge` deletes them. Every line destroy prints
that names a rerun spells it through `retryDestroyCommand`
(`src/lib/destroy/retry-command.js`), which carries `-purge` exactly when the
destroy had it: a plain rerun would move the entry and strand the kept buckets
(census: `retry-command-census.test.ts`). A bucket a destroy keeps after it
moves the entry is out of reach of every destroy, since `destroy <env>` then
stops at "not found", so its line never says "with -purge". It names what
still works: the console and a redeploy for the app bucket, a `-purge` of the
project's last environment for the state bucket (`keptAppBucketNext`,
`keptStateBucketNext`). The census fails on that spelling too. A line a re-run cannot act on
(a DNS record, a health check, a bucket) keeps neither, and its hint names the
by-hand step. destroy also records the environment's
identity (provider, domain, DNS, backup bucket, region, server types — see
`lib/env-identity.js`) under `destroyedEnvironments.<env>`; `deploy` seeds a
same-named environment from it (without its backups record after a `-purge`,
which left it no backups to keep) and clears it once the env is live. A sibling
key, not a stub in `environments`: every other command treats presence there
as "deployed".

| Code | Meaning | Scripted caller should |
| --- | --- | --- |
| `0` | Clean: everything confirmed deleted (or already absent), every listing read in full. `FOREIGN` (proven not ours) and `AT-RISK` (config predicts a leak) lines are reported here without failing. | proceed |
| `1` | The destroy could not run: bad flags, no API token, no such environment, cancelled, unhandled throw. **Nothing was torn down.** | treat as a hard failure |
| `2` | The teardown ran to completion but **leaked**, or could not verify a class. Resources may still be billing. | report what leaked (the report lines are greppable: `isLeakReportLine`) |

`FOREIGN` is exit-neutral on purpose: a `pvc-*` volume absent from a complete
capture of this environment's own PersistentVolumes belongs to someone else
(a parallel rig), and failing our build for a disk we are forbidden to delete
would make the signal unreadable.

## Project History

[`docs/history.md`](./docs/history.md) is the record of why the project is shaped the way it is: design and architecture decisions, features added and removed, and the incidents behind them. This file holds the rules; that one holds the reasons.

- **Before reversing or "simplifying" something that looks odd**, search `docs/history.md` for it. Many entries end with a **Do not undo** line.
- **When a change makes a design decision, adds or removes a feature, or fixes an incident someone could reintroduce**, add an entry in the same pull request, in the format at the top of that file. A routine fix needs none.
- **Implementation plans are working documents.** Keep one only while its feature is in flight; when it ships, its decision goes into `docs/history.md` and the plan is deleted.

## Testing

4 tiers: `unit`, `integration`, `loadtest`, `e2e`. See `docs/tests.md`, including its **guard decision procedure** (given a change, which guard class must accompany it) and the **parity rule**: a bugfix on one provider/tier/path must prove every sibling surface is fixed or genuinely unaffected.

```bash
pnpm test                    # All non-e2e tiers
pnpm test:unit               # Unit (pure, in-process; ~3.5min)
pnpm test:integration        # Integration (spawns CLI, fixtures, cloud stubbed; ~5min)
pnpm test:cli                # Subset: per-command flag matrix in tests/integration/cli/
pnpm test:template           # Subset: generated-project lint/build
pnpm test:docker             # Subset: docker compose smoke (requires DOCKER_INTEGRATION=true)
pnpm test:e2e:batch -- --provider hetzner   # Real-infra matrix (~3hr, REAL_INFRA=true). --provider is REQUIRED: no provider is a default
pnpm test:e2e:expanded # E2E + VPS autoscaling end-to-end (adds ~25min)
pnpm test:coverage           # Run tests with coverage report
```

## Mitigation Policy

**One mitigation per root-cause class, with proof of RCA.** A "mitigation" is any retry
ladder, backoff loop, error-string classifier, watchdog, or tolerance branch. Every
mitigation site is registered in `docs/mitigations.yml` under a root-cause class with an
explicit attribution, enforced by `tests/unit/lib/mitigation-attribution-census.test.ts`:

- Attributing a failure to an external cause requires **hard evidence** (run id, request
  id, upstream issue, URL, or commit). Error text, timing adjacency, and
  "stopped-after-retry" are hypotheses, not proof. An asserted attribution must carry a
  proof-debt spec naming the discriminating experiment
  (`docs/attribution-ledger.md`).
- A **second mitigation for the same class is prohibited until a root-cause change has
  landed** and measurement shows the residual. Classes are frozen at their audited size;
  do not bump `frozenSites` to admit another layer: land the root fix.
- Failures whose trigger is **ours** (our load, concurrency, ordering, or leak residue)
  are never eligible for e2e flake auto-retry.
- **Our own bugs get root fixes, never retries** (2026-08-16, census rule R7): a class
  attributed `ours` may not carry mitigation sites at all. Ladders and retries are not
  solutions. An absorber that fires silently hides the regression it should be
  surfacing. An `ours` entry exists only while its root fix is being built (`rootFix:
  "open: <spec>"`); landing the fix DELETES the sites and then the class. New mitigation
  machinery is only admissible for an externally-caused failure with the evidence rules
  above.

Why this policy exists is in [docs/history.md](./docs/history.md#standing-principles).

## Node Version

`.nvmrc` (repo root) is the single source of truth. It holds a bare major
(`24`), which nvm, fnm, asdf and `actions/setup-node` all resolve to the newest
release on that line, so CI picks up patch releases without a commit.

**To upgrade the Node line:**

```bash
echo 26 > .nvmrc      # 1. edit the ONE file
pnpm node:sync        # 2. propagate to everything that can't read it
pnpm install          # 3. refresh lockfiles (engines changed)
pnpm test:unit        # 4. the guard proves nothing was missed
```

`pnpm node:sync` rewrites the sites that can't read a file at evaluation time:
`.node-version`, `carbon/.nvmrc`, the single `ARG NODE_IMAGE=` line in each
Dockerfile, the template's esbuild `--target`, `engines.node` in both
`package.json` files, and the one sanctioned workflow literal (below).
Otherwise GitHub Actions needs no rewriting: every workflow reads `.nvmrc`
natively via `node-version-file:`. Never re-pin a literal `node-version:` in a
workflow; the guard rejects it everywhere except that one job.

**The one sanctioned literal: the `engines-min` CI leg.** `.nvmrc` holds a bare
major, so every CI job floats on the newest release of the line, which left
the advertised floor (`engines.node`) executed by nothing. `test.yml`'s
`engines-min` job runs unit + integration on *exactly* that floor, so it cannot
read `.nvmrc` by definition. `node:sync` writes its `node-version:` from the
computed floor, the job asserts at runtime that it really got that version
(setup-node does not fail on an unresolvable version: it silently leaves the
runner's default Node in place), and the guard pins the literal two-way to
`engines.node` while still rejecting a literal in any other job.

Two things are deliberately **not** automatic:

- **`engines.node` is computed, not copied.** The floor is the highest minimum
  any declared dependency imposes on the `.nvmrc` major, read from the
  lockfile (currently `>=24.15.0`, bound by `which@7.0.0`). If a dependency doesn't support the new line at all,
  `node:sync` refuses and names it.
- **The alpine suffix on `carbon/Dockerfile`'s base image is hand-managed.**
  `node:24-alpine3.23` must track the `FROM alpine:X` runner stage in the same
  file, because the runner is a bare Alpine that the node binary is COPY'd
  into. A mismatch builds fine and dies at runtime on musl/libstdc++.
  `node:sync` rewrites only the major; moving Alpine is a separate decision.
  Verify any new tag exists on Docker Hub before using it.

`tests/unit/lib/node-version-pins.test.ts` enforces all of the above and fails
on a NEW workflow or Dockerfile that isn't registered in its inventory.
`pnpm node:check` reports drift without writing.

## CLI Architecture

`src/create.js` uses `@clack/prompts` for interactive CLI. It:
1. Parses CLI arguments via the shared spec-driven parser (`-y`, `-pm <npm|pnpm|bun>`, `-admin-email <email>`, `-admin-password <pw>`, `-install`, `-skip-lockfile`)
2. Prompts for admin email and password (required for dashboard access)
3. Generates secure secrets (BETTER_AUTH_SECRET for the app's sessions, the database and replication passwords)
4. Copies template files from `carbon/` directory
5. Replaces placeholders (e.g., `{{PROJECT_NAME}}`, `{{ADMIN_EMAIL}}`)
6. Writes ADMIN_EMAIL/ADMIN_PASSWORD to `.env`/`.env.local`; the app creates the super admin from them at startup, and every deploy waits for `/api/health` to report `adminReady` (`src/lib/deploy/admin-ready.js`)
7. Installs dependencies and initializes git

### CLI conventions

- **Flags are single-dash only** (`-mode k8s`, `-y`); `--long` forms are rejected by the parser. The one exception is a top-level `vibecarbon --version`, which `src/cli.js` answers before any parsing. Only `-h`/`-v`/`-y`/`-l` are single-letter; everything else is spelled out. Every command declares a `SPEC` consumed by `parseFlagsOrExit` (`src/lib/cli/parse-flags.js`), which also renders help and handles `-h`/`-v` uniformly.
- **Interactive-by-default**: a bare command opens prompts; positionals/flags are optional prompt seeds. Off-TTY invocations must pass the flags named by `requireTTYOrFlags`.
- **Exit codes**: `0` success, `1` any failure (usage errors included: there is no exit-2 convention), `130`/`143` on SIGINT/SIGTERM. Fatal errors either `process.exit(1)` after printing context or throw to cli.js's central handler (which prints `Error: <msg>` and exits 1).
- **Error output idioms** (pick by layer): argument/usage errors print `✗ <msg>` to stderr via `parseFlagsOrExit`; mid-flow interactive failures use `p.log.error(...)` (clack gutter); user-initiated cancels use `p.cancel(...)` + exit 0; only cli.js's top-level catch prints the bare `Error:` prefix. Don't hand-roll new variants.
- **Command openers**: `introCommand('<name>')` (`src/lib/cli/intro.js`) prints the banner + `vibecarbon <name> v<VERSION>` intro; env-scoped deploy-side commands resolve their environment through `resolveEnvContext` (`src/lib/cli/env-context.js`).
- **Context-sensitive messages are part of the feature.** When the CLI detects a specific scenario, its message names what happened, why it matters, and the exact command or edit that fixes it. Examples: a missing prerequisite, a conflicting stack, a refused action, or something left behind. Use the existing voice (lowercase hints via `p.log.info`, no em dashes). Unit tests assert the key strings for each scenario. A bare error with no next step is incomplete.
- **Every wait on a provider is bounded.** Server-class Pulumi resources pass `customTimeouts: SERVER_CUSTOM_TIMEOUTS` (15 minutes, evidence in `src/lib/iac/create-timeout.js`), so a host that never finishes a create fails the deploy instead of holding it forever; `upStack` turns that failure into one line naming the provider, resource, location and next steps. `tests/unit/iac/server-create-timeouts-census.test.ts` runs every program in `src/lib/iac/programs/` and fails on a server without the option or a VM class it does not know.
- **Commands and flags document themselves.** A command's `SPEC` (summary, flag descriptions, `featured` for flags worth a README row) is the only place its interface is written. After changing a `SPEC`, run `pnpm docs:cli`. That regenerates the top-level help list, the `cli.mdx` flag tables, the README Commands tables and this file's command block. `tests/unit/docs/cli-docs-generated.test.ts` fails on drift. New command checklist: a `case` in `src/cli.js`, an entry in `src/lib/cli/command-registry.js`, a `## <name>` section in `carbon/content/docs/cli.mdx` with the `flags <name>` marker pair, then `pnpm docs:cli`. Behavior that flags can't express (scenarios, data safety, migrations) still gets hand-written prose in `cli.mdx` outside the generated markers.

## Template Placeholders

When modifying template files in `carbon/`, these placeholders are replaced at generation time:
- `{{PROJECT_NAME}}` - User's project name (machine slug: containers, k8s resources)
- `{{PROJECT_DISPLAY_NAME}}` - Human-facing name (browser titles, PWA manifest, emails, legal copy); defaults to the titleized slug, overridable via `-display-name`
- `{{ADMIN_EMAIL}}` - Admin user email (entered during creation)
- `{{GITHUB_OWNER}}`, `{{SITE_URL}}` - GitOps owner and the app's public origin. `create` bakes the owner as the project name; `configure cicd` and the GitOps deploy point the refs at the real owner and repo through `writeGitHubRefs` and record the pair (`github` in `.vibecarbon.json`)
- `{{DB_PASSWORD}}`, `{{REPL_PASSWORD}}`, `{{ADMIN_PASSWORD}}` - Secret placeholders (the admin password is entered during creation): never substituted into checked-in files; their values go to `.env.local` and deploy patches them in (`SECRET_PLACEHOLDERS` in `src/create.js`)
- Deploy-time placeholders (`{{DOMAIN}}`, `{{DB_IMAGE}}`, `{{WALG_S3_PREFIX_BASE}}`, `{{K8S_STORAGE_CLASS}}`, ...) stay in the scaffold and are filled by `vibecarbon deploy`

**Edits the CLI makes after create** (`src/lib/template-edits.js`): the GitHub owner/repo rewrite above and `add`'s entries in `k8s/base/kustomization.yaml`. A stored checksum is always of the file without them: `upgrade` undoes them before it compares (`restore`) and makes them again on what it writes (`apply`), so it never reads its own edit as the user's. `restore` is null when an edit is missing, so a user who took one out keeps their file. A new post-create edit of a template-tracked file joins `templateEdits`, or the next template move strands that file behind a `.upgrade-new`. A template file a command writes whole after create (the CI workflows) records its checksum when written (`recordInstalledFile`); one installed before that is replaced only when it is byte for byte a shipped version (`src/lib/shipped-workflows.js`, census-checked against git history, append a hash when a workflow changes).

### Localization

Generated projects ship English only. The locale files in
`carbon/src/client/locales/` are the language set (the app globs that
directory rather than reading a list), and `vibecarbon configure globalization`
is what adds or removes one. Before writing a user-facing string in `carbon/`,
read the Localization section of [carbon/AGENTS.md](./carbon/AGENTS.md): it
decides whether the string needs translating, and it always needs to go through
`t()`.

### K8s deploy-time patches (separate from generation-time placeholders)

The `carbon/k8s/base/` kustomization ships with placeholder-looking values that are intentionally NOT replaced at generation time (they need to be valid YAML so kustomize works locally) and are instead overridden via `kubectl patch` / `kubectl set image` in `applyK3sManifests` (`src/lib/deploy/k8s/k3s.js`) before rollout.

Known deploy-time patches:
- `Certificate.spec.dnsNames: [app.example.com]` → real domain (cert-manager refuses ACME orders for IANA-reserved `app.example.com`)
- `Certificate.spec.issuerRef.name: letsencrypt-prod` → `letsencrypt-{prod,staging}` based on `ACME_CA_SERVER` (see `pickIssuerName` in `src/lib/deploy/k8s/k3s.js`); both issuers are HTTP-01 through the Traefik ingress class and the Certificate lists the apex only. **Single-issuer policy:** on a PILOT-STANDBY deploy the issuerRef is redirected to `vibecarbon-standby-selfsigned` instead, with the real issuer stamped in the `vibecarbon.dev/promote-issuer` annotation (both roles carry the annotation); `vibecarbon failover`'s promote step re-points it (see `src/lib/deploy/k8s/acme-issuer-policy.js`)
- cert-manager (upstream manifest) → NOT patched after its apply: the controller flag (a 5m minimum backoff) and the control-plane pin of all three Deployments are kustomize patches RENDERED into the one apply by `src/lib/deploy/renderers/render-cert-manager.mjs`, which only the CLI deploy runs (Flux never applies cert-manager). Every kubectl the deploy accepts renders it, kustomize v4 and v5 alike (`src/lib/runtime-floors.js` has the run that showed it). The upstream args are a plain list, so a post-apply patch fought every re-apply and rolled the controller on each deploy; `tests/unit/deploy/cert-manager-no-post-apply-patch-census.test.ts` refuses one. Before the TLS restore and the Certificate, `awaitCertManagerLeader` waits for the controller's rollout and its `kube-system/cert-manager-controller` lease on a current-ReplicaSet pod (the failover promotion runs the same wait over ssh). Only the renderer may name the upstream `releases/download/.../cert-manager.yaml` (same census)
- `SITE_URL` → NOT patched: it is per environment, so `buildAppSecretData` writes `https://${domain}` into the app Secret (`vibecarbon-app-secrets`), which the app and every add-on that needs it read by key. The shared `vibecarbon-config` ConfigMap has no `SITE_URL`; a project's `k8s/base` that still reads it there is refused (`src/lib/deploy/k8s/site-url-readers.js`)
- `Deployment app.image: ghcr.io/<owner>/<repo>:main` → `<masterPrivateIp>:5000/<project>:<tag>`, the tag `deliverImage` put into the master's registry (set in `applyK3sManifests` step 6, after the delivery is awaited). **Off GitOps only:** on a cluster Flux runs (`readGitOps`), the image is the digest the build workflow pinned on `vibecarbon/deploy`, and step 6 writes only the Secret-versions annotation, under `--field-manager=flux-client-side-apply`
- `StatefulSet db` (`carbon/k8s/base/db/statefulset.yaml`) → NOT patched: its double-brace placeholders (db image, wal-g prefix, S3 endpoint, `K8S_STORAGE_CLASS`, the wal-archive ConfigMap sha) are RENDERED into a temp copy of `k8s/base` by `renderK8sBase` before `kubectl apply -k`, which refuses a copy that still carries one, because a StatefulSet's volumeClaimTemplates are immutable. Flux's base Kustomization drops the object (`$patch: delete`) and only health-checks it. Its db container's command is `sh /usr/local/bin/db-guard.sh` (refuse an interrupted restore, apply the wal-g role intent, finish a pending in-place standby reseed, then exec the image entrypoint). Mounts: `postgres-data` and `vibecarbon-role` (the wal-g role file `/var/lib/vibecarbon/role/walg-role`, never env) as two subPaths of the one `data-db-0` volume, plus the `wal-archive.sh`, `walg-env.sh` and `db-guard.sh` keys of the `vibecarbon-wal-archive` ConfigMap (byte-identical to `carbon/volumes/db/`, parity-tested). The role intent comes from the CLI-owned `vibecarbon-db-role` ConfigMap (`VC_WALG_ROLE_INTENT`, optional), applied by the deploy and the failover, never by Flux. Its second key, `VC_WALG_ROLE_LIVE`, records a deploy's write that read back and is cleared by every intent apply; a deploy whose role both keys name does not exec into the db (`setK8sWalgRole` `recordLive`). A standby reseed never detaches the volume: `reseedStandbyInPlace` stages in the running pod and stops postgres with SIGINT to PID 1 only behind `assertLiveDbGuardSupportsReseed` (census `tests/unit/deploy/db-in-pod-stop-census.test.ts`)
- CSI sidecars (`daemonset/hcloud-csi-node`, `deployment/hcloud-csi-controller` on Hetzner; `daemonset/csi-do-node`, `statefulset/csi-do-controller` on DO; `daemonset/csi-linode-node`, `statefulset/csi-linode-controller` on Linode) → ghcr mirrors. These manifests are **upstream's**, so there is no placeholder in them: each master's cloud-init downloads the pinned manifest and rewrites its `image:` values to the mirrors before applying it (`csi_fetch_mirrored`, `carbon/cloud-init/k3s/_csi-image-mirror.sh`, with pairs from `csiInstallImageRewrites(providerId)` rendered as `${csi_image_rewrites}` by the provider's `getK8sMasterUserData`), so the pods **start** on the mirrors. The install stops (FATAL) when the manifest lacks a ref it rewrites or still names a registry.k8s.io image. Step 0a's `set image` from `csiSidecarSetImagePlan(providerId)` reads the same per-container list, so on a new cluster it computes an empty patch and rolls nothing; it stays to move a cluster built before the rewrite. `tests/unit/deploy/k8s-image-mirrors.test.ts` holds the two to the same refs; `tests/integration/docker/csi-repin-noop.test.ts` shows the no-op on a real k3s.

**Why this category exists:** direct/local mode never pushes to GHCR, so any GHCR-pointed image causes ImagePullBackOff. ACME prod against `app.example.com` returns 403 (IANA-reserved).

### Never pull from `registry.k8s.io`

It is a redirector, not a registry: it routes by client IP to a cloud backend whose GCP leg intermittently **403s datacenter ranges** (Hetzner included). Retries land on the same backend. The two deploys it cost are in [docs/history.md](./docs/history.md#before-the-first-public-commit).

Every such image is mirrored into `ghcr.io/hyperformant/<name>` (flat, upstream's tag, deployed as `name:tag@<upstream's amd64 manifest digest>`) by the `mirror-upstream-images` matrix in `.github/workflows/mirror-images.yml`, which `publish-images.yml` and `version-channel.yml` both call. The set lives in `MIRRORED_IMAGES` (`src/lib/images.js`); `scripts/mirror-matrix.mjs` imports it to build the matrix. `tests/unit/deploy/k8s-image-mirrors.test.ts` fails on any non-comment `registry.k8s.io` reference under `src/`, `carbon/`, `scripts/`, `tests/e2e/`, `.github/workflows/`.

### Core-path Docker Hub images come from the same mirror

Docker Hub rate-limits anonymous pulls per IP, and a fresh cloud server often inherits a spent quota. So the core-path Docker Hub images (traefik on servers, docker-socket-proxy, the DO CSI alpine, registry, socat, alpine/k8s) are `DOCKERHUB_MIRRORS` entries in the same `MIRRORED_IMAGES` set, consumed through the per-image helpers (`traefikImageRef()`, `socatImageRef()`, ...), and from compose and k8s files through the version set's env vars and tokens. k3s's own system images (`K3S_SYSTEM_IMAGE_MIRRORS`) reach the mirror through `--system-default-registry` set to a never-resolving alias (`K3S_SYSTEM_REGISTRY`) and a containerd mirror for that alias only, with rewrites onto ghcr (`carbon/cloud-init/k3s/_k3s-system-image-mirror.yaml`, included into every role's `registries.yaml`). **Never add a `docker.io` (or other public registry) mirror whose endpoint is another public registry**: every pull would be tried there under the same org/name first (namespace confusion); the census refuses it. `tests/unit/deploy/core-images-from-mirror-census.test.ts` walks compose, k8s base, cloud-init and `src/` and fails on any core-path Docker Hub ref. Add-ons, the `diagnose` probes and `BINFMT_IMAGE` stay on Docker Hub. Local `up` keeps Docker Hub's multi-arch traefik in `docker-compose.yml`; `docker-compose.prod.yml` swaps in the mirror on servers. Dependabot cannot see mirror refs: bump `{tag, digest, index}` by hand (the weekly `mirror-upstream-drift` job lists newer tags). `release.yml` refuses until every mirror ref is anonymously pullable.

**Adding one:** append to `MIRRORED_IMAGES` (or to `CSI_SIDECAR_MIRRORS` / `DOCKERHUB_MIRRORS`, which feed it) with upstream's linux/amd64 `digest` (the `imagetools inspect` one-liner on the `MirroredImage` typedef; the mirror leg fails if upstream's tag stops resolving to it) → merge → dispatch the workflow → **flip the new package public by hand** in the org's package settings (no API exists for container visibility) → verify an anonymous `docker pull` → only then merge code that consumes it. A private package is an ImagePullBackOff on every node.

**Bumping a CSI driver version in `carbon/cloud-init/k3s/*-init.sh`:** re-derive the sidecar tags and digests in `CSI_SIDECAR_MIRRORS` (and any floating container in `csiUpstreamImagePins()`, its `upstream` ref exactly as the manifest spells it) from the new upstream manifest, re-derive `UPSTREAM_CSI_MANIFESTS` in `tests/_shared/csi-install-rewrite.ts`, and update `HETZNER_CSI_VERSION` / `DO_CSI_VERSION` / `LINODE_CSI_VERSION`. The unit guard cross-checks the version in the cloud-init script against those constants and fails the build otherwise; a manifest the install rewrite does not match fails the master's cloud-init.

### Every image ref is pinned by digest

Every image this repo ships (compose, k8s manifests, Helm values, cloud-init, Dockerfiles, workflows, JS constants) is `name:tag@sha256:<multi-arch index digest>`; `tests/unit/deploy/image-digest-census.test.ts` fails on anything else. Its allowlist holds only images this repo or the project builds after merge (the app image, the db image, carbon-autoscaler), each with its reason. Dependabot (`.github/dependabot.yml`) moves the digests in three kinds of PR: one `images` multi-ecosystem PR (Dockerfiles, k8s manifests and compose together, so an image shared by compose and k8s moves in both), plus separate `js-pins` and `db-image` PRs for the bumps that need a hand edit and stay red until they get one. JS-held third-party pins are mirrored in `.github/image-pins/Dockerfile` (never built) so Dependabot sees them; its header lists the constant to update in the same PR. Verify a new tag exists and carries linux/amd64 with `docker buildx imagetools inspect <ref>` (registry metadata only, no pull) and pin the index digest it prints.

**When you add a new resource under `carbon/k8s/base/`:** if it contains an image, hostname, ClusterIssuer name, or owner-scoped value that won't be reachable from a fresh cluster, add a corresponding `kubectl patch` step in `applyK3sManifests`. A third-party image goes into the mirror set (below), never onto nodes by hand. Deployment patches alone don't help if the image isn't reachable.

### The version channel: a patch reaches deploys with no CLI release

`.github/workflows/version-channel.yml` runs daily: it reads upstream, mirrors what is new, smoke-tests it with no cloud spend, and publishes two lists on the `channel` branch: `channel.json`, which releases up to v0.55.2 read, and `lines.json`, which every later release reads. It is the only writer of that branch. A failure at any step leaves both lists as they were and opens one issue. It moves patches only: a new minor or major never moves on its own, it stays out and gets one issue, and it reaches people with the CLI release that bundles it.

- **The rule:** an installed CLI runs only its own lines: for every key, the same major AND the same minor as the version that CLI bundles, at or above the bundled patch (a k3s `+k3sN` revision counts as patch: `v1.37.2+k3s2` is a patch move, `v1.38.0+k3s1` a minor one). So a fix reaches every installed CLI with no release, and a minor never reaches a CLI whose templates were not tested with it.
- **Every released line keeps its patches.** `lines.json` is `{"schema": 2, "sets": [...]}`, one set per line set a release bundles: every release tag whose `src/lib/version-channel.js` fetches `lines.json`, plus `main`. A CLI reads only the set with exactly its keys, on its own major.minor of every key (`setsOnLines`, `src/lib/version-channel.js`); no such set means the bundled copy and one quiet note. `channel.json` stays in the one shape v0.51 to v0.55.2 accept, on the lines of the newest release that reads it, and only patches move in it. The job reads each tag's `src/lib/images.js` as text and never runs it (`readReleases`, `parseRelease`, `scripts/version-channel.mjs`), so nobody keeps a list of lines by hand. It never drops a line, since that would send its CLIs back to their bundled copy, and it refuses to publish unless every release it serves takes its own set whole (`assertPublishable`).
- **The set** is `traefik`, `dockerSocketProxy`, `alpine`, `registry`, `socat`, plus the Kubernetes set `k3s`, `clusterAutoscaler`, `kubectl`, which moves as one (`CHANNEL_IMAGES`, `CHANNEL_KUBERNETES_IMAGES`, `src/lib/images.js`). The constants there are the bundled defaults, the floor, and the minor each key stays on.
- **A deploy** resolves the set once at its start (`resolveDeployImageSet`, `src/lib/version-channel.js`), records it on the environment as `imageSet`, and both sides of an HA pair run it. Later deploys move the images to the current list; an existing cluster keeps its Kubernetes set. Any problem reading the channel means the bundled copy and one quiet note, within 3 s. Every other command that acts on an environment calls `useRecordedImageSet` and never reads the channel.
- **The validator is a security boundary.** That file chooses what runs on customer servers. Every set is `images` and `kubernetes`. A set with exactly this CLI's keys holds each to its own package under `ghcr.io/hyperformant/`, a numeric version and a sha256 digest, and the one on its lines may go no lower than the bundled copy. Anything else, or two sets on its lines, rejects the whole file. A set with other keys or on other lines is not a fault (it is another release's): this CLI never reads it. Add to it, never loosen it. A new key needs no schema change: the release that adds it gets a set of its own.
- **Templates name the set**, never a literal: `{{TRAEFIK_IMAGE}}` and friends in `carbon/k8s/` (`manifestImageValues`, `renderManifestImages`), required env vars in `docker-compose.prod.yml`, written to `.env` by every bundle. `tests/unit/deploy/version-channel-census.test.ts` fails on an image that bypasses it. A Traefik move takes the CRD URL with it (`{{TRAEFIK_VERSION}}`), and Flux never applies the Traefik Deployment, because Flux cannot fill tokens. The GitOps deploy refuses, before it writes anything, a tree whose Flux build (through `k8s/flux/clusters/primary/vibecarbon.yaml`, the cluster file `configure cicd <env>` applies from the operator's machine on every cluster) still carries one (`fluxPlaceholders`, `src/lib/deploy/k8s/unrendered-placeholders.js`), and `upgrade` warns on the same check; each names `upgrade` as the way out only when the shipped cluster file strips the object. Every PersistentVolumeClaim in `k8s/base` is CLI-owned (Flux strips the kind; an add-on claim's storage class is per cluster and immutable), and its token is quoted, or Flux's build of the whole base fails.
- **Left out:** the db image and node-runtime (ours, built from a repo revision), carbon-autoscaler (the same), and CCM, CSI and sidecar versions (their manifests come from upstream URLs, and no runner can smoke-test a cloud driver). A Kubernetes minor waits for a CLI release like any other minor, and that release moves the drivers with it; `scripts/version-channel.mjs` still reads each driver's go.mod and holds back a k3s patch any driver was not built for.

### How the app image reaches servers

The app image is built locally `FROM` the node-runtime base (`NODE_RUNTIME_IMAGE`, `ghcr.io/hyperformant/node-runtime`, published by this repo from `docker/node-runtime/`). The server pulls the base from GHCR at datacenter speed, and `deliverImage` (`src/lib/deploy/layer-delta.js`) sends over SSH only the layers the target lacks, by diffID: on a cold deploy that is the app's own few MB. On compose it loads into the server's Docker. On k8s it goes once into the master's containerd and is `ctr images push`ed into the master's local registry; every node, static or autoscaler-spawned, pulls `<masterPrivateIp>:5000/<project>:<tag>` from there (`registries.yaml`). Nothing is sent node by node. A k8s-ha standby delivers nothing: it copies the primary's image over the tunnel. compose-ha sends the same layers to both servers (`deliverComposeAppImage`, `src/lib/deploy/compose/app-image.js`), and a compose scale sends it to the replacement the same way. A server builds the image itself (`buildRemote`) only when the operator has no docker (direct mode). `tests/unit/deploy/image-delivery-census.test.ts` keeps every call site on `deliverImage` and holds every `buildRemote` call to its direct-mode gate.

Compose servers run Docker's classic image store, not the containerd store Docker 29 defaults to on a fresh install: only the classic store's pull retries a failed layer download (dockerd's `max-download-attempts`). The one `/etc/docker/daemon.json` is written by `carbon/cloud-init/docker-ce-setup.yaml` before Docker is installed. `tests/unit/iac/docker-daemon-config-census.test.ts` holds every compose server (each provider's program and its scale replacement) to it before the first pull, and `tests/integration/docker/server-image-store.test.ts` proves on a real dockerd that the config selects the classic store and that its pull survives a reset. A server made before then keeps its store: switching hides every image and container it holds.

### Adding or bumping an image

- **A third-party image on a deploy path** goes into the mirror set (`MIRRORED_IMAGES` in `src/lib/images.js`, via `DOCKERHUB_MIRRORS`, `CSI_SIDECAR_MIRRORS` or `K3S_SYSTEM_IMAGE_MIRRORS`), never a direct Docker Hub or `registry.k8s.io` ref. Then publish it and flip its GHCR package public before any code consumes it (see "Adding one" above). Servers pull mirrors without credentials, so a private package fails every pull with 401.
- **The node-runtime base** is ours: a change to anything in `docker/node-runtime/` must bump the `-r<N>` revision in `NODE_RUNTIME_IMAGE` and in `carbon/Dockerfile`'s `ARG RUNTIME_IMAGE`, together with `NODE_RUNTIME_INPUTS_SHA256` (the fingerprint test fails until all move). A machine that already holds a tag never sees a republish under it, which is why the revision must move. The db image's `-r<N>` works the same way.
- **The release gate:** `release.yml` refuses to release until the node-runtime ref carries an `@sha256:` digest that matches what its tag resolves to, the db image and node-runtime base pull anonymously, and every mirror ref is anonymously pullable. So the order is: merge the image change, let its publish workflow run, flip a new package public, pin the digest, then release.
- **The cost grid:** before a release that changes default sizes, refresh the README's "What it costs to run" grid with `node scripts/cost-grid.js --write` (read-only catalog GETs; Hetzner and DigitalOcean need their tokens in the environment).

**When debugging an ImagePullBackOff or ACME failure on k8s:** first check whether a placeholder slipped through to runtime: grep the live cluster for `app.example.com` / `ghcr.io/{{` / etc. A standby-role cluster whose Certificate references `vibecarbon-standby-selfsigned` is BY DESIGN (single-issuer policy), not a leaked placeholder; and a Certificate parked `pending`/`invalid` is the ACME watchdog's territory (`acme-order-recovery.js`). Check its `[acme-watchdog]` log lines before hand-repairing: each failure gets one `order <name> failed: <cause>` line, taken from the Challenge (an Order a failed Challenge turned invalid carries no reason of its own, see `acme-challenges.js`). `vibecarbon diagnose <env> tls` shows the Challenges and the cert-manager controller log.

## Agent Team Workflow

This project uses Claude Code's experimental agent teams feature. A **lead-coordinator** orchestrates 4 specialist teammates:

| Agent | Role | Quality Gate |
|-------|------|-------------|
| `lead-coordinator` | Decomposes tasks, delegates, synthesizes results | — |
| `backend-engineer` | Backend APIs, database, DevOps, backend/infra `.md` docs | `pnpm lint` (includes the type check) on idle |
| `frontend-engineer` | Frontend UI, components, styling, `/docs` route, frontend `.md` docs | `pnpm lint` (includes the type check) on idle |
| `security-reviewer` | Security auditing after backend/infra changes | — |
| `test-maintainer` | Test writing after any code change | `pnpm test:unit` on task complete |

**Invocation**: Use the lead-coordinator for complex multi-step tasks. For simple single-domain tasks, invoke the specialist directly.

**Quality gates** are enforced via hooks in `.claude/hooks/`:
- `teammate-idle-gate.sh`: lint (which runs `tsc`) before backend/frontend engineers go idle
- `task-completed-gate.sh`: unit tests must pass before QA marks a task complete

**Configuration**:
- `.claude/settings.json`: hook registrations (committed). The gate hooks are kept in lockstep with the template's (`tests/unit/template/claude-hooks-lockstep.test.ts`)
- Agent teams are off in this repo unless you set `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` yourself in `.claude/settings.local.json`; without it the two gate hooks never fire. `carbon/.claude/settings.json` sets it for generated projects

## Claude Code hooks

Two hooks keep your checkout tidy so finished work does not pile up.

- `ff-main.sh` fast-forwards your local default branch to `origin` when a session starts and after `gh pr merge`, so new branches start from current code. It only fast-forwards: it never merges, resets or discards anything.
- `clean-merged.sh` removes local worktrees and branches whose work has merged, at the same two moments.

A branch counts as merged only on proof: its tip equals the head of a merged PR with the same branch name (this needs `gh`), or it was merged into the default branch with a merge commit. A branch that sits on the default branch's own line, such as one you just cut from it, is never treated as merged.

A worktree stays, and the hook tells you why, when this session is working in it, when it has uncommitted changes or untracked files, when another process is working in it, when the hook cannot tell, or when git refuses to remove it (for example, it is locked). Removing a worktree deletes its ignored files too, such as `node_modules` and `.env` files, as `git worktree remove` does.

Both hooks do nothing without an `origin` remote. They are registered in `.claude/settings.json`.

They run at session start only for a new or resumed session (matcher `startup|resume`), not on `/clear`, compaction or a fork, because each run fetches from `origin`. They never ask you for anything: ssh runs in batch mode and git's own prompts are off, so a fetch that cannot log in does nothing. Your `GIT_SSH_COMMAND` or `core.sshCommand` keeps its options.

## Working on Template Files

When modifying files in `carbon/`, follow `carbon/AGENTS.md` for architecture, patterns, and mandatory security rules. (`carbon/CLAUDE.md`, `carbon/.github/copilot-instructions.md`, and `carbon/.cursor/rules/vibecarbon.mdc` are thin pointers to it.)

For running and testing the template locally (the dev-file pattern and placeholder handling), see `carbon/DEVELOPMENT.md`. It ships into generated projects, so keep its content end-user-safe.

**Package managers differ by side of the repo**: the root CLI uses **pnpm**; `carbon/` and every generated project use **npm**. Running vibecarbon already requires `npx`, so npm is guaranteed present. Requiring pnpm would mean a customer has to install something before their generated project works. `-pm pnpm` / `-pm bun` still adapt the template at create time (`src/lib/package-manager.js`, plus the script rewrite in `src/create.js`). Never introduce a `packageManager` pin into the npm template. That routes the project through corepack and reintroduces the extra dependency.

Security dependency pins live in **two** places in `carbon/package.json`: top-level `overrides` (npm/bun) and `pnpm.overrides` (pnpm). Both use the same `name@<range>` selector syntax; keep them identical: `tests/unit/template/package-overrides-parity.test.ts` fails if they drift.

### Running the template locally

To run/test the `carbon/` template in place (the contributor inner loop), use `pnpm dev` from the repo root:

```bash
pnpm dev         # ensures carbon/ has a dev env (runs dev:init if .env/.env.local are missing), then runs `vibecarbon up` in carbon/
pnpm dev:stop    # the opposite: runs `vibecarbon down` in carbon/, stopping the dev stack's Docker services
```

Generated projects never hit a missing-env wall: `vibecarbon create` writes their `.env`/`.env.local` at create time. Only the `carbon/` source tree has no create step, and its env files are gitignored, so a fresh checkout has none. `pnpm dev` (`scripts/dev.js`) bootstraps them, then starts the stack via the working-tree CLI (`src/cli.js`) rather than whatever `vibecarbon` is globally linked. Running `vibecarbon up` directly from `carbon/` still works, but requires you to `pnpm dev:init` first.

Every `.env*` file vibecarbon writes is read by three parsers it does not all control: Node's `util.parseEnv` (the CLI, the template's scripts, `tsx --env-file`), Docker Compose (`env_file:` and `${...}` interpolation on the server) and Vite's dotenv + dotenv-expand (`import.meta.env.VITE_*`). `src/lib/dotenv.js` (copied byte for byte to `carbon/scripts/lib/dotenv.js`) is the one reader and writer: it reads with `util.parseEnv` and writes only the grammar all three agree on, a bare value when it fits the safe alphabet, otherwise `"double-quoted"` with a real newline as `\n`, otherwise `'single-quoted'`, and a value no form can hold (a single quote or a newline mixed with `"`, `\` or `$`; `$` in a `VITE_*` value; a tab or carriage return) is refused at the prompt with a reason that names the key, never the value. Never parse env text by hand or build a `KEY=value` line yourself: `tests/unit/lib/dotenv-dialect-census.test.ts` walks `src/`, `carbon/scripts/`, `carbon/vite.config.ts`, `scripts/` and `tests/` and fails on any file that reads and parses a `.env*` path without importing the module, any production writer that emits a line without `formatDotenvLine`, and any drift between the two copies; `tests/unit/lib/dotenv-oracle.test.ts` and `tests/integration/docker/dotenv-compose-oracle.test.ts` prove the written values read back identically through all three parsers.
