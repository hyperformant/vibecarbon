# Internals reference

The detail behind the rules in [AGENTS.md](../AGENTS.md): what the code does, the lists it keeps, and the procedures for changing them. AGENTS.md holds the rules and is read in every session; this file is read when you work on the part it describes. Why each thing is the way it is lives in [history.md](./history.md).

## `destroy` exit codes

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
name needs no record: the derived name embeds `stateBucketGeneration`, which
rotates only when a `-purge` of the last environment deletes the bucket or
leaves it for you to delete by hand, so the next deploy derives the same name
(`resolveStateBucketName`, after the operator pin;
`tests/unit/destroy/state-bucket-next-deploy.test.ts` walks each outcome).
The app uploads bucket is separate: one per environment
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
identity (provider, domain, DNS, backup bucket, region, server types. See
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

## Node version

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

## Edits the CLI makes after create

**Edits the CLI makes after create** (`src/lib/template-edits.js`): the GitHub owner/repo rewrite above and `add`'s entries in `k8s/base/kustomization.yaml`. A stored checksum is always of the file without them: `upgrade` undoes them before it compares (`restore`) and makes them again on what it writes (`apply`), so it never reads its own edit as the user's. `restore` is null when an edit is missing, so a user who took one out keeps their file. A new post-create edit of a template-tracked file joins `templateEdits`, or the next template move strands that file behind a `.upgrade-new`. A template file a command writes whole after create (the CI workflows) records its checksum when written (`recordInstalledFile`); one installed before that is replaced only when it is byte for byte a shipped version (`src/lib/shipped-workflows.js`, census-checked against git history, append a hash when a workflow changes).

## The project config is two files

`src/lib/config.js` keeps a project's record in two files and hands every
command one merged object.

- `.vibecarbon.json` is committed. It holds what the project is: its name and
  id, the bucket salt and the state bucket generation, the installed services,
  the template version and file checksums, the state passphrase fingerprint,
  the CI/CD flag and GitHub pair, and the hand-set `stateBucket` pin.
- `.vibecarbon/state.json` is git-ignored. It holds what exists and what
  happened: `environments`, `destroyedEnvironments`, `operatorCidrs` and
  `retiredAppKeys`, and `rev`, a counter the writer raises on every state
  write.

`PROJECT_KEY_OWNER` in `src/lib/config.js` is the one table that says which
file owns each top-level key. `readProjectConfigFile` merges the two files, and
`updateProjectConfig` splits the changed object back by that table under one
lock. A directory without `.vibecarbon.json` is not a project:
`loadProjectConfig` returns null there, whatever else the directory holds. A
key the table does not list cannot be saved: the write throws and
changes neither file. That includes a project created before the split: its
`.vibecarbon.json` still holds `version`, so its first save is refused. There
is no migration; create a new project. A state key found in both files is refused on read, with
a message that says which file to take it out of. No code reads or writes
either file by hand, the e2e harness included
(`tests/e2e/utils/project-config.ts` is its one door).

The config file is written first, then the state file. A crash between the
two leaves the environment's entry in the state file, so `destroy` can still
finish.

An environment's settings are state. Editing an environment by hand (a server
type, worker bounds, a bucket pin, a backup schedule) means editing
`.vibecarbon/state.json`. Git ignores that file, so the edit stays on the
machine that made it and never reaches a teammate through a commit.

**Guard:** `tests/unit/config/project-key-census.test.ts` (every key a writer
touches has a row, and every row a writer),
`tests/unit/config/project-state-split.test.ts`,
`tests/unit/lib/project-config-access-census.test.ts` (no hand-built path in
`src/`, `tests/e2e` or `tests/loadtest`, and no workflow or script names
either file) and `tests/unit/lib/project-file-mention-census.test.ts` (a
message names the file that holds what it talks about).

## The state file's copy in the state bucket

`.vibecarbon/state.json` is git-ignored, so on its own a second machine has
no environments and none of the journals that say a failover or a scale is
half done. `src/lib/state-copy.js` keeps a copy of the file in the project's
state bucket.

- **The pointer.** The first deploy adds `stateStore: { provider, bucket,
  region }` to `.vibecarbon.json`, right after its own bucket step returned
  (`src/lib/deploy/orchestrator.js`). It is committed, and it is how a clone
  finds the copy. A project with no `stateStore` is local only:
  `syncProjectState` returns before any network call.
- **The object.** `vibecarbon/<projectName>/state.json` in that bucket, the
  state file's exact bytes. Per project because a pinned bucket is shared,
  and outside `.pulumi/`, where Pulumi lists stacks. Deploy keys, kubeconfigs
  and `known_hosts` files are never copied.
- **The marker.** `.vibecarbon/state.synced` holds `{ bucket, rev, sha }` of
  the document this machine last knew to be equal on both sides.

`decideSync` compares the three, each as `{ rev, sha }`. First match wins:

| The bucket's copy | This machine's file | Outcome |
|---|---|---|
| none | none | `none` |
| none | present | `push` |
| present | none | `adopt` |
| the file's bytes | | `in-sync` |
| the marked document, or an older revision than the marked one | differs | `push` |
| a higher revision than the file | the marked document | `adopt` |
| anything else | | `conflict` |

Neither side ever replaces the other when both changed. `syncProjectState`
runs at three points:

- **Start** (`src/cli.js`, before a command whose registry entry says
  `syncsState: true`, and not for `-h` or `-v`). `adopt` replaces the file
  through `adoptStateFile`, which does nothing when a command wrote the file
  since it was read. `push` sends what an earlier command left unsent. On a
  `conflict` the operator chooses which copy to keep, in a terminal outside
  `-json`; anywhere else the command stops and names `vibecarbon status`. A
  machine with no state file stops when the copy cannot be read (no storage
  keys, a bucket that does not answer) and when the bucket holds none
  (`none`): the pointer says a deploy made servers, and a deploy that went on
  without their record would make a new deploy key. A machine with a state
  file and an unreadable bucket warns and runs on its own copy.
- **Once a deploy's bucket exists** (`orchestrator.js`, after the second
  skeleton save): writes the pointer when there is none, then sends, through
  the storage client the deploy just verified.
- **End** (the `finally` of `src/cli.js`): sends this run's changes, with no
  network call when the file is the marked document. A send that fails, or a
  bucket that changed meanwhile, is a warning: the next command's start
  handles it. A command that leaves through `process.exit` skips this, and
  the next command's start sends what it left.

Nothing waits on the bucket between those points. A journal (the failover in
flight, the write fence, the scale cutover, a server replacement) is written
to the state file on this machine at once and reaches the bucket with the
command's end sync, so a second machine sees it only after that. With the
state file on this machine, a failover, a scale and a deploy never need the
copy: a bucket that does not answer costs one bounded call (10 s) and a
warning before the command, and the same after it. That is on purpose. The
bucket may sit in the region that is down, and a call to it between the fence
and the promotion, or inside a scale's cutover, would lengthen the time
writes are off.

A hand edit changes the file's bytes and not `rev`, so a push first raises
`rev` above the marked one.

Every call is one `_send` of `s3-base.js` (`getObjectBytes`,
`putObjectBytes`, `deleteObjectKeys`) with `maxAttempts: 1` under a 10 s abort
signal (`STATE_COPY_TIMEOUT_MS`), the same on all five providers. There is no
retry of ours: what was not sent stays in the local file and the next command
sends it. The SDK client's own retry of a 5xx or a dropped connection still
runs inside those 10 s. The bucket is never created or probed for the copy.

`destroy -purge` of a project's last environment deletes the object (a
derived bucket goes whole, the object in it) and takes `stateStore` out of
`.vibecarbon.json`. `destroy` with no environments left lists the pointer's
bucket for stacks left behind. `listStacks` answers `[]` for a bucket it could
not read, so an empty answer is checked against the bucket's own listing of
`.pulumi/stacks/<project>/`: a listing that fails, or one that holds stack
files, is an unverified line and exit 2, never "No orphan stacks found".

**Guard:** `tests/unit/lib/state-copy.test.ts`,
`tests/unit/cli/command-registry.test.ts` (every command says whether it
syncs), `tests/unit/deploy/state-copy-first-deploy.test.ts`,
`tests/unit/deploy/deploy-key-on-a-clone.test.ts`,
`tests/unit/destroy/state-copy-removal.test.ts`,
`tests/unit/destroy/orphan-gate.test.ts` (the empty scan),
`tests/integration/cli/_global/state-copy.test.ts` and the e2e check
`checkStateCopy` (`tests/e2e/checks/state-copy.ts`).

## Images and deploy-time values

### K8s deploy-time patches (separate from generation-time placeholders)

The `carbon/k8s/base/` kustomization ships with placeholder-looking values that are intentionally NOT replaced at generation time (they need to be valid YAML so kustomize works locally) and are instead overridden via `kubectl patch` / `kubectl set image` in `applyK3sManifests` (`src/lib/deploy/k8s/k3s.js`) before rollout.

Known deploy-time patches:
- `Certificate.spec.dnsNames: [app.example.com]` → real domain (cert-manager refuses ACME orders for IANA-reserved `app.example.com`)
- `Certificate.spec.issuerRef.name: letsencrypt-prod` → `letsencrypt-{prod,staging}` based on `ACME_CA_SERVER` (see `pickIssuerName` in `src/lib/deploy/k8s/k3s.js`); both issuers are HTTP-01 through the Traefik ingress class and the Certificate lists the apex only. **Single-issuer policy:** on a PILOT-STANDBY deploy the issuerRef is redirected to `vibecarbon-standby-selfsigned` instead, with the real issuer stamped in the `vibecarbon.dev/promote-issuer` annotation (both roles carry the annotation); `vibecarbon failover`'s promote step re-points it (see `src/lib/deploy/k8s/acme-issuer-policy.js`)
- cert-manager (upstream manifest) → NOT patched after its apply: the controller flag (a 5m minimum backoff) and the control-plane pin of all three Deployments are kustomize patches RENDERED into the one apply by `src/lib/deploy/renderers/render-cert-manager.mjs`, which only the CLI deploy runs (Flux never applies cert-manager). Every kubectl the deploy accepts renders it, kustomize v4 and v5 alike (`src/lib/runtime-floors.js` has the run that showed it). The upstream args are a plain list, so a post-apply patch fought every re-apply and rolled the controller on each deploy; `tests/unit/deploy/cert-manager-no-post-apply-patch-census.test.ts` refuses one. Before the TLS restore and the Certificate, `awaitCertManagerLeader` waits for the controller's rollout and its `kube-system/cert-manager-controller` lease on a current-ReplicaSet pod (the failover promotion runs the same wait over ssh). Only the renderer may name the upstream `releases/download/.../cert-manager.yaml` (same census)
- `SITE_URL` → NOT patched: it is per environment, so `buildAppSecretData` writes `https://${domain}` into the app Secret (`vibecarbon-app-secrets`), which the app and every add-on that needs it read by key. The shared `vibecarbon-config` ConfigMap has no `SITE_URL`
- `Deployment app.image: ghcr.io/<owner>/<repo>:main` → `<masterPrivateIp>:5000/<project>:<tag>`, the tag `deliverImage` put into the master's registry (set in `applyK3sManifests` step 6, after the delivery is awaited). **Off GitOps only:** on a cluster Flux runs (`readGitOps`), the image is the digest the build workflow pinned on `vibecarbon/deploy`, and step 6 writes only the Secret-versions annotation, under `--field-manager=flux-client-side-apply`
- `StatefulSet db` (`carbon/k8s/base/db/statefulset.yaml`) → NOT patched: its double-brace placeholders (db image, wal-g prefix, S3 endpoint, `K8S_STORAGE_CLASS`, the wal-archive ConfigMap sha) are RENDERED into a temp copy of `k8s/base` by `renderK8sBase` before `kubectl apply -k`, which refuses a copy that still carries one, because a StatefulSet's volumeClaimTemplates are immutable. Flux's base Kustomization drops the object (`$patch: delete`) and only health-checks it. Its db container's command is `sh /usr/local/bin/db-guard.sh` (refuse an interrupted restore, apply the wal-g role intent, finish a pending in-place standby reseed, then exec the image entrypoint). Mounts: `postgres-data` and `vibecarbon-role` (the wal-g role file `/var/lib/vibecarbon/role/walg-role`, never env) as two subPaths of the one `data-db-0` volume, plus the `wal-archive.sh`, `walg-env.sh` and `db-guard.sh` keys of the `vibecarbon-wal-archive` ConfigMap (byte-identical to `carbon/volumes/db/`, parity-tested). The role intent comes from the CLI-owned `vibecarbon-db-role` ConfigMap (`VC_WALG_ROLE_INTENT`, optional), applied by the deploy and the failover, never by Flux. Its second key, `VC_WALG_ROLE_LIVE`, records a deploy's write that read back and is cleared by every intent apply; a deploy whose role both keys name does not exec into the db (`setK8sWalgRole` `recordLive`). A standby reseed never detaches the volume: `reseedStandbyInPlace` stages in the running pod and stops postgres with SIGINT to PID 1 only behind `assertLiveDbGuardSupportsReseed` (census `tests/unit/deploy/db-in-pod-stop-census.test.ts`)
- CSI sidecars (`daemonset/hcloud-csi-node`, `deployment/hcloud-csi-controller` on Hetzner; `daemonset/csi-do-node`, `statefulset/csi-do-controller` on DO; `daemonset/csi-linode-node`, `statefulset/csi-linode-controller` on Linode) → ghcr mirrors. These manifests are **upstream's**, so there is no placeholder in them: each master's cloud-init downloads the pinned manifest and rewrites its `image:` values to the mirrors before applying it (`csi_fetch_mirrored`, `carbon/cloud-init/k3s/_csi-image-mirror.sh`, with pairs from `csiInstallImageRewrites(providerId)` rendered as `${csi_image_rewrites}` by the provider's `getK8sMasterUserData`), so the pods **start** on the mirrors. The install stops (FATAL) when the manifest lacks a ref it rewrites or still names a registry.k8s.io image. Step 0a's `set image` from `csiSidecarSetImagePlan(providerId)` reads the same per-container list, so on a new cluster it computes an empty patch and rolls nothing; it stays to move a cluster built before the rewrite. `tests/unit/deploy/k8s-image-mirrors.test.ts` holds the two to the same refs; `tests/integration/docker/csi-repin-noop.test.ts` shows the no-op on a real k3s.
- CSI pod templates (the universal toleration on `daemonset/csi-do-node` and `daemonset/csi-vultr-node`, preferred anti-affinity on `statefulset/csi-vultr-controller`, `HCLOUD_VOLUME_EXTRA_LABELS` on `deployment/hcloud-csi-controller`) → NOT patched after the apply: each is a kustomize patch in the master script's `CSI_PATCHES`, built into the fetched manifest by `csi_patch` (same snippet, `kubectl kustomize` on the node) between the image rewrite and the one `kubectl apply`. A pod made before a later `kubectl patch` keeps upstream's value, and a StatefulSet may never replace it (Vultr k8s-ha, run 47266814350). The install stops (FATAL) when the build fails. `tests/unit/deploy/boot-no-post-apply-patch-census.test.ts` refuses an in-place kubectl line in any boot script; `tests/integration/docker/kube-system-placement.test.ts` builds and places every provider's manifest on a real k3s.

**Why this category exists:** direct/local mode never pushes to GHCR, so any GHCR-pointed image causes ImagePullBackOff. ACME prod against `app.example.com` returns 403 (IANA-reserved).

### Never pull from `registry.k8s.io`

It is a redirector, not a registry: it routes by client IP to a cloud backend whose GCP leg intermittently **403s datacenter ranges** (Hetzner included). Retries land on the same backend. The two deploys it cost are in [docs/history.md](./history.md#before-the-first-public-commit).

Every such image is mirrored into `ghcr.io/hyperformant/<name>` (flat, upstream's tag, deployed as `name:tag@<upstream's amd64 manifest digest>`) by the `mirror-upstream-images` matrix in `.github/workflows/mirror-images.yml`, which `publish-images.yml` and `version-channel.yml` both call. The set lives in `MIRRORED_IMAGES` (`src/lib/images.js`); `scripts/mirror-matrix.mjs` imports it to build the matrix. `tests/unit/deploy/k8s-image-mirrors.test.ts` fails on any non-comment `registry.k8s.io` reference under `src/`, `carbon/`, `scripts/`, `tests/e2e/`, `.github/workflows/`.

### Core-path Docker Hub images come from the same mirror

Docker Hub rate-limits anonymous pulls per IP, and a fresh cloud server often inherits a spent quota. So the core-path Docker Hub images (traefik on servers, docker-socket-proxy, the DO CSI alpine, registry, socat, alpine/k8s) are `DOCKERHUB_MIRRORS` entries in the same `MIRRORED_IMAGES` set, consumed through the per-image helpers (`traefikImageRef()`, `socatImageRef()`, ...), and from compose and k8s files through the version set's env vars and tokens. k3s's own system images (`K3S_SYSTEM_IMAGE_MIRRORS`) reach the mirror through `--system-default-registry` set to a never-resolving alias (`K3S_SYSTEM_REGISTRY`) and a containerd mirror for that alias only, with rewrites onto ghcr (in the `registries.yaml` every role writes through `carbon/cloud-init/k3s/_k3s-registries.sh`). **Never add a `docker.io` (or other public registry) mirror whose endpoint is another public registry**: every pull would be tried there under the same org/name first (namespace confusion); the census refuses it. `tests/unit/deploy/core-images-from-mirror-census.test.ts` walks compose, k8s base, cloud-init and `src/` and fails on any core-path Docker Hub ref. Add-ons, the `diagnose` probes and `BINFMT_IMAGE` stay on Docker Hub. Local `up` keeps Docker Hub's multi-arch traefik in `docker-compose.yml`; `docker-compose.prod.yml` swaps in the mirror on servers. Dependabot cannot see mirror refs: bump `{tag, digest, index}` by hand (the weekly `mirror-upstream-drift` job lists newer tags). `release.yml` refuses until every mirror ref is anonymously pullable.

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
- **The cost grid:** before a release that changes default sizes, refresh the README's "What it costs to run" grid with `node scripts/cost-grid.js --write` (read-only price GETs; Hetzner, DigitalOcean and Vultr need their tokens in the environment).

**When debugging an ImagePullBackOff or ACME failure on k8s:** first check whether a placeholder slipped through to runtime: grep the live cluster for `app.example.com` / `ghcr.io/{{` / etc. A standby-role cluster whose Certificate references `vibecarbon-standby-selfsigned` is BY DESIGN (single-issuer policy), not a leaked placeholder; and a Certificate parked `pending`/`invalid` is the ACME watchdog's territory (`acme-order-recovery.js`). Check its `[acme-watchdog]` log lines before hand-repairing: each failure gets one `order <name> failed: <cause>` line, taken from the Challenge (an Order a failed Challenge turned invalid carries no reason of its own, see `acme-challenges.js`). `vibecarbon diagnose <env> tls` shows the Challenges and the cert-manager controller log.

## Claude Code hooks

Two hooks keep your checkout tidy so finished work does not pile up.

- `ff-main.sh` fast-forwards your local default branch to `origin` when a session starts and after `gh pr merge`, so new branches start from current code. It only fast-forwards: it never merges, resets or discards anything.
- `clean-merged.sh` removes local worktrees and branches whose work has merged, at the same two moments.

A branch counts as merged only on proof: its tip equals the head of a merged PR with the same branch name (this needs `gh`), or it was merged into the default branch with a merge commit. A branch that sits on the default branch's own line, such as one you just cut from it, is never treated as merged.

A worktree stays, and the hook tells you why, when this session is working in it, when it has uncommitted changes or untracked files, when another process is working in it, when the hook cannot tell, or when git refuses to remove it (for example, it is locked). Removing a worktree deletes its ignored files too, such as `node_modules` and `.env` files, as `git worktree remove` does.

Both hooks do nothing without an `origin` remote. They are registered in `.claude/settings.json`.

They run at session start only for a new or resumed session (matcher `startup|resume`), not on `/clear`, compaction or a fork, because each run fetches from `origin`. They never ask you for anything: ssh runs in batch mode and git's own prompts are off, so a fetch that cannot log in does nothing. Your `GIT_SSH_COMMAND` or `core.sshCommand` keeps its options.

## The dotenv dialect

Every `.env*` file vibecarbon writes is read by three parsers it does not all control: Node's `util.parseEnv` (the CLI, the template's scripts, `tsx --env-file`), Docker Compose (`env_file:` and `${...}` interpolation on the server) and Vite's dotenv + dotenv-expand (`import.meta.env.VITE_*`). `src/lib/dotenv.js` (copied byte for byte to `carbon/scripts/lib/dotenv.js`) is the one reader and writer: it reads with `util.parseEnv` and writes only the grammar all three agree on, a bare value when it fits the safe alphabet, otherwise `"double-quoted"` with a real newline as `\n`, otherwise `'single-quoted'`, and a value no form can hold (a single quote or a newline mixed with `"`, `\` or `$`; `$` in a `VITE_*` value; a tab or carriage return) is refused at the prompt with a reason that names the key, never the value. Never parse env text by hand or build a `KEY=value` line yourself: `tests/unit/lib/dotenv-dialect-census.test.ts` walks `src/`, `carbon/scripts/`, `carbon/vite.config.ts`, `scripts/` and `tests/` and fails on any file that reads and parses a `.env*` path without importing the module, any production writer that emits a line without `formatDotenvLine`, and any drift between the two copies; `tests/unit/lib/dotenv-oracle.test.ts` and `tests/integration/docker/dotenv-compose-oracle.test.ts` prove the written values read back identically through all three parsers.

## The HA replication firewall rule

Each side of an HA environment admits UDP 51821 from the peer's recorded
database address: on k8s-ha the peer cluster's database node
(`ha.<role>.dbIp`), on compose-ha the peer server (its `servers[]` ip), both
read by `replicationPeerIpFor`.

**Writers.** Every up resets an inline cloud firewall (Hetzner, DigitalOcean,
Linode, Scaleway) to what its program declares, and the programs declare the
rule from that recorded address. The deploy, scale's tunnel rebuild (k8s-ha)
and compose-ha's standby rejoin also write it over REST
(`openReplicationFirewallForPeers`, `openWireguardPortHetznerFirewall`).
Vultr's programs declare none: REST is its only writer, and its up leaves the
rule alone.

**What the e2e reads prove** (`tests/e2e/checks/scale-ha.ts`). The firewall
read (`checkReplicationFirewalls`) asks each side's firewall for the other
side's recorded address: `buildReplicationFirewallRules(firewall, peerIp)`
returns null, the provider's own answer for "already open". What that proves
depends on who wrote the firewall last:

- verify-scale: a REST write. On k8s-ha the e2e scale changes the database
  type, so scale's tunnel rebuild re-opens the rule by REST after both ups. On
  compose-ha the scale replaces the servers outside Pulumi (each joins its
  stack's firewall by id) and the standby rejoin moves each rule to the
  replacement by REST. Either way the read proves the scale ends with the rule
  open, not that an up kept it.
- verify-failover: on k8s-ha, the failover's converge up on the promoted side,
  the only writer since the last REST write (the restore-deploy's opener, or an
  operator push after it, which keeps every other rule), so the read proves the
  program declares the rule. A compose-ha failover runs no up and writes no
  firewall: the read proves the rules the last deploy and scale left still
  admit each recorded peer.
- reconverge-deploy: the deploy's stack-named REST opener, after both sides'
  ups. The read proves the opener paired each firewall with the right peer
  after the roles swapped, the rebuilt side's new address included.

What a k8s-ha scale's ups did is read from the scale's own output
(`checkScaleUpsKeptReplicationRule`). Each converge says the peer its program
declares the rule from (`replicationRuleNotice`, `iac/program-inputs.js`), and
that must be the peer the record names. Its per-resource markers,
`[perf] scale.k8s.<stack>.upStack.resource.<Type>.<name>`, one per resource an
up created, updated or replaced (`src/lib/iac/resource-timing.js`), add the
end-to-end proof where a refresh reads the rules back in place
(`K8S_FIREWALL_RULES_READ_BACK_IN_PLACE`): there no firewall resource may
appear, since an up that planned a firewall change declared something other
than what REST wrote. Scaleway's provider plans the first up after a REST
insert as a change however the rules were declared, so there the declared peer
is the proof, and the program census
(`tests/unit/iac/k8s-firewall-round-trip-census.test.ts`) that the rule it
declares is the one REST writes. A compose-ha scale runs no up, so it has
nothing of this to read. That holds for an environment the run deployed; the
first up after a CLI upgrade, on an environment an older CLI deployed, is not
an e2e case.
