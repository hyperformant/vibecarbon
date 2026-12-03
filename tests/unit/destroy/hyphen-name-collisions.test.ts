/**
 * Names are `<project>-<env>-...`, so hyphens make different pairs the same
 * name: project `a-b` env `c` and project `a` env `b-c` both make `a-b-c`.
 * A destroy by name must never take the other pair's resource.
 *
 * - A firewall, VPC or SSH key by a name another pair's server also makes is
 *   not deleted by name (assertNoForeignNameClaim); destroy reports it
 *   unverified. DigitalOcean and Vultr keep both, and these three resources
 *   carry no project or environment of their own, so the servers' labels
 *   (project and environment as separate fields) are the proof.
 * - An autoscaled worker is ours only by its `cluster` AND `environment`
 *   labels, never by the network's name (cleanupAutoscalerWorkers).
 * - A server found by name is deleted only when its labels are ours
 *   (findOwnServerByName), and a refused lookup rejects.
 * - A listing destroy acts on is read whole: a short one throws.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  cleanupAutoscalerWorkers,
  planK8sBackstopTargets,
  sweepK8sBackstopTargets,
} from '../../../src/destroy.js';
import { createLeakLedger } from '../../../src/lib/destroy/leak-ledger.js';
import {
  assertNoForeignNameClaim,
  findOwnServerByName,
} from '../../../src/lib/destroy/name-claims.js';
import { sourceFiles } from '../../_shared/source-files.js';

type Server = { id: number; name: string; labels: Record<string, string>; nets?: number[] };

/** A provider that stores labels verbatim and lists `servers` whole. */
function fakeProvider(servers: Server[], extra: object = {}) {
  const deleteServer = vi.fn(async () => true);
  return {
    deleteServer,
    NAME: 'Fake',
    listServersDetailed: async () => ({ items: servers, complete: true }),
    listNetworksDetailed: async () => ({ items: [], complete: true }),
    serverLabels: (s: Server) => s.labels,
    serverName: (s: Server) => s.name,
    serverNetworkIds: (s: Server) => s.nets ?? [],
    serverVolumeIds: () => [],
    labelValue: (_k: string, v: string) => v,
    findServersByName: async (name: string) => servers.filter((s) => s.name === name),
    ...extra,
  };
}

/** `a-b` env `c` is the destroyer; `a` env `b-c` is the other pair. */
const OURS = { project: 'a-b', environment: 'c' };
const THEIRS = { project: 'a', environment: 'b-c' };
const server = (id: number, labels: Record<string, string>): Server => ({
  id,
  name: `srv-${id}`,
  labels,
});

describe('assertNoForeignNameClaim', () => {
  it("throws when another pair's server makes the same name", async () => {
    const provider = fakeProvider([server(1, THEIRS)]);
    await expect(
      assertNoForeignNameClaim(provider, 'a-b', ['c'], 'firewall a-b-c-firewall'),
    ).rejects.toThrow(/firewall a-b-c-firewall is not deleted by name: server srv-1 \(project a/);
  });

  it("throws on another pair's autoscaled worker, which carries cluster and environment", async () => {
    const worker = server(2, {
      'cluster-autoscaler/node': 'worker-pool',
      cluster: 'a-b-c',
      environment: 'b-c',
    });
    await expect(
      assertNoForeignNameClaim(fakeProvider([worker]), 'a-b', ['c'], 'VPC a-b-c-network'),
    ).rejects.toThrow(/environment b-c/);
  });

  it('passes for this environment own servers and for unrelated ones', async () => {
    const provider = fakeProvider([
      server(1, OURS),
      server(2, { project: 'other', environment: 'prod' }),
      server(3, {}),
    ]);
    await expect(
      assertNoForeignNameClaim(provider, 'a-b', ['c'], 'SSH key a-b-c-key'),
    ).resolves.toBeUndefined();
  });

  it('throws when the servers cannot be read whole, never passing on a short list', async () => {
    const provider = fakeProvider([], {
      listServersDetailed: async () => ({ items: [], complete: false, status: 500 }),
    });
    await expect(assertNoForeignNameClaim(provider, 'a-b', ['c'], 'x')).rejects.toThrow(
      'the server listing could not be read whole (HTTP 500)',
    );
  });
});

describe('the k8s backstop sweep with a colliding name', () => {
  const sweep = async (servers: Server[]) => {
    const deleteFirewallByName = vi.fn(async () => ({
      deleted: true,
      everExisted: true,
      apiError: null,
    }));
    const deleteSSHKeyByName = vi.fn(async () => true);
    const deleteNetworkByName = vi.fn(async () => ({
      deleted: true,
      everExisted: true,
      apiError: null,
    }));
    const provider = fakeProvider(servers, {
      deleteFirewallByName,
      deleteSSHKeyByName,
      deleteNetworkByName,
      constructor: { NAME: 'Fake', K8S_DESTROY_BACKSTOP: true },
    });
    const results = {
      firewalls: [] as string[],
      sshKeys: [] as string[],
      leaks: createLeakLedger(),
      unreleasedReservedIps: [] as string[],
    };
    await sweepK8sBackstopTargets({
      provider,
      targets: planK8sBackstopTargets({
        plan: { tier: 'k8s', stackEnvs: ['c'] },
        envConfig: { region: 'nyc3' },
        projectConfig: { projectName: 'a-b' },
      }),
      results,
      s: { start: () => {}, stop: () => {}, message: () => {} },
      projectName: 'a-b',
      environment: 'c',
    });
    return { results, deleteFirewallByName, deleteSSHKeyByName, deleteNetworkByName };
  };

  it("deletes nothing by name while the other pair's server makes the same name, and says so", async () => {
    const { results, ...deletes } = await sweep([server(1, THEIRS)]);
    expect(deletes.deleteFirewallByName).not.toHaveBeenCalled();
    expect(deletes.deleteSSHKeyByName).not.toHaveBeenCalled();
    expect(deletes.deleteNetworkByName).not.toHaveBeenCalled();
    const lines = results.leaks.entries.map((e: { resourceClass: string; severity: string }) => [
      e.resourceClass,
      e.severity,
    ]);
    expect(lines).toEqual(
      expect.arrayContaining([
        ['firewall', 'unverified'],
        ['ssh-key', 'unverified'],
        ['network', 'unverified'],
      ]),
    );
    expect(results.leaks.entries[0].reason).toContain('may be that project');
  });

  it('still deletes this environment own resources when only its own servers are left', async () => {
    const { results, ...deletes } = await sweep([server(1, OURS)]);
    expect(deletes.deleteFirewallByName).toHaveBeenCalledOnce();
    expect(deletes.deleteSSHKeyByName).toHaveBeenCalledOnce();
    expect(deletes.deleteNetworkByName).toHaveBeenCalledOnce();
    expect(results.leaks.entries).toHaveLength(0);
  });
});

describe('cleanupAutoscalerWorkers', () => {
  const worker = (id: number, labels: Record<string, string>): Server => ({
    id,
    name: `w-${id}`,
    labels: { 'cluster-autoscaler/node': 'worker-pool', ...labels },
    nets: [77],
  });

  it("deletes this pair's workers and leaves the same-named cluster's other pair alone", async () => {
    const mine = worker(1, { cluster: 'a-b-c', environment: 'c' });
    const theirs = worker(2, { cluster: 'a-b-c', environment: 'b-c' });
    const provider = fakeProvider([mine, theirs]);
    const result = await cleanupAutoscalerWorkers(provider as never, 'a-b-c', {
      environment: 'c',
    });
    expect(result.deleted).toEqual(['w-1']);
    expect(provider.deleteServer.mock.calls.map(([id]) => id)).toEqual([1]);
  });

  it('never takes the legacy network fallback when two networks share the name', async () => {
    const legacy: Server = { id: 3, name: 'legacy', labels: {}, nets: [77] };
    const provider = fakeProvider([legacy], {
      listNetworksDetailed: async () => ({
        items: [
          { id: 77, name: 'a-b-c-network' },
          { id: 78, name: 'a-b-c-network' },
        ],
        complete: true,
      }),
    });
    const result = await cleanupAutoscalerWorkers(provider as never, 'a-b-c', {
      environment: 'c',
    });
    expect(result.deleted).toEqual([]);
    expect(provider.deleteServer).not.toHaveBeenCalled();
  });

  it('still takes a label-less pre-Phase-4 worker in the one network of that name', async () => {
    const legacy: Server = { id: 3, name: 'legacy', labels: {}, nets: [77] };
    const provider = fakeProvider([legacy], {
      listNetworksDetailed: async () => ({
        items: [{ id: 77, name: 'a-b-c-network' }],
        complete: true,
      }),
    });
    const result = await cleanupAutoscalerWorkers(provider as never, 'a-b-c', {
      environment: 'c',
    });
    expect(result.deleted).toEqual(['legacy']);
  });

  it('throws on a server listing it could not read whole, so destroy never runs past workers it cannot see', async () => {
    const provider = fakeProvider([], {
      listServersDetailed: async () => ({ items: [], complete: false, status: 503 }),
    });
    await expect(
      cleanupAutoscalerWorkers(provider as never, 'a-b-c', { environment: 'c' }),
    ).rejects.toThrow('the server listing could not be read whole (HTTP 503)');
  });
});

describe('findOwnServerByName', () => {
  it("skips a server of that name that is the other pair's", async () => {
    const provider = fakeProvider([{ ...server(1, THEIRS), name: 'a-b-c' }]);
    expect(await findOwnServerByName(provider, 'a-b', 'c', 'a-b-c')).toBeUndefined();
  });

  it('finds this environment own server', async () => {
    const provider = fakeProvider([{ ...server(1, OURS), name: 'a-b-c' }]);
    expect((await findOwnServerByName(provider, 'a-b', 'c', 'a-b-c'))?.id).toBe(1);
  });

  it('asks strictly, so a refused lookup rejects instead of reading as "not found"', async () => {
    const findServersByName = vi.fn(async (_n: string, o?: { strict?: boolean }) => {
      if (o?.strict)
        throw new Error("couldn't say whether the server exists: it answered HTTP 500");
      return [];
    });
    const provider = fakeProvider([], { findServersByName });
    await expect(findOwnServerByName(provider, 'a-b', 'c', 'a-b-c')).rejects.toThrow('HTTP 500');
  });
});

/**
 * The census reads every source file outside the provider classes (which
 * implement these methods), so a delete by name anywhere is held to the same
 * check. compose-ha's own destroy (compose/ha.js) once deleted its firewalls
 * and SSH key by name with no check, outside the destroy.js-only census;
 * it is now compose's teardown in destroy.js.
 */
describe('census: every delete by name in src/ checks for a foreign claim first', () => {
  const SRC = join(process.cwd(), 'src');
  const files = sourceFiles(SRC, { exts: ['.js'], relativeTo: process.cwd() })
    .filter((f) => !f.startsWith(join('src', 'lib', 'providers')))
    .map((file) => ({ file, source: readFileSync(join(process.cwd(), file), 'utf8') }));
  const BY_NAME = ['deleteFirewallByName', 'deleteSSHKeyByName', 'deleteNetworkByName'];
  const calls = (re: RegExp) =>
    files.flatMap(({ file, source }) =>
      [...source.matchAll(re)].map((m) => ({ file, source, at: m.index ?? 0 })),
    );

  it('reads the whole tree, and destroy.js is the one file that deletes by name', () => {
    expect(files.length).toBeGreaterThan(100);
    const deleters = new Set(
      calls(new RegExp(`\\.(${BY_NAME.join('|')})\\(`, 'g')).map((c) => c.file),
    );
    expect([...deleters]).toEqual([join('src', 'destroy.js')]);
  });

  it('cleanupLoadBalancers checks for a foreign claim before it matches anything', () => {
    const source = readFileSync(join(SRC, 'destroy.js'), 'utf8');
    const body = source.slice(source.indexOf('async function cleanupLoadBalancers'));
    expect(body.indexOf('assertNoForeignNameClaim(')).toBeGreaterThan(0);
    expect(body.indexOf('assertNoForeignNameClaim(')).toBeLessThan(
      body.indexOf('deleteLoadBalancer('),
    );
  });

  it.each(BY_NAME)('%s is only called after assertNoForeignNameClaim', (method) => {
    const found = calls(new RegExp(`\\.${method}\\(`, 'g'));
    expect(found.length).toBeGreaterThan(0);
    for (const { file, source, at } of found) {
      const before = source.slice(Math.max(0, at - 400), at);
      expect(before, `${method} at ${file} offset ${at}`).toContain('assertNoForeignNameClaim(');
    }
  });

  it('looks no server up by bare name: every lookup asks strictly, and reads the labels', () => {
    const found = calls(/\.findServersByName\(/g);
    expect(found.map((c) => c.file).sort()).toEqual([
      join('src', 'lib', 'destroy', 'name-claims.js'),
      join('src', 'lib', 'iac', 'state-pending.js'),
    ]);
    for (const { file, source, at } of found) {
      const call = source.slice(at, source.indexOf(')', at) + 1);
      expect(call, file).toMatch(/\{ strict: true \}/);
      expect(source.slice(at, at + 600), file).toMatch(/serverLabels\(/);
    }
  });
});

describe('cleanupLoadBalancers', () => {
  it('throws on a load balancer listing it could not read whole, never "no load balancers"', async () => {
    const { cleanupLoadBalancers } = await import('../../../src/destroy.js');
    const provider = fakeProvider([], {
      listNetworks: async () => [],
      listLoadBalancersDetailed: async () => ({ items: [], complete: false, status: 500 }),
    });
    await expect(cleanupLoadBalancers(provider as never, 'a-b', 'c')).rejects.toThrow(
      'the load balancer listing could not be read whole (HTTP 500)',
    );
  });

  it("deletes nothing by name or cluster label while the other pair's server makes the same name", async () => {
    const { cleanupLoadBalancers } = await import('../../../src/destroy.js');
    const deleteLoadBalancer = vi.fn(async () => true);
    const provider = fakeProvider([server(1, THEIRS)], {
      listNetworks: async () => [],
      listLoadBalancersDetailed: async () => ({
        items: [{ id: 9, name: 'a-b-c-lb', labels: { 'kubernetes.io/cluster/a-b-c': 'owned' } }],
        complete: true,
      }),
      deleteLoadBalancer,
    });
    await expect(cleanupLoadBalancers(provider as never, 'a-b', 'c')).rejects.toThrow(
      /load balancers is not deleted by name/,
    );
    expect(deleteLoadBalancer).not.toHaveBeenCalled();
  });

  it('matches no network by a name two networks share', async () => {
    const { cleanupLoadBalancers } = await import('../../../src/destroy.js');
    const deleteLoadBalancer = vi.fn(async () => true);
    const provider = fakeProvider([], {
      listNetworks: async () => [
        { id: 1, name: 'a-b-c-network' },
        { id: 2, name: 'a-b-c-network' },
      ],
      listLoadBalancersDetailed: async () => ({
        items: [{ id: 9, name: 'ccm-uid', labels: {}, private_net: [{ network_id: 1 }] }],
        complete: true,
      }),
      deleteLoadBalancer,
    });
    const { deleted } = await cleanupLoadBalancers(provider as never, 'a-b', 'c');
    expect(deleted).toEqual([]);
    expect(deleteLoadBalancer).not.toHaveBeenCalled();
  });
});
