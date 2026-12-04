# 2026-12-01: No workflow pipes a downloaded script into a shell (#646)

The two Pulumi installs in `test.yml` use `pulumi/actions` in install-only mode, pinned by commit SHA, with the version read from the installed `@pulumi/pulumi` package by a step before it, so the CLI and the SDK still move together. `e2e-us-perf.yml` installs the latest Pulumi the same way, the latest stable kubectl with `azure/setup-kubectl`, and the latest Helm 3 by resolving the newest stable v3 release and checking the archive against the `.sha256sum` that release publishes. That closes Scorecard alerts #151, #204, #67 and #173.

**Why:** `curl | sh` runs whatever the server returns that second, and Scorecard cannot pin it. Helm is not an action because `azure/setup-helm`'s `latest` is Helm 4 and the action cannot pick a major.

**Do not undo:** do not pin a tool version to satisfy a scanner; the setup actions take `latest`. Do not pipe a download into a shell.

**Guard:** `tests/unit/meta/workflows-no-pipe-to-shell.test.ts`.
