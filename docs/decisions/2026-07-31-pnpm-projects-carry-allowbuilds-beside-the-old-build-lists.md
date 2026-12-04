# 2026-07-31: pnpm projects carry `allowBuilds` beside the old build lists

`deriveAllowBuilds` (`src/lib/package-manager.js`) restates the template's
`onlyBuiltDependencies`, `neverBuiltDependencies` and
`ignoredBuiltDependencies` as pnpm 11's `allowBuilds` map, and both forms are
written.

**Why:** pnpm 11 replaced the three lists with `allowBuilds` and treats the
old names as absent, and an install that skipped an unlisted build script
exits nonzero (ERR_PNPM_IGNORED_BUILDS). On pnpm 11.18.0 against the
template's graph, the old list alone failed on esbuild@0.28.1 and
vue-demi@0.14.10; with `allowBuilds` it exited 0. It broke the first
real-infra e2e of the npm template, because the generated `docker build`
installs the host's pnpm version. pnpm 10 had only warned.

**Do not undo:** do not drop the old names: pnpm 10 (`MIN_PNPM_MAJOR`) reads
only them, and pnpm 11 accepts both without a notice (checked on 10.32.1 and
11.18.0). Keep the map derived, so a package is allowed in one list only.
