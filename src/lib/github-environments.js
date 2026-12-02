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
 *
 * The rest are for copies an earlier vibecarbon left there. Listing returns
 * names only, never values (GitHub returns none). The repo's provider token
 * secret is only named (noteUnreadTokenSecrets in
 * src/lib/deploy/k8s/gitops-deploy.js). What it seeded into a GitHub
 * Environment for the retired deploy.yml, KUBECONFIG_B64 among it, is
 * removed by name, and the Environment with it once nothing is left in it
 * (removeRetiredGitopsCopies in src/lib/deploy/k8s/retired-gitops-copies.js):
 * deleteEnvironmentEntry, environmentHasRules and deleteEmptyEnvironment.
 */

import { runCommandAsync } from './command.js';

/** The `-q .[].name` lines of a `gh ... list --json name` answer. */
function nameLines(out) {
  return String(out ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Whether a failed gh call was GitHub answering 404: the thing is not there. */
function notFound(err) {
  return /HTTP 404|Not Found/i.test(String(err?.stderr ?? ''));
}

/**
 * The names of the secrets or variables (`kind`) a GitHub Environment holds,
 * never a value; [] when the environment does not exist (gh answers HTTP 404).
 * Any other failure throws.
 *
 * @param {'secret'|'variable'} kind
 * @param {string} envName
 * @param {number} [timeout] - for the gh call, in ms
 * @param {string} [repo] - `owner/name`; gh reads it from the working tree's origin otherwise
 * @returns {Promise<string[]>}
 */
async function environmentNames(kind, envName, timeout, repo) {
  try {
    const out = await runCommandAsync(
      [
        'gh',
        kind,
        'list',
        '--env',
        envName,
        ...(repo ? ['--repo', repo] : []),
        '--json',
        'name',
        '-q',
        '.[].name',
      ],
      { cleanEnv: true, silent: true, timeout },
    );
    return nameLines(out);
  } catch (err) {
    if (notFound(err)) return [];
    throw err;
  }
}

/**
 * The names of the secrets a GitHub Environment holds (environmentNames).
 *
 * @param {string} envName
 * @param {{ timeout?: number, repo?: string }} [options] - the gh call's
 *   bound in ms, and the repo as `owner/name`
 * @returns {Promise<string[]>}
 */
export function listEnvironmentSecretNames(envName, { timeout, repo } = {}) {
  return environmentNames('secret', envName, timeout, repo);
}

/**
 * The names of the variables a GitHub Environment holds (environmentNames).
 *
 * @param {string} envName
 * @param {{ timeout?: number, repo?: string }} [options] - the gh call's
 *   bound in ms, and the repo as `owner/name`
 * @returns {Promise<string[]>}
 */
export function listEnvironmentVariables(envName, { timeout, repo } = {}) {
  return environmentNames('variable', envName, timeout, repo);
}

/**
 * Delete one secret or variable from a GitHub Environment, by name. `gone`
 * when GitHub answers 404: the entry, or the Environment, is not there (a
 * run beside this one took it first). Any other failure throws, with gh's
 * stderr on the error.
 *
 * @param {{ repo: string, envName: string, kind: 'secrets'|'variables', name: string, timeout?: number }} args
 * @returns {Promise<'deleted'|'gone'>}
 */
export async function deleteEnvironmentEntry({ repo, envName, kind, name, timeout }) {
  const path = `repos/${repo}/environments/${encodeURIComponent(envName)}/${kind}/${name}`;
  try {
    await runCommandAsync(['gh', 'api', '-X', 'DELETE', path], {
      cleanEnv: true,
      silent: true,
      timeout,
    });
    return 'deleted';
  } catch (err) {
    if (notFound(err)) return 'gone';
    throw err;
  }
}

/**
 * Whether a GitHub Environment has a rule of its own: a protection rule
 * (reviewers, a wait timer, a custom rule) or a deployment branch policy.
 * Null when it does not exist. Any other failure throws.
 *
 * @param {{ repo: string, envName: string, timeout?: number }} args
 * @returns {Promise<boolean|null>}
 */
export async function environmentHasRules({ repo, envName, timeout }) {
  let out;
  try {
    out = await runCommandAsync(
      ['gh', 'api', `repos/${repo}/environments/${encodeURIComponent(envName)}`],
      { cleanEnv: true, silent: true, timeout },
    );
  } catch (err) {
    if (notFound(err)) return null;
    throw err;
  }
  const env = JSON.parse(String(out ?? '{}'));
  return (env.protection_rules ?? []).length > 0 || env.deployment_branch_policy != null;
}

/**
 * Delete a GitHub Environment the caller has found empty and without rules
 * of its own (removeRetiredGitopsCopies). `gone` when it is not there.
 *
 * @param {{ repo: string, envName: string, timeout?: number }} args
 * @returns {Promise<'deleted'|'gone'>}
 */
export async function deleteEmptyEnvironment({ repo, envName, timeout }) {
  try {
    await runCommandAsync(
      ['gh', 'api', '-X', 'DELETE', `repos/${repo}/environments/${encodeURIComponent(envName)}`],
      { cleanEnv: true, silent: true, timeout },
    );
    return 'deleted';
  } catch (err) {
    if (notFound(err)) return 'gone';
    throw err;
  }
}

/**
 * The names of the repo's own Actions secrets, never their values (GitHub
 * never returns one). Any failure throws.
 *
 * @param {{ timeout?: number }} [options] - for the gh call, in ms
 * @returns {Promise<string[]>}
 */
export async function listRepoSecretNames({ timeout } = {}) {
  const out = await runCommandAsync(['gh', 'secret', 'list', '--json', 'name', '-q', '.[].name'], {
    cleanEnv: true,
    silent: true,
    timeout,
  });
  return nameLines(out);
}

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
