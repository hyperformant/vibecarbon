# 2026-12-01: Only a build of main can move vibecarbon/deploy (#637)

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
