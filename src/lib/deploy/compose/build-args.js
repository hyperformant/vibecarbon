/**
 * Collect VITE_* build args for compose production deploys. Vite inlines
 * `import.meta.env.VITE_*` at build time, and the prod compose file pulls a
 * pre-built image (`build: !reset null`), so the image vibecarbon builds itself
 * (orchestrator.js / compose/ha.js) must pass them as `--build-arg`, or the
 * bundle ships empty client config and the SPA fails at load.
 *
 * Every `VITE_` key is taken from .env.local, overridden by a non-empty value in
 * `.env`; VITE_PROJECT_NAME is forced to the deploy's projectName. One image
 * serves every environment, so per-environment values are never VITE_*: the
 * app reads them at request time (carbon/src/server/lib/client-settings.ts,
 * services-status.ts).
 * Why: docs/decisions/2026-12-02-per-environment-client-settings-are-runtime-values.md
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDotenv } from '../../dotenv.js';

/**
 * @param {string} cwd - Project root (where .env.local lives)
 * @param {{ projectName?: string }} [opts]
 * @returns {Record<string, string>} Build args keyed by ARG name
 */
export function collectComposeBuildArgs(cwd, opts = {}) {
  const { projectName } = opts;
  const args = {};
  // .env.local seeds the args, but `.env` overrides it for any key it holds
  // non-empty: `.env` is the SAME baseline bundle.js ships as the server's
  // runtime env, and client-baked values must agree with the server's.
  // (vibecarbon.com 2026-08-22: an .env.local migrated from another project
  // baked a foreign client key while the server ran this project's .env.)
  // .env.local still fills keys .env lacks, preserving the 2026-05-19 fix.
  const localPath = join(cwd, '.env.local');
  if (existsSync(localPath)) {
    const parsed = parseDotenv(readFileSync(localPath, 'utf-8'));
    for (const [k, v] of Object.entries(parsed)) {
      if (k.startsWith('VITE_')) args[k] = v;
    }
  }
  const envPath = join(cwd, '.env');
  if (existsSync(envPath)) {
    const parsed = parseDotenv(readFileSync(envPath, 'utf-8'));
    for (const [k, v] of Object.entries(parsed)) {
      if (k.startsWith('VITE_') && v && v.trim() !== '') args[k] = v;
    }
  }
  if (projectName) args.VITE_PROJECT_NAME = projectName;
  return args;
}

/**
 * Flatten a build-args dict into a `[..., '--build-arg', 'K=V', ...]`
 * argv tail suitable for `docker build`. Skips entries with empty/null
 * values — Docker treats empty `--build-arg K=` as a literal empty
 * value which is rarely what callers want.
 */
export function buildArgFlags(args) {
  /** @type {string[]} */
  const out = [];
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null || v === '') continue;
    out.push('--build-arg', `${k}=${v}`);
  }
  return out;
}
