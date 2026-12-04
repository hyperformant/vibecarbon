# 2026-07-30: Test git processes never touch the real repository

Decided before the first public commit (2026-08-22). Every git process a test
spawns takes its environment from `gitScrubbedEnv` (`tests/_shared/git-env.ts`),
which strips the repo-targeting variables (GIT_DIR and friends) git exports to
its hooks. Its `isolateConfig` option points the global and system config at
/dev/null, so a test's `-c user.*` flags are the only identity git has. Since
#419 (2026-11-11) the vitest global setup also snapshots
`git config --local --list` and the teardown fails the run, naming the keys,
when a watched key changed (`tests/_shared/git-config-guard.ts`).

**Why:** the pre-push hook runs the test suites, and a git call that inherits
the hook's GIT_DIR works on the real repository with the fixture as its work
tree. On 2026-07-08 create.test.ts's rev-list counted 734 host commits instead
of the fixture's 1. On 2026-07-30 the upgrade hygiene test's `git add -A`
staged its fixture tree over the feature branch during `git push`: two
e2e@test.invalid commits, one replacing about 196k lines, landed on
test/escape-class-guards mid-push (caught before merge). Another test's
un-`--global`ed `git config user.email` wrote a fake identity into the shared
clone's config and mis-attributed five real commits. Each fix was first made
inline in its own test, and the copies drifted, so they converged here. The
shared `.git/config` was still changed unnoticed twice later: core.bare=true
(found 2026-11-04) and user.name=T / user.email=t@example.test (found
2026-11-11, overriding the developer's identity on local commits since about
2026-11-06).

**Do not undo:** do not strip transport and safety variables
(GIT_SSH_COMMAND, GIT_ASKPASS, GIT_TERMINAL_PROMPT): a test that reaches a real
remote does so under the runner's transport config. Do not make the config
guard repair what it finds: a changed key is evidence of a bug, and a quiet
repair hides the culprit. Do not widen the watched keys past `core.*`,
`user.*` and `remote.<name>.url`: other sessions write `branch.*`,
`remote.<name>.gh-resolved` and `maintenance.*` in normal operation while a
suite runs.

**Guard:** `tests/unit/lib/shared-helper-consumers.test.ts` pins the
consumers of `gitScrubbedEnv`.
