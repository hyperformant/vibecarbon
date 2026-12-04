# 2026-12-01: A push to main rolls out on a GitOps cluster, and the CLI stops fighting Flux (#636)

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
