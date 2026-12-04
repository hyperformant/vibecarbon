/**
 * The e2e harness's own CLI home. Importing this module sets VIBECARBON_HOME
 * to ~/.vibecarbon-e2e (0700) unless the environment already names one. One
 * fixed directory for every run: parallel runs share its uplink-push lock, and
 * a kept rig finds its key, volume ledger and logs on the next invocation.
 *
 * Import it first in every e2e entry point (runner.ts, scripts/iter-step.js,
 * scripts/sweep-hetzner.js): some src modules build paths at load time. Node
 * builtins only, plain JS. Guarded by tests/unit/e2e/e2e-home.test.ts.
 * Why: docs/decisions/2026-11-16-the-e2e-harness-has-its-own-cli-home.md
 */
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const E2E_HOME_DIRNAME = '.vibecarbon-e2e';

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [home] The user's home directory.
 * @returns {string} The preset VIBECARBON_HOME, else <home>/.vibecarbon-e2e.
 */
export function resolveE2EHome(env = process.env, home = homedir()) {
  return env.VIBECARBON_HOME || join(home, E2E_HOME_DIRNAME);
}

process.env.VIBECARBON_HOME = resolveE2EHome();
mkdirSync(process.env.VIBECARBON_HOME, { recursive: true, mode: 0o700 });
