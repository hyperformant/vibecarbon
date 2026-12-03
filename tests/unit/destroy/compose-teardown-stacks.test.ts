/**
 * compose-ha's destroy is compose's (destroyComposeTier) over its two Pulumi
 * stacks, `<env>-primary` and `<env>-standby` (plan.stackEnvs). It had a copy
 * of its own (compose/ha.js destroyComposeHA) that deleted its firewalls and
 * SSH key by name with no check that another project's server claims the name
 * (#651: project `a-b` env `c` and project `a` env `b-c` make the same names),
 * deleted a server found by name without reading its labels, and dropped a
 * failed health check delete. What each side does now, through the real
 * destroy effect against a fake provider:
 *   - stops the stack on every server, then deletes every stack's server at
 *     once, by its recorded id, else strictly by its stack's name;
 *   - each stack's firewall and the pair's one SSH key, each only after
 *     assertNoForeignNameClaim, and no longer the bare-env firewall name
 *     compose's own server would have had;
 *   - the surviving-server sweep reaps what a killed scale left (`-new`), by
 *     its labels, and leaves a server that only shares a name.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempDir } from '../../_shared/temp-dir.js';

type Server = { id: number; name: string; labels: Record<string, string> };

const world = vi.hoisted(() => ({
  servers: [] as Array<{ id: number; name: string; labels: Record<string, string> }>,
  calls: [] as string[],
  failDelete: new Set<number>(),
  /** Holds every server delete until both have started (or 200 ms). */
  deletesStarted: 0,
  /** Per finished delete: how many deletes had started by then. */
  startedWhenDone: [] as number[],
}));

vi.mock('../../../src/lib/providers/index.js', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  const { teardownProvider: fake } = await import('../../_shared/teardown-provider.js');
  function FakeProvider() {
    return fake({
      ctor: FakeProvider,
      methods: {
        listServersDetailed: async () => {
          world.calls.push('listServers');
          return { items: [...world.servers], complete: true };
        },
        serverLabels: (s: Server) => s.labels,
        serverName: (s: Server) => s.name,
        serverRegion: () => null,
        labelValue: (_k: string, v: string) => v,
        findServersByName: async (name: string, opts?: { strict?: boolean }) => {
          world.calls.push(`find ${name}${opts?.strict ? ' strict' : ''}`);
          return world.servers.filter((s) => s.name === name);
        },
        deleteServer: async (id: number) => {
          world.calls.push(`deleteServer ${id}`);
          world.deletesStarted += 1;
          await vi
            .waitFor(() => expect(world.deletesStarted).toBeGreaterThanOrEqual(2), {
              timeout: 200,
            })
            .catch(() => {});
          world.startedWhenDone.push(world.deletesStarted);
          if (world.failDelete.has(id)) throw new Error('HTTP 423: locked');
          world.servers = world.servers.filter((s) => s.id !== id);
          return true;
        },
        deleteFirewallByName: async (name: string) => {
          world.calls.push(`deleteFirewall ${name}`);
          return { deleted: true, everExisted: true, apiError: null };
        },
        deleteSSHKeyByName: async (name: string) => {
          world.calls.push(`deleteSSHKey ${name}`);
          return true;
        },
      },
      serverIdsEmpty: true,
      deleted: (method: string) => {
        world.calls.push(method);
        return { deleted: false, everExisted: false, apiError: null };
      },
    });
  }
  Object.assign(FakeProvider, { NAME: 'FakeCloud', COMPOSE_FLOATING_IP: false });
  return { ...real, providerFor: () => FakeProvider };
});

vi.mock('../../../src/lib/deploy/compose/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  destroyCompose: async (ip: string) => {
    world.calls.push(`stopStack ${ip}`);
  },
}));

const { DESTROY_EFFECTS, planDestroyTargets } = await import('../../../src/destroy.js');
const { createLeakLedger } = await import('../../../src/lib/destroy/leak-ledger.js');
const { sshKeyPathFor } = await import('../../../src/lib/ssh.js');

const spinner = { start: () => {}, stop: () => {}, message: () => {} };
const OURS = (environment: string) => ({
  'managed-by': 'vibecarbon',
  project: 'proj',
  environment,
});

/** A compose-ha environment as persist-pending-config records it. */
function haEnv(servers: object[]) {
  return {
    deployMode: 'compose-ha',
    provider: 'hetzner',
    region: 'nbg1',
    secondaryRegion: 'hel1',
    ha: { enabled: true, primary: { stack: 'e2-primary' }, standby: { stack: 'e2-standby' } },
    servers,
  };
}
const PAIR = [
  { name: 'proj-e2-primary', stack: 'e2-primary', id: 101, ip: '192.0.2.1' },
  { name: 'proj-e2-standby', stack: 'e2-standby', id: 102, ip: '192.0.2.2' },
];

async function destroy(envConfig: Record<string, unknown>) {
  const cwd = createTempDir('vc-compose-teardown-');
  // The deploy key, so the stacks are stopped first (destroyCompose, faked).
  const key = sshKeyPathFor('e2', cwd);
  mkdirSync(dirname(key), { recursive: true });
  writeFileSync(key, 'PRIVATE');
  const results = {
    leaks: createLeakLedger(),
    servers: [] as string[],
    firewalls: [] as string[],
    sshKeys: [] as string[],
    dns: [] as string[],
    healthChecks: [] as string[],
    volumes: [] as string[],
    loadBalancers: [] as string[],
  };
  const ctx = {
    plan: planDestroyTargets(envConfig, { projectName: 'proj' }, 'e2'),
    envConfig,
    projectConfig: { projectName: 'proj' },
    environment: 'e2',
    providerToken: 'tok',
    results,
    spinner,
    tracker: { spinner: () => spinner },
    cwd,
    args: {},
  };
  await (
    DESTROY_EFFECTS as Record<string, (c: unknown, a: unknown) => Promise<void>>
  ).destroyComposeServices(ctx, {});
  const lines = results.leaks.entries.map(
    (e: { severity: string; resourceClass: string; resource: string; reason: string }) => e,
  );
  return { results, lines };
}

beforeEach(() => {
  world.servers = [
    { id: 101, name: 'proj-e2-primary', labels: OURS('e2-primary') },
    { id: 102, name: 'proj-e2-standby', labels: OURS('e2-standby') },
  ];
  world.calls.length = 0;
  world.failDelete.clear();
  world.deletesStarted = 0;
  world.startedWhenDone.length = 0;
});

describe('compose-ha destroy: the compose teardown over both stacks', () => {
  it('stops both stacks, deletes both servers at once, then each stack firewall and the shared key', async () => {
    const { results, lines } = await destroy(haEnv(PAIR));
    expect(world.calls.filter((c) => !c.startsWith('listServers'))).toEqual([
      'stopStack 192.0.2.1',
      'stopStack 192.0.2.2',
      'deleteServer 101',
      'deleteServer 102',
      'deleteFirewall proj-e2-primary-firewall',
      'deleteFirewall proj-e2-standby-firewall',
      'deleteSSHKey proj-e2-key',
    ]);
    // Both deletes ran at once: each saw the other started before it finished.
    expect(world.startedWhenDone).toEqual([2, 2]);
    // Never the bare-env name, which is single compose's firewall.
    expect(world.calls).not.toContain('deleteFirewall proj-e2-firewall');
    expect(results.firewalls).toEqual(['proj-e2-primary-firewall', 'proj-e2-standby-firewall']);
    expect(results.sshKeys).toEqual(['proj-e2-key']);
    expect(results.servers).toEqual(['vps-192.0.2.1', 'vps-192.0.2.2']);
    expect(lines).toEqual([]);
  });

  it('a server with no id on record is found strictly by its own stack name, before the sweep', async () => {
    const { lines } = await destroy(haEnv([PAIR[0], { ...PAIR[1], id: undefined }]));
    const found = world.calls.indexOf('find proj-e2-standby strict');
    expect(found).toBeGreaterThan(-1);
    expect(world.calls.indexOf('deleteServer 102')).toBeGreaterThan(found);
    expect(world.calls.indexOf('deleteServer 102')).toBeLessThan(
      world.calls.indexOf('listServers'),
    );
    expect(lines).toEqual([]);
  });

  it("another pair's server that makes a stack's name stops that firewall and the key, never the rest", async () => {
    // Project `proj-e2` env `primary` makes `proj-e2-primary` too.
    world.servers.push({
      id: 900,
      name: 'other-box',
      labels: { project: 'proj-e2', environment: 'primary' },
    });
    const { results, lines } = await destroy(haEnv(PAIR));
    expect(world.calls).not.toContain('deleteFirewall proj-e2-primary-firewall');
    expect(world.calls).toContain('deleteFirewall proj-e2-standby-firewall');
    expect(world.calls).not.toContain('deleteSSHKey proj-e2-key');
    expect(results.firewalls).toEqual(['proj-e2-standby-firewall']);
    expect(lines.map((l) => [l.resourceClass, l.resource])).toEqual([
      ['firewall', 'proj-e2-primary-firewall'],
      ['ssh-key', 'proj-e2-key'],
    ]);
    for (const line of lines)
      expect(line.reason).toMatch(/is not deleted by name: server other-box/);
    expect(world.calls).not.toContain('deleteServer 900');
  });

  it('a failed server delete is a leak line, and the rest of the teardown still runs', async () => {
    world.failDelete.add(101);
    const { results, lines } = await destroy(haEnv(PAIR));
    expect(lines.filter((l) => l.resourceClass === 'server')).toEqual([
      expect.objectContaining({
        severity: 'leak',
        resource: expect.stringContaining('101'),
        reason: 'delete failed: HTTP 423: locked',
      }),
    ]);
    expect(results.firewalls).toEqual(['proj-e2-primary-firewall', 'proj-e2-standby-firewall']);
    expect(results.sshKeys).toEqual(['proj-e2-key']);
  });

  it("a killed scale's -new server is reaped by the sweep, labelled with the plain environment", async () => {
    world.servers.push({ id: 301, name: 'proj-e2-primary-new', labels: OURS('e2') });
    const { results, lines } = await destroy(haEnv(PAIR));
    expect(world.calls).toContain('deleteServer 301');
    expect(results.servers).toContain('proj-e2-primary-new');
    expect(lines).toEqual([]);
  });

  it('a server named like the pair but not labelled for it is left standing, whoever made it', async () => {
    world.servers.push(
      // Project `proj-e2` env `standby-new` makes `proj-e2-standby-new` too.
      {
        id: 901,
        name: 'proj-e2-standby-new',
        labels: { 'managed-by': 'vibecarbon', project: 'proj-e2', environment: 'standby-new' },
      },
      // Made by hand, with no labels.
      { id: 902, name: 'proj-e2-primary-new', labels: {} },
    );
    const { lines } = await destroy(haEnv(PAIR));
    expect(world.calls).toContain('listServers');
    expect(world.calls).not.toContain('deleteServer 901');
    expect(world.calls).not.toContain('deleteServer 902');
    expect(lines).toEqual([]);
  });
});
