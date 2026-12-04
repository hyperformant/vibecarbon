/**
 * pmScrubbedEnv: the one env builder for test-spawned `vibecarbon create`.
 *
 * `create` picks its package manager from `npm_config_user_agent`, which every
 * package manager sets for the scripts it runs (`pnpm test:integration`,
 * `pnpm test:e2e`). Inherited, a fixture tests how the run was started, not
 * the default. Only that signal is dropped: the rest of npm_config_* (registry,
 * proxy, cache) lets the real installer work on a locked-down machine.
 * Registered in tests/unit/lib/shared-helper-consumers.test.ts.
 *
 * Plain JS: tests/e2e/utils/e2e-env.js imports it and scripts/iter-step.js runs
 * under bare `node`. tsconfig.e2e.json sets `allowJs: true`.
 * Why: docs/decisions/2026-07-30-test-spawned-create-gets-no-package-manager-signal.md
 */

import { scrubPackageManagerEnv } from '../../src/lib/package-manager-env.js';

/**
 * Round four (2026-08-05) widened this from one variable to the whole wrapper
 * run context, because `npm_config_user_agent` turned out to be the harmless
 * member of the family: pnpm also projects the user's resolved npm config, and
 * npm 12 hard-errors on some of it (EALLOWSCRIPTS). The namespace and the
 * reasoning now live in src/lib/package-manager-env.js — the SAME definition
 * the product uses when it spawns a manager, so the harness and the CLI cannot
 * drift into scrubbing different things.
 *
 * @param {NodeJS.ProcessEnv} [base] Env to copy (default `process.env`).
 * @returns {NodeJS.ProcessEnv} A copy with the wrapper's run context removed.
 */
export function pmScrubbedEnv(base = process.env) {
  return scrubPackageManagerEnv(base);
}
