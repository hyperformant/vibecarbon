/**
 * The ONE role swap (swapHaRoles, failover-guard.js), for both HA tiers.
 *
 * Two copies merged here. How they differed, and which side each case keeps:
 *
 *   - missing environment: k8s returned quietly with a warning, compose threw.
 *     Both throw now (the swap cannot be saved, so the failover must not
 *     report success).
 *   - missing pair: k8s warned, compose flipped whatever roles servers[] had.
 *     Both throw now: a swap left unsaved reads the roles backwards.
 *   - roles: k8s exchanged ha.primary / ha.standby and flipped servers[] roles;
 *     compose flipped servers[] roles only. Both exchange ha only; servers[]
 *     carries no role.
 *   - regions: k8s exchanged the top-level values, compose read them from the
 *     servers. Both read them from the sides, the old top level as fallback.
 *   - attemptId: compose recorded it, k8s took none. Both record it.
 *   - types: k8s moved the worker records and top-level types; compose has
 *     none, and the swap writes none for it.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolvePair } from '../../../src/lib/cli/resolve-primary.js';
import { readProjectConfigFile } from '../../../src/lib/config.js';
import { swapHaRoles } from '../../../src/lib/deploy/failover-guard.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const SCALE_UP_LIST = [{ name: 'app', namespace: 'vibecarbon', replicas: 2 }];

const k8sHa = () => ({
  deployMode: 'kubernetes',
  region: 'nbg1',
  secondaryRegion: 'ash',
  replication: 'streaming',
  degraded: false,
  ha: {
    enabled: true,
    failoverRegion: 'ash',
    primary: { masterIp: '10.0.0.1', region: 'nbg1', stack: 'e4-primary' },
    standby: { masterIp: '10.0.0.9', region: 'ash', stack: 'e4-standby' },
    standbyWorkerSpec: { count: 2, serverType: 'cx23' },
    scaleUpList: SCALE_UP_LIST,
  },
  servers: [
    { name: 'primary', stack: 'e4-primary', ip: '10.0.0.1', dbIp: '10.0.0.2' },
    { name: 'standby', stack: 'e4-standby', ip: '10.0.0.9', dbIp: '10.0.0.8' },
  ],
});

const composeHa = () => ({
  deployMode: 'compose-ha',
  region: 'nyc3',
  secondaryRegion: 'sfo3',
  serverType: 's-2vcpu-4gb',
  ha: {
    enabled: true,
    failoverRegion: 'sfo3',
    primary: { stack: 'e4-primary' },
    standby: { stack: 'e4-standby' },
  },
  servers: [
    { name: 'app-e4-primary', stack: 'e4-primary', ip: '10.0.1.1', region: 'nyc3' },
    { name: 'app-e4-standby', stack: 'e4-standby', ip: '10.0.1.9', region: 'sfo3' },
  ],
});

describe('swapHaRoles', () => {
  let dir: string;
  afterEach(() => {
    vi.restoreAllMocks();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const seed = (envs: Record<string, unknown>) => {
    dir = createTempDir('vc-swap-');
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({ projectName: 'app', environments: envs }),
    );
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
  };
  const saved = () => readProjectConfigFile(dir).environments.e4;

  it('k8s-ha: swaps stacks + regions wholesale, flags degraded, preserves scale config', () => {
    seed({ e4: k8sHa() });
    swapHaRoles('e4');
    const env = saved();
    // Primary/standby objects swapped wholesale (stack fields ride along).
    expect(env.ha.primary.stack).toBe('e4-standby');
    expect(env.ha.standby.stack).toBe('e4-primary');
    // Top-level regions swapped.
    expect(env.region).toBe('ash');
    expect(env.secondaryRegion).toBe('nbg1');
    expect(env.ha.failoverRegion).toBe('nbg1');
    // Honest DR posture until a reconverge deploy re-establishes streaming.
    expect(env.replication).toBe('degraded');
    expect(env.degraded).toBe(true);
    // Role-agnostic pilot-light config is preserved untouched.
    expect(env.ha.standbyWorkerSpec).toEqual({ count: 2, serverType: 'cx23' });
    expect(env.ha.scaleUpList).toEqual(SCALE_UP_LIST);
  });

  for (const [tier, make] of [
    ['k8s-ha', k8sHa],
    ['compose-ha', composeHa],
  ] as const) {
    it(`${tier}: the pair reads swapped and servers[] is untouched`, () => {
      seed({ e4: make() });
      const before = resolvePair(make());
      swapHaRoles('e4');
      const env = saved();
      const after = resolvePair(env);
      expect(after?.primary?.ip).toBe(before?.standby?.ip);
      expect(after?.standby?.ip).toBe(before?.primary?.ip);
      expect(env.servers).toEqual(make().servers);
      expect(env.lastFailover).toEqual(expect.any(String));
    });

    it(`${tier}: records the failover's attempt id`, () => {
      seed({ e4: make() });
      swapHaRoles('e4', { attemptId: 'a1b2c3d4e5f6' });
      expect(saved().lastAttemptId).toBe('a1b2c3d4e5f6');
    });

    it(`${tier}: throws when the pair is not on record, leaving the file as it was`, () => {
      const { primary: _p, standby: _s, ...ha } = make().ha;
      seed({ e4: { ...make(), ha } });
      expect(() => swapHaRoles('e4')).toThrow(/records no ha\.primary and ha\.standby/);
      expect(saved().ha).toEqual(ha);
      expect(saved()).not.toHaveProperty('lastFailover');
    });
  }

  it('throws on an environment that is not on record (the compose copy did; k8s only warned)', () => {
    seed({ other: composeHa() });
    expect(() => swapHaRoles('e4')).toThrow(/e4 is not in \.vibecarbon\/state\.json/);
  });

  it('compose-ha: regions come from the sides; no type is written', () => {
    const env = composeHa();
    // A top level that disagrees with the servers: the sides win.
    env.region = 'stale';
    seed({ e4: env });
    swapHaRoles('e4');
    const out = saved();
    expect(out.region).toBe('sfo3');
    expect(out.secondaryRegion).toBe('nyc3');
    expect(out.ha.failoverRegion).toBe('nyc3');
    expect(out.ha.primary).toEqual({ stack: 'e4-standby' });
    expect(out.ha.standby).toEqual({ stack: 'e4-primary' });
    for (const key of ['masterServerType', 'dbServerType', 'workerServerType']) {
      expect(out).not.toHaveProperty(key);
    }
    expect(out.serverType).toBe('s-2vcpu-4gb');
  });

  it('a side with no region keeps the old top-level value as fallback', () => {
    const env = k8sHa();
    delete (env.ha.standby as { region?: string }).region;
    seed({ e4: env });
    swapHaRoles('e4');
    // The old secondaryRegion stands in for the promoted side's region.
    expect(saved().region).toBe('ash');
    expect(saved().secondaryRegion).toBe('nbg1');
  });
});
