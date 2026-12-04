# 2026-08-22: Git hooks and the publish suite never run in CI

Both git hooks exit early when `CI` is set, and `prepublishOnly` skips the
suite there.

**Why:** a release died when semantic-release's own version commit ran the
pre-commit lint, and the next died in `prepublishOnly`. `release.yml` already
refuses to publish unless tests are green for the commit, so gates inside the
publish add only ways to fail.
