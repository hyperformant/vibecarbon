# 2026-07-30: Test-spawned `create` gets no package-manager signal

Decided before the first public commit (2026-08-22). Every test that spawns
`vibecarbon create` takes its environment from `pmScrubbedEnv`
(`tests/_shared/pm-env.js`), which drops `npm_config_user_agent` and nothing
else.

**Why:** `create` reads `npm_config_user_agent` on purpose, so `pnpm dlx
vibecarbon` and `bunx vibecarbon` make a project in the manager that ran them.
Every package manager sets it for the scripts it runs, including
`pnpm test:integration` and `pnpm test:e2e`. A fixture that inherits it tests
how the run was started, not the default: it came out pnpm-based under the
pnpm scripts and npm-based under bare vitest, so npm assertions passed locally
and failed in CI. On 2026-07-30 real-project.ts and lint-build.test.ts each
got a hand-rolled scrub; create.test.ts's default-options block was missed and
its `packageManager` assertion failed. On 2026-07-31 the real-infra harness
had the same leak through `e2eCliEnv`: every e2e `create` made a pnpm project,
so the matrix never ran the npm default customers get, and the first real run
after the npm migration failed in the pnpm path.

**Do not undo:** do not drop the rest of `npm_config_*` (registry, proxy,
cache): `create` runs a real installer, and those make it work on a
locked-down machine. Keep the module plain JS: `tests/e2e/utils/e2e-env.js`
imports it and `scripts/iter-step.js` runs under bare `node`.

**Guard:** `tests/unit/lib/shared-helper-consumers.test.ts` registers its
consumers.
