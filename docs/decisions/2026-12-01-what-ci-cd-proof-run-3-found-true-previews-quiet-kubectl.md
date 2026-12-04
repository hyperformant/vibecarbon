# 2026-12-01: What CI/CD proof run 3 found: true previews, quiet kubectl, both clusters of a pair, and commit lines that name what is left (#642)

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
