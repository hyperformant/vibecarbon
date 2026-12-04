/**
 * Read-only snapshot for the `?` guide: is the cwd a project, is the dev
 * stack up, which configure.js features are set, and each environment's state.
 * A pure library (src/next.js renders it), so it tests against temp dirs.
 * A project needs a loadable manifest AND docker-compose.yml, as
 * assertInProjectDir does: loadProjectConfig alone accepts any package.json.
 * The `globalization` feature reads process.cwd(), not `cwd`, so tests that
 * use a temp dir inject `features`.
 */

import { findProjectRoot, hasDockerCompose, loadProjectConfig } from '../config.js';
import { operatorSecretKeys } from '../config-registry.js';
import { tierOrNull } from '../deploy/tier-registry.js';
import { loadEnvVariables } from '../project.js';
import { STATE_PASSPHRASE_KEY } from '../state-passphrase.js';
import { composeRunningServices } from '../status/compose-ps.js';

/**
 * @typedef {{ value: string, label: string, isConfigured: (env: object, ctx: { projectConfig: object }) => boolean }} FeatureLike
 */

/**
 * @param {string} [cwd]
 * @param {{
 *   loadConfig?: typeof loadProjectConfig,
 *   hasCompose?: typeof hasDockerCompose,
 *   findRoot?: typeof findProjectRoot,
 *   composePs?: typeof composeRunningServices,
 *   loadEnv?: typeof loadEnvVariables,
 *   operatorKeys?: typeof operatorSecretKeys,
 *   features?: FeatureLike[],
 * }} [deps]
 * @returns {Promise<
 *   { kind: 'no-project', cwd: string, subdir?: string } |
 *   { kind: 'project', cwd: string, subdir: string|null, projectConfig: object,
 *     project: { name: string },
 *     localDev: { dockerAvailable: boolean, running: string[] },
 *     configured: { any: boolean, features: string[], providers: boolean },
 *     environments: Array<{ name: string, status: string|null, tier: string|null,
 *                           region: string|null, domain: string|null, deployedAt: string|null }> }>}
 */
export async function detectProjectState(cwd = process.cwd(), deps = {}) {
  const {
    loadConfig = loadProjectConfig,
    hasCompose = hasDockerCompose,
    findRoot = findProjectRoot,
    composePs = composeRunningServices,
    loadEnv = loadEnvVariables,
    operatorKeys = operatorSecretKeys,
    features,
  } = deps;

  const projectConfig = loadConfig(cwd);
  if (!(projectConfig && hasCompose(cwd))) {
    // Below a project root (e.g. `src/client`) the user is in a project,
    // just not where commands run. Answer for the project above rather than
    // proposing `create`, which from here would scaffold a second project
    // nested inside the first. `subdir` records where they actually are, so
    // the guide can hand over the cd instead of launching anything: every
    // command asserts the root as its cwd (src/lib/project-guard.js), and
    // this process cannot change the user's shell directory.
    const root = findRoot(cwd);
    if (root && root !== cwd) {
      return { ...(await detectProjectState(root, deps)), subdir: cwd };
    }
    return { kind: 'no-project', cwd };
  }

  const { available, running } = composePs(cwd);
  const env = loadEnv(cwd) ?? {};

  // Lazily imported, and only reached on the project path, so the
  // no-project path never loads configure.js (its prompt flow, clack, etc).
  const featureList = features ?? (await import('../../configure.js')).FEATURES;

  const configuredFeatures = [];
  for (const feature of featureList) {
    if (feature.value === 'providers') continue;
    let isConfigured = false;
    try {
      isConfigured = Boolean(feature.isConfigured(env, { projectConfig }));
    } catch {
      // A throwing predicate counts as not configured.
      isConfigured = false;
    }
    if (isConfigured) configuredFeatures.push(feature.label);
  }

  // The state passphrase is in every project's .env.local from `create` on
  // (lib/state-passphrase.js): vibecarbon made it, so it says nothing about
  // credentials the user saved.
  const providers = operatorKeys().some((key) => {
    if (key === STATE_PASSPHRASE_KEY) return false;
    const value = env[key];
    return typeof value === 'string' && value.trim() !== '';
  });

  const environments = Object.entries(projectConfig.environments ?? {}).map(
    ([name, envConfig]) => ({
      name,
      status: envConfig?.status ?? null,
      // The tier the record reads as (k8s-ha is `kubernetes` plus
      // ha.enabled); a mode this CLI never records, as written.
      tier: tierOrNull(envConfig) ?? envConfig?.deployMode ?? null,
      region: envConfig?.region ?? null,
      domain: envConfig?.domain ?? null,
      deployedAt: envConfig?.deployedAt ?? null,
    }),
  );

  return {
    kind: 'project',
    cwd,
    subdir: null,
    projectConfig,
    project: { name: projectConfig.projectName },
    localDev: { dockerAvailable: available, running },
    configured: {
      any: configuredFeatures.length > 0 || providers,
      features: configuredFeatures,
      providers,
    },
    environments,
  };
}
