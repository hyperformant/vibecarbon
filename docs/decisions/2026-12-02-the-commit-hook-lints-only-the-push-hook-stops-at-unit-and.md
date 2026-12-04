# 2026-12-02: The commit hook lints only, the push hook stops at unit, and CI drops repeated work (#650)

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
