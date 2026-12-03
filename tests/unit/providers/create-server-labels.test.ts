/**
 * Every provider's createServer, when the name it creates is already taken,
 * reuses that server only when it carries every label the create sends
 * (BaseProvider.findReusableServer). DigitalOcean, Linode, Vultr and Scaleway
 * look the name up before the POST; Hetzner after its uniqueness_error.
 *
 * Names are `<project>-<env>[-role]-new` for scale's replacement, and hyphens
 * make two pairs one name (#651): project `proj-e2` env `primary-new` names a
 * server `proj-e2-primary-new` too. A server taken by its name alone was
 * returned as this create's, and scale deletes the server its create returned
 * when a later step fails (deleteUnusedReplacement). So a same-named server
 * without the labels is refused, by name, and never used or deleted.
 *
 * The last block proves the labels an autoscaled worker is created with, on
 * each provider's encoding, are the ones destroy reaps it by
 * (cleanupAutoscalerWorkers), now that a label-less server is never taken.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupAutoscalerWorkers } from '../../../src/destroy.js';
import { renderCarbonAutoscalerConfig } from '../../../src/lib/deploy/k8s/k3s.js';
import {
  DigitalOceanProvider,
  encodeLabels as doLabels,
} from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { LinodeProvider, encodeLabels as linodeLabels } from '../../../src/lib/providers/linode.js';
import {
  ScalewayProvider,
  encodeLabels as scalewayLabels,
} from '../../../src/lib/providers/scaleway.js';
import { VultrProvider, encodeLabels as vultrLabels } from '../../../src/lib/providers/vultr.js';
import { buildReplacementServerArgs } from '../../../src/scale.js';
import { stubScalewayProject } from '../../_shared/scaleway-project.js';

type Labels = Record<string, string>;
type Row = Record<string, unknown>;

/** Each provider's server row: its name field and its label encoding. */
const PROVIDERS = [
  {
    id: 'hetzner',
    make: () => new HetznerProvider('t'),
    Provider: HetznerProvider,
    row: (name: string, labels: Labels): Row => ({ name, labels }),
    fromCreate: (body: Row): Row => ({ name: body.name, labels: body.labels }),
  },
  {
    id: 'digitalocean',
    make: () => new DigitalOceanProvider('t'),
    Provider: DigitalOceanProvider,
    row: (name: string, labels: Labels): Row => ({ name, tags: doLabels(labels) }),
    fromCreate: (body: Row): Row => ({ name: body.name, tags: body.tags }),
  },
  {
    id: 'linode',
    make: () => new LinodeProvider('t'),
    Provider: LinodeProvider,
    row: (name: string, labels: Labels): Row => ({ label: name, tags: linodeLabels(labels) }),
    fromCreate: (body: Row): Row => ({ label: body.label, tags: body.tags }),
  },
  {
    id: 'vultr',
    make: () => new VultrProvider('t'),
    Provider: VultrProvider,
    row: (name: string, labels: Labels): Row => ({ label: name, tags: vultrLabels(labels) }),
    fromCreate: (body: Row): Row => ({ label: body.label, tags: body.tags }),
  },
  {
    id: 'scaleway',
    make: () => new ScalewayProvider('t'),
    Provider: ScalewayProvider,
    row: (name: string, labels: Labels): Row => ({ name, tags: scalewayLabels(labels) }),
    fromCreate: (body: Row): Row => ({ name: body.name, tags: body.tags }),
  },
] as const;
type Entry = (typeof PROVIDERS)[number];

/**
 * Stub the provider's API around one createServer: the name lookup answers
 * `found` (or rejects with `lookupError`), every POST is recorded, and
 * Hetzner refuses its create POST with uniqueness_error when the name is
 * taken, as its API does. deleteServer is a spy that deletes nothing.
 */
function wire(
  provider: ReturnType<Entry['make']>,
  { found = [] as Row[], lookupError }: { found?: Row[]; lookupError?: Error } = {},
) {
  stubScalewayProject();
  const posts: Row[] = [];
  const p = provider as unknown as Record<string, unknown>;
  const lookup = vi.spyOn(provider, 'findServersByName');
  if (lookupError) lookup.mockRejectedValue(lookupError);
  else lookup.mockResolvedValue(found as never);
  for (const resolver of ['_resolveSshKeyId', '_resolveSshKeyMaterial']) {
    if (typeof p[resolver] === 'function') {
      vi.spyOn(p as Record<string, () => unknown>, resolver).mockImplementation(
        async (entry: unknown) => entry,
      );
    }
  }
  vi.spyOn(provider, 'apiRequest').mockImplementation(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'POST' && typeof init.body === 'string') posts.push(JSON.parse(init.body));
    if (provider instanceof HetznerProvider && (found.length > 0 || lookupError)) {
      return {
        ok: false,
        status: 409,
        json: async () => ({
          error: { code: 'uniqueness_error', message: 'server name is already used' },
        }),
      } as unknown as Response;
    }
    const made = { id: 'new-1' };
    return {
      ok: true,
      status: 201,
      json: async () => ({ ...made, server: made, droplet: made, instance: made, ip: made }),
      text: async () => '',
    } as unknown as Response;
  });
  const deleteServer = vi.spyOn(provider, 'deleteServer').mockResolvedValue(true as never);
  return { posts, lookup, deleteServer };
}

/** POSTs a create sends before it learns the name is taken: Hetzner's refused one. */
const postsBeforeLookup = (provider: object) => (provider instanceof HetznerProvider ? 1 : 0);

/** Scale's replacement for compose-ha env `e2`'s primary, as scale builds it. */
const scaleArgs = (Provider: Entry['Provider']) =>
  buildReplacementServerArgs(Provider, {
    name: 'proj-e2-primary-new',
    serverType: 'type-1',
    region: 'region-1',
    sshKeyId: 'key-1',
    projectName: 'proj',
    environment: 'e2',
  });

const OWNED = { 'managed-by': 'vibecarbon', project: 'proj', environment: 'e2' };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each(PROVIDERS)('$id createServer with its name taken', ({ make, Provider, row }) => {
  it('reuses the server when it carries every label the create sends, and asks strictly', async () => {
    const provider = make();
    // A server may carry more labels than the create sends.
    const own = { id: 'own', ...row('proj-e2-primary-new', { ...OWNED, role: 'primary' }) };
    const { posts, lookup, deleteServer } = wire(provider, { found: [own] });

    const out = await provider.createServer(await scaleArgs(Provider));

    expect(out).toMatchObject({ id: 'own', reused: true });
    expect(lookup).toHaveBeenCalledWith('proj-e2-primary-new', { strict: true });
    expect(posts).toHaveLength(postsBeforeLookup(provider));
    expect(deleteServer).not.toHaveBeenCalled();
  });

  it.each([
    [
      "another project's (project proj-e2, env primary-new)",
      { 'managed-by': 'vibecarbon', project: 'proj-e2', environment: 'primary-new' },
      'project=proj, environment=e2',
    ],
    ["another environment's", { ...OWNED, environment: 'e3' }, 'environment=e2'],
    ['one made by hand with no labels', {}, 'managed-by=vibecarbon, project=proj, environment=e2'],
    ['one without managed-by', { project: 'proj', environment: 'e2' }, 'managed-by=vibecarbon'],
  ])('refuses %s by name, and never uses or deletes it', async (_, labels, lacks) => {
    const provider = make();
    const foreign = { id: 'foreign', ...row('proj-e2-primary-new', labels) };
    const { posts, deleteServer } = wire(provider, { found: [foreign] });

    await expect(provider.createServer(await scaleArgs(Provider))).rejects.toThrow(
      `already has a server named proj-e2-primary-new (id foreign), and it is not this one's ` +
        `to reuse: it lacks the labels ${lacks}.`,
    );
    expect(posts).toHaveLength(postsBeforeLookup(provider));
    expect(deleteServer).not.toHaveBeenCalled();
  });

  it('takes its own when the provider holds two of that name, one foreign', async () => {
    const provider = make();
    const foreign = { id: 'foreign', ...row('proj-e2-primary-new', {}) };
    const own = { id: 'own', ...row('proj-e2-primary-new', OWNED) };
    wire(provider, { found: [foreign, own] });

    expect(await provider.createServer(await scaleArgs(Provider))).toMatchObject({
      id: 'own',
      reused: true,
    });
  });

  it('a lookup that could not read the listing whole rejects, and creates nothing more', async () => {
    const provider = make();
    const lookupError = provider.serverLookupError('proj-e2-primary-new', 500);
    const { posts } = wire(provider, { lookupError });

    await expect(provider.createServer(await scaleArgs(Provider))).rejects.toThrow(
      "couldn't say whether the server proj-e2-primary-new exists",
    );
    expect(posts).toHaveLength(postsBeforeLookup(provider));
  });
});

describe('an empty label set proves nothing', () => {
  it('a create without labels reuses no server of its name', async () => {
    const provider = new DigitalOceanProvider('t');
    wire(provider, { found: [{ id: 'any', name: 'x', tags: [] }] });
    await expect(
      provider.createServer({ name: 'x', region: 'r', serverType: 't', image: 'i' }),
    ).rejects.toThrow('it lacks the labels that prove whose it is');
  });
});

describe.each(PROVIDERS)(
  '$id: an autoscaled worker carries the labels destroy reaps it by',
  ({ id, make, Provider, row, fromCreate }) => {
    it('cleanupAutoscalerWorkers takes the worker as created, and not a bare server of its name', async () => {
      const config = JSON.parse(
        await renderCarbonAutoscalerConfig({
          k3sVersion: 'v1.37.2+k3s1',
          k3sToken: 'token',
          clusterName: 'acme-e2-primary',
          environment: 'e2-primary',
          providerId: id,
          ProviderClass: Provider,
          region: Provider.DEFAULT_REGION,
          workerServerType: Provider.DEFAULT_K8S_NODE_TYPE,
          minWorkers: 1,
          maxWorkers: 2,
        }),
      );
      const pool = config.nodeGroups['worker-pool'];
      const name = 'acme-e2-primary-ca-k3x9q2ab';
      const provider = make();
      const { posts, deleteServer } = wire(provider);
      await provider.createServer({
        name,
        serverType: pool.serverType,
        region: pool.region,
        image: pool.image,
        labels: { ...pool.serverLabels },
        sshKeys: ['key-1'],
      });
      vi.spyOn(provider, 'listServersDetailed').mockResolvedValue({
        items: [
          { id: 'worker', ...fromCreate(posts[0]) },
          { id: 'bare', ...row(name, {}) },
        ],
        complete: true,
      } as never);

      const result = await cleanupAutoscalerWorkers(provider, 'acme-e2-primary', {
        environment: 'e2-primary',
      });

      expect(deleteServer.mock.calls.map(([serverId]) => serverId)).toEqual(['worker']);
      expect(result.deleted).toEqual([name]);
    });
  },
);
