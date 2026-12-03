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
 *   labels, never by the network's name or by having no labels
 *   (cleanupAutoscalerWorkers).
 * - A create reuses a server of its name only when it carries every label
 *   the create sends (findReusableServer), on every provider.
 * - A server found by name is deleted only when its labels are ours
 *   (findOwnServerByName), and a refused lookup rejects.
 * - No server is deleted by its name: every server delete in src/ deletes an
 *   id it holds or a server it picked by its labels. The compose sweep took
 *   any server named like the environment's as well, the last such path.
 * - A listing destroy acts on is read whole: a short one throws.
 */
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseAst } from 'vite';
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
import { type AstNode, calleeName, isFunctionNode, walkAst } from '../../_shared/ast-walk.js';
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

  it('takes no label-less server, even alone in the one network of that name, and reads no network', async () => {
    // The pre-Phase-4 fallback took one: the network's name was its proof.
    const unlabelled: Server = { id: 3, name: 'unlabelled', labels: {}, nets: [77] };
    const listNetworksDetailed = vi.fn(async () => ({
      items: [{ id: 77, name: 'a-b-c-network' }],
      complete: true,
    }));
    const provider = fakeProvider([unlabelled], { listNetworksDetailed });
    const result = await cleanupAutoscalerWorkers(provider as never, 'a-b-c', {
      environment: 'c',
    });
    expect(result.deleted).toEqual([]);
    expect(provider.deleteServer).not.toHaveBeenCalled();
    expect(listNetworksDetailed).not.toHaveBeenCalled();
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

  it('skips a server of that name with no labels', async () => {
    const provider = fakeProvider([{ ...server(1, {}), name: 'a-b-c' }]);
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

/**
 * The census over every server delete and create in src/, read as code
 * (vite's parseAst), so a new name-only ownership path fails here. Each
 * delete names how it knows the server is this environment's:
 *
 * - `held-id`: an id it already holds, from state, a scale journal, the create
 *   it just made, or (the autoscaler) a worker its label-scoped listing
 *   adopted. It reads no listing and looks nothing up.
 * - `labels`: a server it picked off a listing or a lookup. It reads the
 *   labels (serverLabels, or findOwnServerByName), and no predicate that reads
 *   a server's labels also reads its name.
 *
 * The compose sweep (sweepEnvironmentServers) took any server named like the
 * environment's too, and handed the name to its predicate: the second rule
 * fails on that shape.
 */
describe('census: no server is deleted by its name', () => {
  const SRC = join(process.cwd(), 'src');
  const parsed = sourceFiles(SRC, { exts: ['.js'] })
    .map((abs) => ({ path: relative(SRC, abs), text: readFileSync(abs, 'utf8') }))
    .filter(({ path }) => !path.startsWith(join('lib', 'providers')))
    .map((f) => ({ ...f, ast: parseAst(f.text) }));

  /**
   * `file#function` for every call of a provider's `method`, by its outermost
   * named function or class method (Node's `net.createServer` is not one).
   */
  const sitesOf = (method: string) => {
    const sites = new Map<string, AstNode>();
    for (const file of parsed) {
      walkAst(file.ast, (n, ancestors) => {
        if (n.type !== 'CallExpression' || calleeName(n) !== method) return;
        const receiver = n.callee.object;
        if (!receiver || !/provider$/i.test(file.text.slice(receiver.start, receiver.end))) return;
        const owner = ancestors.find(
          (a) => (a.type === 'FunctionDeclaration' && a.id) || a.type === 'MethodDefinition',
        );
        const name = owner?.id?.name ?? owner?.key?.name ?? '<module>';
        sites.set(`${file.path}#${name}`, owner);
      });
    }
    return sites;
  };
  const callsIn = (node: AstNode, names: string[]) => {
    const found: string[] = [];
    walkAst(node, (n) => {
      if (n.type === 'CallExpression' && names.includes(calleeName(n) ?? '')) {
        found.push(calleeName(n) as string);
      }
    });
    return found;
  };

  const SERVER_DELETES: Record<string, 'held-id' | 'labels'> = {
    'autoscaler/groups.js#_deleteInBackground': 'held-id',
    'scale.js#scaleServers': 'held-id',
    'scale.js#finishComposeCutover': 'held-id',
    'scale.js#resumeComposeCutover': 'held-id',
    'scale.js#deleteUnusedReplacement': 'held-id',
    'destroy.js#deleteComposeServer': 'labels',
    'destroy.js#cleanupAutoscalerWorkers': 'labels',
    'destroy.js#sweepOrphanedServers': 'labels',
    'lib/destroy/server-sweep.js#sweepEnvironmentServers': 'labels',
  };
  const deletes = sitesOf('deleteServer');
  const LOOKUPS = [
    'listServers',
    'listServersDetailed',
    'findServersByName',
    'findOwnServerByName',
  ];

  it('every server delete in src/ outside the provider classes is on the table', () => {
    expect(parsed.length).toBeGreaterThan(100);
    expect([...deletes.keys()].sort()).toEqual(Object.keys(SERVER_DELETES).sort());
  });

  it.each(Object.entries(SERVER_DELETES).filter(([, how]) => how === 'held-id'))(
    '%s deletes an id it holds: it lists nothing and looks nothing up',
    (site) => {
      expect(callsIn(deletes.get(site), LOOKUPS)).toEqual([]);
    },
  );

  it.each(Object.entries(SERVER_DELETES).filter(([, how]) => how === 'labels'))(
    '%s picks by the labels, and no predicate that reads them reads the name',
    (site) => {
      const fn = deletes.get(site);
      // Each callback that reads a server's labels: what decides ownership.
      const predicates: AstNode[] = [];
      walkAst(fn, (n) => {
        if (isFunctionNode(n) && n !== fn && callsIn(n.body, ['serverLabels']).length > 0) {
          predicates.push(n);
        }
      });
      expect(predicates.length + callsIn(fn, ['findOwnServerByName']).length).toBeGreaterThan(0);
      for (const predicate of predicates) {
        const param = predicate.params[0]?.name;
        const nameReads: string[] = callsIn(predicate.body, ['serverName']);
        walkAst(predicate.body, (n) => {
          if (
            n.type === 'MemberExpression' &&
            !n.computed &&
            n.object?.type === 'Identifier' &&
            n.object.name === param &&
            ['name', 'label'].includes(n.property?.name)
          ) {
            nameReads.push(`${param}.${n.property.name}`);
          }
        });
        expect(nameReads, `${site}, the predicate at offset ${predicate.start}`).toEqual([]);
      }
    },
  );

  it("every server src/ creates outside Pulumi is scale's replacement, with its owner labels, or an autoscaled worker", () => {
    // Pulumi's servers carry the labels by stackIdentity
    // (tests/unit/iac/server-create-timeouts-census.test.ts). Scale's
    // replacement takes buildReplacementServerArgs's, which every provider's
    // sweep reads back (scale-replacement-server-leak.test.ts). An autoscaled
    // worker is reaped by cleanupAutoscalerWorkers, by its cluster labels.
    const creates = sitesOf('createServer');
    expect([...creates.keys()].sort()).toEqual([
      'autoscaler/groups.js#_createInBackground',
      'scale.js#createReplacementServer',
    ]);
    expect(
      callsIn(creates.get('scale.js#createReplacementServer'), ['buildReplacementServerArgs']),
    ).toEqual(['buildReplacementServerArgs']);
  });
});

/**
 * A create that finds its name taken reuses that server only by its labels
 * (BaseProvider.findReusableServer). Each provider's createServer used to
 * look the name up and return the first server called that, whoever's it was,
 * and scale deletes the server its create returned when a later step fails.
 * So no createServer looks a server up by name itself.
 */
describe('census: a create reuses a same-named server only by its labels', () => {
  const DIR = join(process.cwd(), 'src', 'lib', 'providers');
  /** `file -> method node` for every class method called `name` under DIR. */
  const methodsNamed = (name: string) => {
    const found = new Map<string, AstNode>();
    for (const abs of sourceFiles(DIR, { exts: ['.js'] })) {
      walkAst(parseAst(readFileSync(abs, 'utf8')), (n) => {
        if (n.type === 'MethodDefinition' && n.key?.name === name) found.set(relative(DIR, abs), n);
      });
    }
    return found;
  };
  const calls = (node: AstNode, name: string) => {
    const found: AstNode[] = [];
    walkAst(node, (n) => {
      if (n.type === 'CallExpression' && calleeName(n) === name) found.push(n);
    });
    return found;
  };

  it('every createServer asks findReusableServer, and none looks a server up by name itself', () => {
    const creates = methodsNamed('createServer');
    expect([...creates.keys()].sort()).toEqual([
      'base.js',
      'digitalocean.js',
      'hetzner.js',
      'linode.js',
      'scaleway.js',
      'vultr.js',
    ]);
    for (const [file, method] of creates) {
      if (file === 'base.js') continue;
      expect(calls(method, 'findServersByName'), file).toEqual([]);
      expect(calls(method, 'findReusableServer'), file).toHaveLength(1);
    }
  });

  it('findReusableServer asks strictly and compares the labels', () => {
    const [reuse, ...others] = [...methodsNamed('findReusableServer').entries()];
    expect(others).toEqual([]);
    expect(reuse[0]).toBe('base.js');
    const [lookup] = calls(reuse[1], 'findServersByName');
    const options = lookup.arguments[1]?.properties ?? [];
    expect(options.some((p: AstNode) => p.key?.name === 'strict' && p.value?.value === true)).toBe(
      true,
    );
    expect(calls(reuse[1], 'serverLabels')).toHaveLength(1);
    expect(calls(reuse[1], 'labelValue')).toHaveLength(1);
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
