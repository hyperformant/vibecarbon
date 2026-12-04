/**
 * The package-manager run context, shared by the product and the test
 * harnesses.
 *
 * npm, pnpm, bun and yarn publish their resolved config and run context to
 * children as lowercase `npm_*`, `pnpm_*`, `bun_*` and `yarn_*` variables, so
 * a vibecarbon run under a wrapper hands its dialect to the npm we spawn, and
 * npm 12 fails on some of it (EALLOWSCRIPTS). Whole namespaces are dropped,
 * not names. Uppercase (`NPM_CONFIG_REGISTRY`, set by people and CI) is kept,
 * and so are `PNPM_HOME`, `BUN_INSTALL` and `COREPACK_*` (where tools live).
 * Plain JS with no imports: tests/e2e/utils/e2e-env.js reaches it through
 * tests/_shared/pm-env.js under bare `node` (scripts/iter-step.js).
 * Why: docs/decisions/2026-08-05-spawned-installs-get-no-wrapper-npm-config.md
 */

/** The lowercase namespaces npm/pnpm/bun/yarn publish their run context into. */
const PM_RUN_CONTEXT_RE = /^(npm|pnpm|bun|yarn)_/;

/**
 * Uppercase run-context outliers. Everything else uppercase is user
 * environment and is kept.
 */
const PM_RUN_CONTEXT_VARS = ['PNPM_PACKAGE_NAME'];

/**
 * Drop the wrapper package manager's run context from an environment.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv} a copy; the input is never mutated
 */
export function scrubPackageManagerEnv(env) {
  const clean = { ...env };
  for (const v of PM_RUN_CONTEXT_VARS) delete clean[v];
  for (const key of Object.keys(clean)) {
    if (PM_RUN_CONTEXT_RE.test(key)) delete clean[key];
  }
  return clean;
}
