/**
 * The deploy writes the pair once and every reader reads it back.
 *
 * For each tier: the tier's own code builds the deploy result's nodes
 * (composeServerRecord, haPersistPendingConfig, k8sClusterNodes,
 * k8sHaSideNode), the success save's record of them (nodesRecord) becomes the
 * env on disk, and resolvePair / resolvePrimary read it back. On an HA tier,
 * the one role swap (swapHaRoles) then leaves the pair reading swapped.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolvePair, resolvePrimary, serverRole } from '../../../src/lib/cli/resolve-primary.js';
import { readProjectConfigFile, updateProjectConfig } from '../../../src/lib/config.js';
import { COMPOSE_HA_EFFECTS } from '../../../src/lib/deploy/effects/compose-ha.js';
import { composeServerRecord } from '../../../src/lib/deploy/effects/index.js';
import { k8sHaSideNode } from '../../../src/lib/deploy/effects/k8s-ha.js';
import { swapHaRoles } from '../../../src/lib/deploy/failover-guard.js';
import { k8sClusterNodes, nodesRecord } from '../../../src/lib/deploy/orchestrator.js';
import { createTempDir } from '../../_shared/temp-dir.js';

// biome-ignore lint/suspicious/noExplicitAny: tests read deep, untyped JSON out of the writes
type Env = Record<string, any>;

let dir: string | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** A project on disk, cwd pointed at it. */
function seed(env: Env = {}) {
  dir = createTempDir('vc-ha-records-');
  writeFileSync(
    join(dir, '.vibecarbon.json'),
    JSON.stringify({ projectName: 'app', environments: { prod: env } }),
  );
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
}
const onDisk = (): Env => readProjectConfigFile(dir as string).environments.prod;

/** The env the success save writes from a deploy result (orchestrator STEP 6). */
function finalSave(
  tier: string,
  deployMode: string,
  nodes: Env[],
  where: { region: string; secondaryRegion?: string },
) {
  const ha = !!where.secondaryRegion;
  const record = nodesRecord(tier, { nodes }, { ...where, ha, minWorkers: 1 });
  const env: Env = {
    ...onDisk(),
    deployMode,
    region: record.region,
    ...(ha && {
      secondaryRegion: record.secondaryRegion,
      ha: { enabled: true, failoverRegion: where.secondaryRegion, ...record.haSides },
    }),
    servers: record.servers,
    ...(record.floatingIp && { floatingIp: record.floatingIp }),
    ...(record.ingressIp && { ingressIp: record.ingressIp }),
  };
  updateProjectConfig((config: Env) => {
    config.environments.prod = env;
  });
  return onDisk();
}

describe('compose', () => {
  it('the one server is the primary', () => {
    seed();
    const node = composeServerRecord({
      serverIp: '10.0.0.1',
      providerServerId: 42,
      providerServerName: 'app-prod',
      region: 'nbg1',
      serverType: 'cx23',
    });
    const env = finalSave('compose', 'compose', [node], { region: 'nbg1' });
    expect(env.servers).toEqual([
      {
        name: 'master',
        id: 42,
        providerServerName: 'app-prod',
        ip: '10.0.0.1',
        region: 'nbg1',
        serverType: 'cx23',
      },
    ]);
    expect(resolvePrimary(env)).toMatchObject({ ip: '10.0.0.1', entry: env.servers[0] });
    expect(resolvePair(env)).toBeNull();
  });
});

describe('k8s', () => {
  it('the master is the primary; the cluster ingress goes to the top level', () => {
    seed();
    const nodes = k8sClusterNodes(
      {
        masterIp: '10.0.1.1',
        dbIp: '10.0.1.2',
        workerIps: ['10.0.1.3'],
        floatingIp: '10.0.1.100',
      },
      { region: 'nbg1', serverType: 'cx23' },
    );
    const env = finalSave('k8s', 'kubernetes', nodes, { region: 'nbg1' });
    expect(env.servers.map((s: Env) => [s.role, s.ip])).toEqual([
      ['master', '10.0.1.1'],
      ['db', '10.0.1.2'],
      ['worker', '10.0.1.3'],
    ]);
    expect(env.floatingIp).toBe('10.0.1.100');
    expect(env.ingressIp).toBe('10.0.1.100');
    expect(resolvePrimary(env)?.ip).toBe('10.0.1.1');
    expect(resolvePair(env)).toBeNull();
    expect(serverRole(env, env.servers[1])).toBe('db');
  });
});

describe('k8s-ha', () => {
  const side = (stack: string, n: number, region: string) => ({
    stack,
    region,
    masterIp: `10.0.${n}.1`,
    dbIp: `10.0.${n}.2`,
    dbPrivateIp: `10.10.${n}.2`,
    floatingIp: `10.0.${n}.100`,
    masterServerType: 'cx33',
    dbServerType: 'cx23',
    workerServerType: 'cx23',
  });

  function deployed() {
    seed();
    const nodes = [
      k8sHaSideNode('primary', side('prod-primary', 1, 'nbg1'), 'nbg1'),
      k8sHaSideNode('standby', side('prod-standby', 2, 'hel1'), 'hel1'),
    ];
    return finalSave('k8s-ha', 'kubernetes', nodes, { region: 'nbg1', secondaryRegion: 'hel1' });
  }

  it('the pair reads back by role, each cluster record under ha', () => {
    const env = deployed();
    const pair = resolvePair(env);
    expect(pair?.primary).toMatchObject({
      stack: 'prod-primary',
      ip: '10.0.1.1',
      ingressIp: '10.0.1.100',
      dbPrivateIp: '10.10.1.2',
      region: 'nbg1',
    });
    expect(pair?.standby).toMatchObject({ stack: 'prod-standby', ip: '10.0.2.1', region: 'hel1' });
    expect(resolvePrimary(env)?.ip).toBe('10.0.1.1');
    // servers[] carries the stacks, never a role; the top level no ingress.
    expect(env.servers).toEqual([
      { name: 'primary', stack: 'prod-primary', ip: '10.0.1.1', dbIp: '10.0.1.2', region: 'nbg1' },
      { name: 'standby', stack: 'prod-standby', ip: '10.0.2.1', dbIp: '10.0.2.2', region: 'hel1' },
    ]);
    expect(env).not.toHaveProperty('floatingIp');
    expect(env.ha.standbyWorkerSpec).toEqual({ count: 1, serverType: 'cx23' });
  });

  it('after the role swap the pair reads swapped', () => {
    deployed();
    swapHaRoles('prod');
    const env = onDisk();
    expect(resolvePrimary(env)?.ip).toBe('10.0.2.1');
    expect(resolvePair(env)?.standby?.ip).toBe('10.0.1.1');
    expect(serverRole(env, env.servers[0])).toBe('standby');
    expect(env.region).toBe('hel1');
  });
});

describe('compose-ha', () => {
  /** haPersistPendingConfig's nodes: the deploy result the dispatch hands the final save. */
  async function deployed(born: { primary: string; standby: string } = PLAIN) {
    seed({ provider: 'hetzner' });
    const ctx: Env = {
      projectConfig: { projectName: 'app' },
      environment: 'prod',
      envConfig: { provider: 'hetzner' },
      region: 'nbg1',
      standbyRegion: 'hel1',
      serverType: 'cx23',
      standbyServerType: 'cx33',
      primary: { serverId: 1, ip: '10.0.0.1', stack: born.primary },
      standby: { serverId: 2, ip: '10.0.0.2', stack: born.standby },
      services: {},
    };
    await COMPOSE_HA_EFFECTS.haPersistPendingConfig(ctx);
    return finalSave('compose-ha', 'compose-ha', ctx.nodes, {
      region: 'nbg1',
      secondaryRegion: 'hel1',
    });
  }
  const PLAIN = { primary: 'primary', standby: 'standby' };

  it('the pair reads back by role; servers[] names the stacks only', async () => {
    const env = await deployed();
    expect(env.ha).toMatchObject({
      primary: { stack: 'prod-primary' },
      standby: { stack: 'prod-standby' },
    });
    expect(env.servers).toEqual([
      {
        name: 'app-prod-primary',
        stack: 'prod-primary',
        id: 1,
        ip: '10.0.0.1',
        region: 'nbg1',
        serverType: 'cx23',
      },
      {
        name: 'app-prod-standby',
        stack: 'prod-standby',
        id: 2,
        ip: '10.0.0.2',
        region: 'hel1',
        serverType: 'cx33',
      },
    ]);
    expect(resolvePrimary(env)).toMatchObject({ ip: '10.0.0.1', name: 'app-prod-primary' });
    expect(resolvePair(env)?.standby?.entry).toBe(env.servers[1]);
  });

  it('after the role swap the pair reads swapped', async () => {
    await deployed();
    swapHaRoles('prod');
    const env = onDisk();
    expect(resolvePrimary(env)?.ip).toBe('10.0.0.2');
    expect(resolvePair(env)?.standby?.ip).toBe('10.0.0.1');
    expect(env.region).toBe('hel1');
    expect(env.secondaryRegion).toBe('nbg1');
  });

  it('a reconverge deploy keeps the promoted node primary: ha.primary names its birth stack', async () => {
    const env = await deployed({ primary: 'standby', standby: 'primary' });
    expect(env.ha.primary).toEqual({ stack: 'prod-standby' });
    expect(resolvePrimary(env)).toMatchObject({ ip: '10.0.0.1', name: 'app-prod-standby' });
    expect(resolvePair(env)?.standby).toMatchObject({ ip: '10.0.0.2', name: 'app-prod-primary' });
  });
});
