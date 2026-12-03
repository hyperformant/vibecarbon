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
 * One definition of "is HA" (#687 replaced four hand-written reads of the HA
 * bit with the registry). The table is every record shape a tier writes
 * today, named by its writer, plus destroy's record of each deploy shape
 * (envIdentityOf), which a rebuild deploys from. Each must read back as its
 * exact tier, so every "is HA" question asked of it answers right.
 */
describe('every record a tier writes reads back as that tier', () => {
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

  it.each(ALL)('%s: %s', (tier, _writer, record) => {
    expect(tierOrNull(record)).toBe(tier);
    expect(resolveTier(record)).toBe(tier);
  });
});
