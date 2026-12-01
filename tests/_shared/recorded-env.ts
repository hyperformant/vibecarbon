/**
 * An environment record in the shape the CLI writes it, for a tier.
 *
 * The CLI never records a tier id: k8s-ha is `deployMode: 'kubernetes'` plus
 * `ha.enabled` (prompts.js resolveDeployMode, the orchestrator's saves), and
 * compose-ha is `compose-ha` with `ha.enabled`. A fixture that writes
 * `deployMode: 'k8s-ha'` or `'kubernetes-ha'` builds a record no deploy ever
 * leaves, and a test on it passes while the real record fails: that is how
 * `configure cicd` shipped unable to hand over any real k8s-ha environment.
 * tests/unit/lib/deploy-mode-literal-census.test.ts refuses such a fixture,
 * and tests/unit/lib/recorded-env.test.ts holds this helper to the writer.
 */
/** A tier id (src/lib/deploy/tier-registry.js TIERS). */
export type Tier = 'compose' | 'compose-ha' | 'k8s' | 'k8s-ha';

const SHAPES: Record<Tier, { deployMode: string; ha?: { enabled: true } }> = {
  compose: { deployMode: 'compose' },
  'compose-ha': { deployMode: 'compose-ha', ha: { enabled: true } },
  k8s: { deployMode: 'kubernetes' },
  'k8s-ha': { deployMode: 'kubernetes', ha: { enabled: true } },
};

/**
 * The standby region a k8s-ha record carries when a test names none: every
 * k8s-ha deploy records one (`secondaryRegion`, and `ha.failoverRegion` from
 * it), and readers key off it (checkReplication, scale's display).
 */
export const K8S_HA_STANDBY_REGION = 'hel1';

/**
 * The record for `tier`, with `rest` laid over it. `rest.ha` is merged into
 * the tier's own `ha` (an HA record keeps `enabled: true`), and `rest` can
 * never set `deployMode`: the tier decides it. A k8s-ha record has its
 * standby region, as the deploy's save writes it: `secondaryRegion` (the one
 * given, else K8S_HA_STANDBY_REGION) and `ha.failoverRegion` from it.
 */
export function recordedEnv<T extends Record<string, unknown>>(
  tier: Tier,
  rest: T = {} as T,
): T & { deployMode: string } {
  const shape = SHAPES[tier];
  const extraHa =
    rest.ha && typeof rest.ha === 'object' ? (rest.ha as Record<string, unknown>) : null;
  const standby =
    tier === 'k8s-ha' ? ((rest.secondaryRegion as string) ?? K8S_HA_STANDBY_REGION) : null;
  const ha = shape.ha
    ? { ...(standby ? { failoverRegion: standby } : {}), ...extraHa, ...shape.ha }
    : extraHa;
  return {
    ...rest,
    deployMode: shape.deployMode,
    ...(standby ? { secondaryRegion: standby } : {}),
    ...(ha ? { ha } : {}),
  } as T & { deployMode: string };
}
