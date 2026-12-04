/**
 * Declared support has an e2e scenario (2026-07-30). `Provider.SUPPORTED_TIERS`
 * is enforced at deploy time, so declaring a tier claims "this deploys", and
 * only a real-infra scenario proves it. A claim nothing executes is how
 * `engines.node >=20` and the arm64 images shipped broken. For every provider:
 *   - every declared tier has a runnable scenario (release matrix or opt-in);
 *   - every scenario's mode is a declared tier;
 *   - the capacity resolver has preferences for every scenario's provider
 *     (without them preflight fails).
 * Cadence is not proven here: docs/tests.md's guard-decision table owns when
 * opt-in scenarios must run.
 */
import { describe, expect, it } from 'vitest';
import { PROVIDERS as PROVIDERS_RAW } from '../../../src/lib/providers/index.js';
import { testConfig } from '../../config.js';

interface ProviderLike {
  SUPPORTED_TIERS: string[];
}

const PROVIDERS = PROVIDERS_RAW as unknown as Record<string, ProviderLike>;

interface ScenarioLike {
  mode: string;
  envPrefix: string;
}

// Derived directly from the registry (tests/config.ts `providers`) — the
// single source of truth for provider × scenario. A NEW provider's
// scenarios are picked up automatically; no separate mapping to keep in
// sync (that used to be a hand-maintained list against the now-deleted
// `e2e.scenarios`/`doReferenceScenarios` arrays).
const SCENARIOS_BY_PROVIDER: Record<string, readonly ScenarioLike[]> = Object.fromEntries(
  Object.entries(testConfig.e2e.providers).map(([id, p]) => [id, p.scenarios]),
);

describe('provider registry ↔ scenario map', () => {
  it('every registered provider has a scenario list mapped (and no stale mappings)', () => {
    expect(Object.keys(SCENARIOS_BY_PROVIDER).sort()).toEqual(Object.keys(PROVIDERS).sort());
  });

  it('every provider a scenario names has a capacityPreferences block', () => {
    const prefs = testConfig.e2e.capacityPreferences as Record<
      string,
      { regions: readonly string[]; scaleTo: Readonly<Record<string, string>> }
    >;
    for (const [id, scenarios] of Object.entries(SCENARIOS_BY_PROVIDER)) {
      if (scenarios.length === 0) continue;
      expect(prefs[id], `capacityPreferences missing block for provider "${id}"`).toBeDefined();
      expect(prefs[id].regions.length).toBeGreaterThan(0);
      expect(Object.keys(prefs[id].scaleTo).length).toBeGreaterThan(0);
    }
  });
});

describe.each(Object.keys(PROVIDERS))('provider %s: SUPPORTED_TIERS ↔ scenarios', (id) => {
  const Provider = PROVIDERS[id];
  const scenarios = SCENARIOS_BY_PROVIDER[id] ?? [];

  it('declares at least one tier (an empty claim set means the mapping rotted)', () => {
    expect(Provider.SUPPORTED_TIERS.length).toBeGreaterThan(0);
  });

  it.each(Provider.SUPPORTED_TIERS ?? [])(
    'declared tier "%s" has an e2e scenario definition',
    (tier) => {
      const covering = scenarios.filter((s) => s.mode === tier);
      expect(
        covering,
        `${id} declares tier "${tier}" in SUPPORTED_TIERS but no scenario in tests/config.ts ` +
          'exercises it. Deploy-mode gating will happily sell this tier to customers while no ' +
          'test can ever run it. Add a scenario (opt-in is fine) or remove the claim.',
      ).not.toHaveLength(0);
    },
  );

  it('every scenario mode is a declared tier (no zombie scenarios)', () => {
    for (const s of scenarios) {
      expect(
        Provider.SUPPORTED_TIERS,
        `scenario ${s.envPrefix} runs mode "${s.mode}" which ${id} no longer declares`,
      ).toContain(s.mode);
    }
  });
});
