import { existsSync, readFileSync } from 'node:fs';
import { parseDotenv } from '../../../src/lib/dotenv.js';

/**
 * Load the operator's e2e token file (`tests/.env.e2e`, gitignored; keys in
 * `tests/.env.e2e.example`) into `target`. setupE2EEnv() calls it at startup.
 * A key already in `target` (CI secret, shell export) wins, and a missing file
 * is a no-op. Every key is loaded: the file holds only operator e2e tokens.
 * Plain JS because scripts/iter-step.js runs under bare `node`.
 *
 * @param {string} filePath - Absolute path to the env file.
 * @param {NodeJS.ProcessEnv} [target] - Env object to populate (default `process.env`).
 * @returns {Set<string>} The keys actually applied.
 */
export function loadE2EEnvFile(filePath, target = process.env) {
  /** @type {Set<string>} */
  const applied = new Set();
  if (!existsSync(filePath)) return applied;
  /** @type {Record<string, string>} */
  const fileVars = parseDotenv(readFileSync(filePath, 'utf-8'));
  for (const [key, value] of Object.entries(fileVars)) {
    if (!(key in target)) {
      target[key] = value;
      applied.add(key);
    }
  }
  return applied;
}

/**
 * The env an out-of-band e2e tool reads: the operator's token file with the
 * real env laid over it. Unlike `loadE2EEnvFile` it changes nothing; it
 * returns a new object.
 *
 * REAL ENV WINS, BUT A BLANK EXPORT COUNTS AS UNSET. CI passes every secret
 * through the step env, and a secret the job does not have arrives as an
 * empty string, not as a missing key. An empty real value must fall back to
 * the file, never blank it out. (`loadE2EEnvFile` differs on purpose: there
 * any key present in the target wins, even an empty one.)
 *
 * Three entry points wrote these four lines out: sweep-project.ts,
 * sweep-stale-stacks-ci.ts and audit-residue.ts.
 *
 * @param {string} filePath - Absolute path to the env file (normally
 *   `<repoRoot>/tests/.env.e2e`). A missing file reads as empty.
 * @param {NodeJS.ProcessEnv} [realEnv] - Defaults to `process.env`.
 * @returns {Record<string, string | undefined>}
 */
export function readE2EEnv(filePath, realEnv = process.env) {
  /** @type {Record<string, string | undefined>} */
  const env = existsSync(filePath) ? { ...parseDotenv(readFileSync(filePath, 'utf-8')) } : {};
  for (const [key, value] of Object.entries(realEnv)) if (value) env[key] = value;
  return env;
}
