/**
 * Whether Flux ships an environment's code: `vibecarbon configure cicd`
 * handed its cluster (the primary's, on k8s-ha) to Flux, so a green build of
 * main is the deploy, and `vibecarbon deploy` builds no image and records no
 * commit there. One answer for every reader: the deploy's own record of what
 * it shipped (shippedCodeRecord) and its outro, the record it saves, `status`
 * and the deploy summary's Changes lines (delta.js).
 */

import { isK8sTier, tierOrNull } from './tier-registry.js';

/**
 * The record's field: `cicd: true` on an environment Flux ships the code of.
 * configure cicd writes it once the primary side is handed over, and each
 * deploy's final save sets or drops it by what it read from the cluster.
 */
export const CICD_FIELD = 'cicd';

/**
 * From a deploy's result when there is one (deployK3s read the cluster:
 * `gitops`, on the primary of a k8s-ha pair), which is the truth for that
 * run; otherwise from the record. Never on a Compose tier, where a deploy
 * always ships the code.
 *
 * @param {{ tier?: string|null, deployResult?: object|null, envConfig?: object|null }} args
 * @returns {boolean}
 */
export function fluxShipsCode({ tier, deployResult, envConfig }) {
  if (!isK8sTier(tier ?? tierOrNull(envConfig))) return false;
  if (deployResult) return Boolean(deployResult.primary?.gitops ?? deployResult.gitops);
  return envConfig?.[CICD_FIELD] === true;
}

/** The command that shows main's last build, the one Flux runs once it is green. */
export const LAST_BUILD_COMMAND =
  'gh run list --workflow vibecarbon-build.yml --branch main --limit 1';

/**
 * configure cicd's record, once Flux has the side that serves (the only
 * cluster, or a k8s-ha pair's role primary): ci/cd ships the code, and the
 * commit an earlier deploy recorded no longer says what runs. A mutator for
 * updateProjectConfig; nothing changes when the primary was not handed over
 * (a standby alone still runs what the last deploy shipped to the primary's
 * side) or the environment is gone from the record.
 *
 * @param {object} config - .vibecarbon.json, as read under its lock
 * @param {{ environment: string, primary: string, handed: string[] }} args -
 *   the environment, its primary side's stack ("prod", or "prod-primary"),
 *   and each side Flux now has
 */
export function recordFluxShipsCode(config, { environment, primary, handed }) {
  const env = config?.environments?.[environment];
  if (!env || !handed.includes(primary)) return;
  env[CICD_FIELD] = true;
  delete env.deployedCommit;
  delete env.deployedDirty;
}

/**
 * A deploy's final save of what it shipped (shippedCodeRecord): the commit
 * it built from, and whether the tree was dirty when that is known. On a
 * cluster Flux runs (`shipped` null) a commit an earlier deploy recorded no
 * longer says what runs, so it goes, and the mark that ci/cd ships the code
 * takes its place, as this deploy read the cluster; a deploy that shipped
 * the code drops the mark. Status and the next deploy's summary read it back
 * (fluxShipsCode).
 *
 * @param {object} env - the environment's record, as the final save builds it
 * @param {{ deployedCommit: string|null, deployedDirty: boolean|null } | null} shipped
 */
export function recordShippedCode(env, shipped) {
  if (!shipped) {
    delete env.deployedCommit;
    delete env.deployedDirty;
    env[CICD_FIELD] = true;
    return;
  }
  env.deployedCommit = shipped.deployedCommit;
  if (shipped.deployedDirty !== null) env.deployedDirty = shipped.deployedDirty;
  delete env[CICD_FIELD];
}
