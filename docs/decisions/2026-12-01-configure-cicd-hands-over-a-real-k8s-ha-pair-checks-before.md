# 2026-12-01: Configure cicd hands over a real k8s-ha pair, checks before it writes, and clears the old push model's copies (#640)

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
