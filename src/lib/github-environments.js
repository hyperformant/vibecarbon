/**
 * What the CLI reads and writes at GitHub through the `gh` CLI (argv form, no
 * shell interpolation).
 *
 * The one write is seedBuildVars: the repo-level VITE_* variables the build
 * workflow (vibecarbon-build.yml) bakes into the app image. Nothing at GitHub
 * reaches a cluster any more: `configure cicd <env>` hands each k8s cluster
 * to Flux from the operator's machine, `vibecarbon deploy <env>` applies its
 * secrets from .env.local, and no provider token goes to GitHub
 * (applyCloudSecrets in src/lib/deploy/k8s/k3s.js hands it to the cluster).
 */

import { runCommandAsync } from './command.js';

/**
 * Set a repo-level variable (non-secret). `gh variable set` takes no stdin
 * body, so the value goes on argv: acceptable for these, which are shipped to
 * browsers anyway.
 */
async function setVariable(key, value) {
  if (value === undefined || value === null || value === '') return false;
  await runCommandAsync(['gh', 'variable', 'set', key, '--body', String(value)], {
    cleanEnv: true,
    silent: true,
  });
  return true;
}

/**
 * Seed repo-level GitHub Actions variables that the build workflow
 * (vibecarbon-build.yml) reads as `--build-arg` inputs. Vite inlines these
 * VITE_* values into the browser bundle at image-build time; without them the
 * CI-built GHCR image ships empty client config (project name, feature
 * flags).
 *
 * These are non-secret build inputs (everything VITE_* is shipped to
 * browsers), so they go to repo VARIABLES, not secrets.
 * Repo-level (not per-environment) because vibecarbon-build.yml builds one
 * push-triggered image per repo, which every environment runs. So none of
 * them may differ per environment: the public origin and analytics reach the
 * browser at request time from the app's runtime env instead
 * (carbon/src/server/lib/client-settings.ts).
 *
 * Empty values are skipped (setVariable returns false) so optional VITE_*
 * (e.g. unconfigured analytics) don't create blank variables.
 *
 * @param {Record<string,string>} viteArgs - VITE_* build args (from collectComposeBuildArgs).
 * @returns {Promise<string[]>} applied variable names.
 */
export async function seedBuildVars(viteArgs) {
  const applied = [];
  for (const [key, value] of Object.entries(viteArgs)) {
    if (!key.startsWith('VITE_')) continue;
    if (await setVariable(key, value)) applied.push(key);
  }
  return applied;
}
