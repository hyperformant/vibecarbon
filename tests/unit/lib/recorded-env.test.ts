/**
 * tests/_shared/recorded-env.ts builds an environment record in the shape the
 * CLI writes it. Held here to the writer itself: prompts.js resolveDeployMode
 * decides `deployMode` and the HA flag a deploy records, for each `-mode`, and
 * the tier registry reads that record back as the tier asked for. The whole
 * k8s-ha shape, its standby region with it, is held to the deploy's real save
 * in tests/unit/deploy/skeleton-env-persists-types.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { resolveDeployMode } from '../../../src/lib/deploy/prompts.js';
import {
  RECORDED_DEPLOY_MODES,
  resolveTier,
  TIERS,
  tierOrNull,
} from '../../../src/lib/deploy/tier-registry.js';
import { K8S_HA_STANDBY_REGION, recordedEnv, type Tier } from '../../_shared/recorded-env.js';

/** The `-mode` flag of each tier, as deploy.js buildLegacyArgs turns it into args. */
const FLAGS: Record<Tier, Record<string, boolean>> = {
  compose: { compose: true },
  'compose-ha': { compose: true, ha: true },
  k8s: { k8s: true },
  'k8s-ha': { k8s: true, ha: true },
};

describe('recordedEnv', () => {
  it.each(TIERS as Tier[])('%s: the deployMode and HA flag the writer records', async (tier) => {
    const written = await resolveDeployMode(FLAGS[tier], {});
    const record = recordedEnv(tier);
    expect(record.deployMode).toBe(written.deployMode);
    expect(Boolean((record as { ha?: { enabled?: boolean } }).ha?.enabled)).toBe(written.ha);
    expect(RECORDED_DEPLOY_MODES).toContain(record.deployMode);
    expect(resolveTier(record)).toBe(tier);
    expect(tierOrNull(record)).toBe(tier);
  });

  it('keeps what it is given, merges ha, and never lets it set deployMode', () => {
    const record = recordedEnv('k8s-ha', {
      deployMode: 'k8s-ha',
      region: 'nbg1',
      ha: { primary: { stack: 'prod-standby' } },
    });
    expect(record).toEqual({
      deployMode: 'kubernetes',
      region: 'nbg1',
      secondaryRegion: K8S_HA_STANDBY_REGION,
      ha: {
        enabled: true,
        failoverRegion: K8S_HA_STANDBY_REGION,
        primary: { stack: 'prod-standby' },
      },
    });
    // A standby region given is the one recorded, in both places.
    expect(recordedEnv('k8s-ha', { secondaryRegion: 'fsn1' })).toEqual({
      deployMode: 'kubernetes',
      secondaryRegion: 'fsn1',
      ha: { enabled: true, failoverRegion: 'fsn1' },
    });
    expect(recordedEnv('k8s', { region: 'nbg1' })).toEqual({
      deployMode: 'kubernetes',
      region: 'nbg1',
    });
  });

  it('a record the writer never leaves has no tier', () => {
    for (const deployMode of ['k8s', 'k8s-ha', 'kubernetes-ha', undefined]) {
      expect(tierOrNull({ deployMode, ha: { enabled: true } }), String(deployMode)).toBeNull();
    }
    expect(tierOrNull(null)).toBeNull();
  });
});
