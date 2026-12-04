# 2026-12-01: An old GitHub copy stays only where a job naming its Environment can read it, and #640's review notes close (#641)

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
