/**
 * backstopResourceListed: the read that may take back a line destroy's
 * sweeps recorded (withdrawGoneSweepLines in src/destroy.js), after a
 * stack's second `pulumi destroy` removed what they could not (e2e run
 * 46477456182: Vultr refused the backstop's VPC delete, and the second pass
 * deleted the VPC).
 *
 * Its answer is trusted to drop a LEAK line, so `false` must mean the
 * provider proved the resource gone: a listing read whole without it, or a
 * read by address that answered not found. Pinned here, per provider:
 *   - the census: every k8s provider answers every kind its sweeps can
 *     record a line for (the by-name backstop's firewall, SSH key and
 *     network on a K8S_DESTROY_BACKSTOP provider; a reserved IP on one that
 *     releases them), and an empty account answers `false`;
 *   - a listing that cannot be read throws, never `false`;
 *   - each kind matches by the identity its delete uses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithRetryMock = vi.fn();
vi.mock('../../../src/lib/fetch-retry.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, fetchWithRetry: (...args: unknown[]) => fetchWithRetryMock(...args) };
});

import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { LinodeProvider, squeezeLinodeLabel } from '../../../src/lib/providers/linode.js';
import { encodeLabel, ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';
import { k8sCensusProviders } from '../../_shared/k8s-built-ahead.js';
import { inTestProject, stubScalewayProject } from '../../_shared/scaleway-project.js';

type Kind = 'firewall' | 'ssh-key' | 'network' | 'reserved-ip';
type Row = Record<string, unknown>;
type Listed = (kind: Kind, name: string, labels?: object) => Promise<boolean>;

/**
 * One page any of the five providers' walkers reads as the whole listing:
 * the collection under any key (Linode's `data` too), and no next page
 * (DigitalOcean's `links`, Vultr's and Hetzner's `meta`, Linode's `pages`).
 */
function page(rows: Row[]) {
  return new Proxy(
    {},
    {
      get: (_t, key) => {
        if (typeof key !== 'string' || key === 'then') return undefined;
        if (key === 'links' || key === 'meta') return {};
        if (key === 'pages' || key === 'page') return 1;
        return rows;
      },
    },
  );
}

const respond = (status: number, body: unknown = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

/** Every GET answers one whole page of what `rowsFor` gives for its URL (none by default). */
function account(rowsFor: (url: string) => Row[] = () => []) {
  fetchWithRetryMock.mockImplementation(async (url: string) => {
    // DigitalOcean reads a reserved IP by address: no rows is its 404.
    if (/\/reserved_ips\/[^/?]+$/.test(url)) {
      return rowsFor(url).length > 0 ? respond(200, { reserved_ip: {} }) : respond(404);
    }
    return respond(200, page(rowsFor(url)));
  });
}

const STACK = { project: 'proj', environment: 'prod' };
function make(Provider: new (token: string) => object): Listed {
  const provider = new Provider('token') as { backstopResourceListed: Listed };
  return provider.backstopResourceListed.bind(provider);
}

beforeEach(() => {
  fetchWithRetryMock.mockReset();
  stubScalewayProject();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** The kinds a provider's k8s destroy sweeps can record a line for. */
function kindsFor(Provider: Record<string, unknown> & { prototype: Record<string, unknown> }) {
  const kinds: Kind[] = [];
  if (Provider.K8S_DESTROY_BACKSTOP === true) kinds.push('firewall', 'ssh-key', 'network');
  if (
    typeof Provider.prototype.deleteReservedIpByAddress === 'function' ||
    typeof Provider.prototype.deleteReservedIpsByLabels === 'function'
  ) {
    kinds.push('reserved-ip');
  }
  return kinds;
}

const CENSUS = k8sCensusProviders('destroy').flatMap(([id, Provider]) =>
  kindsFor(Provider as never).map((kind) => [id, kind, Provider] as const),
);

describe('census: every kind a k8s sweep can record a line for has a read', () => {
  it('covers the four kinds across the five providers', () => {
    expect(CENSUS.map(([id, kind]) => `${id} ${kind}`).sort()).toEqual([
      'digitalocean firewall',
      'digitalocean network',
      'digitalocean reserved-ip',
      'digitalocean ssh-key',
      'hetzner reserved-ip',
      'linode firewall',
      'linode network',
      'linode reserved-ip',
      'linode ssh-key',
      'scaleway firewall',
      'scaleway network',
      'scaleway reserved-ip',
      'scaleway ssh-key',
      'vultr firewall',
      'vultr network',
      'vultr ssh-key',
    ]);
  });

  it.each(CENSUS)('%s %s: an empty account answers false', async (_id, kind, Provider) => {
    account();
    await expect(make(Provider as never)(kind, 'proj-prod-x', STACK)).resolves.toBe(false);
  });

  it.each(CENSUS)('%s %s: a listing that cannot be read throws', async (_id, kind, Provider) => {
    fetchWithRetryMock.mockResolvedValue(respond(503));
    await expect(make(Provider as never)(kind, 'proj-prod-x', STACK)).rejects.toThrow();
  });
});

describe('a kind a provider has no read for throws, never answers', () => {
  it.each([
    ['Vultr: a reserved IP (its k8s clusters have none)', VultrProvider, 'reserved-ip'],
    ['Hetzner: a network (no by-name backstop)', HetznerProvider, 'network'],
    ['Hetzner: a firewall', HetznerProvider, 'firewall'],
  ] as const)('%s', async (_, Provider, kind) => {
    account();
    await expect(make(Provider as never)(kind, 'proj-prod-x')).rejects.toThrow(
      `there's no way to look up a ${kind} by name on`,
    );
  });
});

describe('Vultr, by the identities its deletes use', () => {
  it('a VPC and a firewall group by their description, an SSH key by its name', async () => {
    account((url) => {
      if (url.includes('/vpcs')) return [{ id: '1c0c', description: 'proj-civ3-network' }];
      if (url.includes('/firewalls')) return [{ id: 'fw', description: 'proj-civ3-firewall' }];
      if (url.includes('/ssh-keys')) return [{ id: 'k', name: 'proj-civ3-ewr-key' }];
      return [];
    });
    const listed = make(VultrProvider as never);
    expect(await listed('network', 'proj-civ3-network')).toBe(true);
    expect(await listed('network', 'proj-other-network')).toBe(false);
    expect(await listed('firewall', 'proj-civ3-firewall')).toBe(true);
    expect(await listed('ssh-key', 'proj-civ3-ewr-key')).toBe(true);
    expect(await listed('ssh-key', 'proj-civ3-firewall')).toBe(false);
  });
});

describe('DigitalOcean', () => {
  it('by name from each listing, and a reserved IP by its address', async () => {
    account((url) => {
      if (url.includes('/firewalls')) return [{ id: 1, name: 'proj-prod-firewall' }];
      if (url.includes('/account/keys')) return [{ id: 2, name: 'proj-prod-nyc3-key' }];
      if (url.includes('/vpcs')) return [{ id: 'v', name: 'proj-prod-network' }];
      if (url.endsWith('/reserved_ips/203.0.113.7')) return [{}];
      return [];
    });
    const listed = make(DigitalOceanProvider as never);
    expect(await listed('firewall', 'proj-prod-firewall')).toBe(true);
    expect(await listed('ssh-key', 'proj-prod-nyc3-key')).toBe(true);
    expect(await listed('network', 'proj-prod-network')).toBe(true);
    expect(await listed('reserved-ip', '203.0.113.7')).toBe(true);
    expect(await listed('reserved-ip', '203.0.113.8')).toBe(false);
  });
});

describe('Linode', () => {
  it('a firewall by its squeezed wire label, as findFirewallByName reads it', async () => {
    const long = 'a-project-name-that-is-long-prod-primary-firewall';
    expect(squeezeLinodeLabel(long)).not.toBe(long);
    account((url) =>
      url.includes('/networking/firewalls') ? [{ id: 1, label: squeezeLinodeLabel(long) }] : [],
    );
    expect(await make(LinodeProvider as never)('firewall', long)).toBe(true);
  });

  it('a reserved IPv4 by its address, an SSH key and a VPC by their labels', async () => {
    account((url) => {
      if (url.includes('/networking/reserved/ips')) return [{ address: '203.0.113.7', tags: [] }];
      if (url.includes('/profile/sshkeys')) return [{ id: 3, label: 'proj-prod-us-iad-key' }];
      if (url.includes('/vpcs')) return [{ id: 4, label: 'proj-prod-network' }];
      return [];
    });
    const listed = make(LinodeProvider as never);
    expect(await listed('reserved-ip', '203.0.113.7')).toBe(true);
    expect(await listed('reserved-ip', '203.0.113.8')).toBe(false);
    expect(await listed('ssh-key', 'proj-prod-us-iad-key')).toBe(true);
    expect(await listed('network', 'proj-prod-network')).toBe(true);
  });
});

describe('Scaleway', () => {
  const ours = [encodeLabel('project', 'proj'), encodeLabel('environment', 'prod')];
  const theirs = [encodeLabel('project', 'other'), encodeLabel('environment', 'prod')];

  it("the network is listed while one of that name carries the stack's tags", async () => {
    let tags = ours;
    account((url) =>
      url.includes('/private-networks')
        ? inTestProject([{ id: 'pn', name: 'proj-prod-network', tags }], 'project_id')
        : [],
    );
    const listed = make(ScalewayProvider as never);
    expect(await listed('network', 'proj-prod-network', STACK)).toBe(true);
    // Another stack's network by the same name is not this stack's.
    tags = theirs;
    expect(await listed('network', 'proj-prod-network', STACK)).toBe(false);
  });

  it('a network asked after without the stack throws: no row could be told to be its', async () => {
    account();
    await expect(
      make(ScalewayProvider as never)('network', 'proj-prod-network', {}),
    ).rejects.toThrow('no project and environment');
  });

  it('a security group in one zone, a flexible IP by its address, an SSH key by its name', async () => {
    const zone = (ScalewayProvider as unknown as { _zones: () => string[] })._zones()[0];
    account((url) => {
      if (url.includes(`/zones/${zone}/security_groups`)) {
        return inTestProject([{ id: 'sg', name: 'proj-prod-firewall' }]);
      }
      if (url.includes(`/zones/${zone}/ips`)) {
        return inTestProject([{ id: 'ip', address: '51.15.0.7' }]);
      }
      if (url.includes('/iam/v1alpha1/ssh-keys')) {
        return inTestProject([{ id: 'k', name: 'proj-prod-key' }], 'project_id');
      }
      return [];
    });
    const listed = make(ScalewayProvider as never);
    expect(await listed('firewall', 'proj-prod-firewall')).toBe(true);
    expect(await listed('reserved-ip', '51.15.0.7')).toBe(true);
    expect(await listed('reserved-ip', '51.15.0.8')).toBe(false);
    expect(await listed('ssh-key', 'proj-prod-key')).toBe(true);
  });
});

describe('Hetzner', () => {
  it('a Floating IP by its address', async () => {
    account((url) => (url.includes('/floating_ips') ? [{ id: 9, ip: '203.0.113.7' }] : []));
    const listed = make(HetznerProvider as never);
    expect(await listed('reserved-ip', '203.0.113.7')).toBe(true);
    expect(await listed('reserved-ip', '203.0.113.8')).toBe(false);
  });
});
