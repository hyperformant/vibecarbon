# 2026-11-05: Faster deploys, the version channel, and current versions (#343)

A daily job reads upstream versions, mirrors what is new, tests it without
cloud spend, and publishes one list. Deploys read it and fall back to the copy
bundled in the CLI. In the same change: Ubuntu 26.04 on all five providers,
Docker no longer pinned, narrower package indexes at boot, and readiness
driven by events where the platform can notify.

**Why:** a patch should reach servers without a CLI release.

**Later narrowed (#460, 2026-11-15):** an installed CLI takes a channel version
only on the major and minor it bundles. A newer minor arrives only with a CLI
release, because the CLI's templates were never tested with it.

**Rejected:** pre-baked server images, and running the full package refresh at
boot.

**Do not undo:** the channel's validator chooses what runs on customer
servers. Add to it, never loosen it. All five providers move Ubuntu versions
together. Existing clusters keep their Kubernetes version.

**Guard:** `tests/unit/deploy/version-channel-census.test.ts`.
