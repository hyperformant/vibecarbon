/**
 * The tier registry's traits (src/lib/deploy/tier-registry.js), and the proof
 * that "is HA" read through it answers as the hand-written reads it replaced.
 */
import { describe, expect, it } from 'vitest';
import {
  hasWriteFence,
  isComposeTier,
  isHATier,
  isK8sTier,
  resolveTier,
  runtimeOf,
  TIERS,
  tierOrNull,
} from '../../../../src/lib/deploy/tier-registry.js';
import { envIdentityOf } from '../../../../src/lib/env-identity.js';

describe('every trait of every tier', () => {
  const TRAITS = {
    compose: { runtime: 'compose', ha: false, compose: true, k8s: false, writeFence: true },
    'compose-ha': { runtime: 'compose', ha: true, compose: true, k8s: false, writeFence: true },
    k8s: { runtime: 'k8s', ha: false, compose: false, k8s: true, writeFence: false },
    'k8s-ha': { runtime: 'k8s', ha: true, compose: false, k8s: true, writeFence: true },
  };
  const traitsOf = (tier: unknown) => ({
    runtime: runtimeOf(tier),
    ha: isHATier(tier),
    compose: isComposeTier(tier),
    k8s: isK8sTier(tier),
    writeFence: hasWriteFence(tier),
  });

  it('names the four tiers, in order', () => {
    expect(TIERS).toEqual(['compose', 'compose-ha', 'k8s', 'k8s-ha']);
  });

  it.each(Object.entries(TRAITS))('%s', (tier, traits) => {
    expect(traitsOf(tier)).toEqual(traits);
  });

  it('a value that is no tier id has none', () => {
    const none = { runtime: null, ha: false, compose: false, k8s: false, writeFence: false };
    for (const value of [null, undefined, '', 'kubernetes', 'k8s-HA', 'constructor', '__proto__']) {
      expect(traitsOf(value), String(value)).toEqual(none);
    }
  });
});

/**
 * One definition of "is HA". Each read below took the HA bit straight
 * off the config, four ways; each now asks the registry. The table is every
 * record shape a tier writes today, named by its writer, and for each one the
 * new answer equals the old. A shape no tier writes (a bare `ha: true`, an
 * `ha.enabled` with no deployMode) is not in it: there the old reads disagreed
 * with each other too.
 */
describe('"is HA" through the registry answers as the reads it replaced', () => {
  const standby = 'hel1';
  /** [tier, writer, the record]. */
  const SHAPES: Array<[string, string, Record<string, unknown>]> = [
    [
      'compose',
      'deploy, the skeleton and final saves',
      {
        deployMode: 'compose',
        status: 'deployed',
        region: 'fsn1',
        servers: [{ name: 'prod', ip: '1.1.1.1', role: 'primary' }],
      },
    ],
    [
      'compose',
      "scale's cutover (write-fence.js writeWriteFenceMarker)",
      {
        deployMode: 'compose',
        region: 'fsn1',
        ha: { writeFence: { ip: '1.1.1.1', source: 'scale', at: 't' } },
      },
    ],
    [
      'compose-ha',
      'deploy, the skeleton save',
      {
        deployMode: 'compose-ha',
        status: 'deploying',
        secondaryRegion: standby,
        ha: { enabled: true, failoverRegion: standby, pendingStandby: { region: standby } },
      },
    ],
    [
      'compose-ha',
      'deploy, haFinalizeConfig',
      {
        deployMode: 'compose-ha',
        status: 'deployed',
        secondaryRegion: standby,
        ha: { enabled: true, failoverRegion: standby, systemIdentifier: '1', backupFence: {} },
      },
    ],
    [
      'compose-ha',
      'failover, mid-flight (the fence and the journal)',
      {
        deployMode: 'compose-ha',
        secondaryRegion: standby,
        ha: { enabled: true, failoverRegion: standby, writeFence: {}, failoverInFlight: {} },
      },
    ],
    [
      'compose-ha',
      'failover, the role swap (compose/ha.js)',
      {
        deployMode: 'compose-ha',
        secondaryRegion: 'fsn1',
        ha: { enabled: true, failoverRegion: 'fsn1' },
        lastFailover: {},
      },
    ],
    [
      'k8s',
      'deploy, the skeleton and final saves',
      {
        deployMode: 'kubernetes',
        status: 'deployed',
        region: 'fsn1',
        ingressIp: '1.1.1.1',
        servers: [{ name: 'master', ip: '1.1.1.1', role: 'master' }],
      },
    ],
    [
      'k8s-ha',
      'deploy, the skeleton save',
      {
        deployMode: 'kubernetes',
        status: 'deploying',
        secondaryRegion: standby,
        ha: { enabled: true, failoverRegion: standby },
      },
    ],
    [
      'k8s-ha',
      'deploy, the final save',
      {
        deployMode: 'kubernetes',
        status: 'deployed',
        secondaryRegion: standby,
        ha: {
          enabled: true,
          failoverRegion: standby,
          primary: { masterIp: '1.1.1.1' },
          standby: { masterIp: '2.2.2.2' },
          scaleUpList: [],
        },
      },
    ],
    [
      'k8s-ha',
      'failover -abort (failover-abort.js)',
      {
        deployMode: 'kubernetes',
        secondaryRegion: standby,
        replication: 'degraded',
        ha: { enabled: true, failoverRegion: standby, discardableStandby: {} },
      },
    ],
  ];
  // destroy's record of each (envIdentityOf), which a rebuild deploys from.
  const ALL = [
    ...SHAPES,
    ...SHAPES.filter(([, writer]) => writer.startsWith('deploy')).map(
      ([tier, writer, record]): [string, string, Record<string, unknown>] => [
        tier,
        `destroy's record of ${writer}`,
        envIdentityOf(record),
      ],
    ),
  ];

  // biome-ignore lint/suspicious/noExplicitAny: a record as the reads took it.
  type Read = (c: any) => boolean;
  const restoreStatusOld: Read = (c) => !!(c.ha?.enabled || c.ha === true || c.secondaryRegion);
  const scenarioOld: Read = (c) => !!(c.ha?.enabled || c.ha === true);
  const registry: Read = (c) => isHATier(tierOrNull(c));
  /** [the read, the old answer, the new one]. */
  const READS: Array<[string, Read, Read]> = [
    ['restore.js assertK8sRestoreTargets and runK8sRestore', restoreStatusOld, registry],
    ['status.js checkReplication', restoreStatusOld, registry],
    ['failover.js detectScenario', scenarioOld, registry],
    [
      "failover.js's production gate",
      (c) => tierOrNull(c) === 'compose-ha' || scenarioOld(c),
      registry,
    ],
    // scaleK8s's parsed.tier is resolveTier(envConfig) (scale's dispatch).
    ["scale.js scaleK8s's recorded types", (c) => !!c.ha?.enabled, (c) => isHATier(resolveTier(c))],
    [
      "scale.js scaleK8s's region lines",
      (c) => !!(c.ha?.enabled && c.secondaryRegion),
      (c) => isHATier(resolveTier(c)) && !!c.secondaryRegion,
    ],
  ];

  const CASES = READS.flatMap(([site, was, now]) =>
    ALL.map(([tier, writer, record]) => ({ site, tier, writer, record, was, now })),
  );
  it.each(CASES)('$site: $tier, $writer', ({ tier, record, was, now }) => {
    expect(now(record)).toBe(was(record));
    expect(now(record)).toBe(isHATier(tier));
  });
});
