/**
 * Canonical tier taxonomy. Config persists deployMode ('compose' | 'compose-ha'
 * | 'kubernetes') plus an ha flag ('kubernetes-ha' is normalized away at
 * prompt time, see prompts.js). Everything downstream should dispatch on the
 * tier id returned here instead of re-deriving mode+ha combinations.
 */

/**
 * What each tier is, for a caller that branches on a kind of tier rather than
 * on one tier:
 *   - runtime: what runs the app, a compose host or a k3s cluster;
 *   - ha: a primary and a standby, each in its own region;
 *   - writeFence: a failover, or a compose scale's cutover, can leave the role
 *     primary write-fenced (write-fence.js), so deploy lifts a stranded fence
 *     and proves the primary takes writes after bring-up. Single k8s does
 *     neither.
 * TIERS and every predicate below read this table, so a tier is described once
 * (tests/unit/lib/deploy/tier-traits.test.ts).
 */
const TRAITS = Object.freeze({
  compose: { runtime: 'compose', ha: false, writeFence: true },
  'compose-ha': { runtime: 'compose', ha: true, writeFence: true },
  k8s: { runtime: 'k8s', ha: false, writeFence: false },
  'k8s-ha': { runtime: 'k8s', ha: true, writeFence: true },
});

export const TIERS = Object.keys(TRAITS);

/**
 * The tiers offered to a NEW environment: the deploy picker, `-mode` help and
 * its error, the failover hints and the user docs name these and no others
 * (tests/unit/docs/unoffered-tier-surface-census.test.ts). compose-ha is not
 * shipping right now (2026-11-25) but stays a working tier: `-mode compose-ha`
 * still deploys one, and an existing compose-ha environment keeps deploying,
 * scaling, failing over and restoring as before.
 */
export const OFFERED_TIERS = TIERS.filter((tier) => tier !== 'compose-ha');

/**
 * Every `deployMode` the CLI records on an environment (prompts.js
 * resolveDeployMode, the orchestrator's saves). k8s-ha is `kubernetes` plus
 * `ha.enabled`; no recorder writes `k8s`, `k8s-ha` or `kubernetes-ha`. Code
 * outside this file reads the tier through resolveTier or tierOrNull, never
 * by comparing `deployMode` to a string, and a test fixture records only
 * these (tests/unit/lib/deploy-mode-literal-census.test.ts).
 */
export const RECORDED_DEPLOY_MODES = Object.freeze(['compose', 'compose-ha', 'kubernetes']);

/**
 * The tier of an environment record, or null when it has no deployMode this
 * CLI records (none yet, or one it never wrote). For a reader that must not
 * throw on such a record: an `is*Tier` of null is false.
 *
 * @param {object | null | undefined} envConfig
 * @returns {'compose'|'compose-ha'|'k8s'|'k8s-ha'|null}
 */
export function tierOrNull(envConfig) {
  if (!RECORDED_DEPLOY_MODES.includes(envConfig?.deployMode)) return null;
  return resolveTier(envConfig);
}

export function resolveTier(envConfig = {}) {
  const { deployMode, ha } = envConfig;
  const haEnabled = typeof ha === 'object' ? !!ha?.enabled : !!ha;
  switch (deployMode) {
    case 'compose':
      return 'compose';
    case 'compose-ha':
      return 'compose-ha';
    case 'kubernetes':
      return haEnabled ? 'k8s-ha' : 'k8s';
    default:
      throw new Error(`Unknown deployMode: ${JSON.stringify(deployMode)}`);
  }
}

/**
 * What runs a tier's app: 'compose' or 'k8s', or null for a value that is no
 * tier id.
 *
 * @param {string | null | undefined} tier
 * @returns {'compose'|'k8s'|null}
 */
export const runtimeOf = (tier) => TRAITS[tier]?.runtime ?? null;

export const isHATier = (tier) => TRAITS[tier]?.ha === true;
export const isComposeTier = (tier) => runtimeOf(tier) === 'compose';
export const isK8sTier = (tier) => runtimeOf(tier) === 'k8s';
/** Every tier that can leave its role primary write-fenced: all but single k8s. */
export const hasWriteFence = (tier) => TRAITS[tier]?.writeFence === true;

export function pulumiStackEnvs(tier, environment) {
  // BOTH HA tiers are two-stack: compose-ha's provision fan-out calls
  // upStack(`${environment}-primary`) / upStack(`${environment}-standby`)
  // (lib/deploy/effects/compose-ha.js) exactly like k8s-ha's per-cluster
  // converge. The old "only k8s-ha" answer left compose-ha's second stack
  // invisible to every consumer — harmless while nothing walked compose
  // stacks at destroy, load-bearing since remove-stack-state does.
  return isHATier(tier) ? [`${environment}-primary`, `${environment}-standby`] : [environment];
}
