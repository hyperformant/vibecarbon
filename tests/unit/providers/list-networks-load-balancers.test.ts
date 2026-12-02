/**
 * What listNetworks and listLoadBalancers answer when a read fails, on every
 * provider. Both are the bare-array form of a *Detailed walk, and the five
 * providers do not agree on a walk that failed part way:
 *
 *   - Hetzner, DigitalOcean and Linode answer the pages already read;
 *   - Vultr and Scaleway answer [] once any read came back with an HTTP
 *     error, dropping what they had read.
 *
 * The first three are the same function and share BaseProvider's. Vultr's
 * and Scaleway's stay their own: making them agree would change what
 * destroy's network lookup and the autoscaler's see after a failed read.
 *
 * Recorded from each provider's own method before the three became the
 * base's, against a fake API that speaks each provider's pagination.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithRetryMock = vi.fn();
vi.mock('../../../src/lib/fetch-retry.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  fetchWithRetry: (...args: unknown[]) => fetchWithRetryMock(...args),
}));

import { PROVIDERS } from '../../../src/lib/providers/index.js';
import { inTestProject, stubScalewayProject } from '../../_shared/scaleway-project.js';

const READS: Record<number, object[]> = { 1: [{ id: 'a' }], 2: [{ id: 'b' }] };

type Read = { nth: number; body: (rows: object[]) => unknown };
const pageOf = (url: string) => Number(new URL(url).searchParams.get('page'));

// Which read a request is (1, 2, or 3 for any later one, which has no rows),
// and the body its rows come back in.
const API: Record<string, (url: string) => Read> = {
  hetzner: (url) => {
    const key = url.includes('/networks') ? 'networks' : 'load_balancers';
    const nth = pageOf(url);
    return {
      nth,
      body: (rows) => ({ [key]: rows, meta: { pagination: { next_page: nth === 1 ? 2 : null } } }),
    };
  },
  digitalocean: (url) => {
    const key = url.includes('/vpcs') ? 'vpcs' : 'load_balancers';
    const nth = pageOf(url);
    return {
      nth,
      body: (rows) => ({ [key]: rows, links: nth === 1 ? { pages: { next: 'more' } } : {} }),
    };
  },
  linode: (url) => {
    const nth = pageOf(url);
    return { nth, body: (rows) => ({ data: rows, page: nth, pages: 2 }) };
  },
  vultr: (url) => {
    const key = url.includes('/vpcs') ? 'vpcs' : 'load_balancers';
    const nth = new URL(url).searchParams.get('cursor') ? 2 : 1;
    return {
      nth,
      body: (rows) => ({ [key]: rows, meta: { links: { next: nth === 1 ? 'c2' : '' } } }),
    };
  },
  // Scaleway's walk goes region by region (networks) and zone by zone (load
  // balancers), one short page each: its second read is the second of those.
  scaleway: (url) => {
    const key = url.includes('/private-networks') ? 'private_networks' : 'lbs';
    const scope = /\/(?:regions|zones)\/([a-z0-9-]+)\//.exec(url)?.[1] ?? '';
    const nth = { 'fr-par': 1, 'nl-ams': 2, 'fr-par-1': 1, 'fr-par-2': 2 }[scope] ?? 3;
    return { nth, body: (rows) => ({ [key]: inTestProject(rows, 'project_id') }) };
  },
};

/** Serve the fake API; the `failing` read (0 for none) answers HTTP 500. */
function serve(id: string, failing: number) {
  fetchWithRetryMock.mockImplementation(async (url: string) => {
    const { nth, body } = API[id](url);
    if (nth === failing) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body(READS[nth] ?? []) };
  });
}

// [every read answers, the first read fails, the second read fails]
const RECORDED: Record<string, [string[], string[], string[]]> = {
  hetzner: [['a', 'b'], [], ['a']],
  digitalocean: [['a', 'b'], [], ['a']],
  linode: [['a', 'b'], [], ['a']],
  vultr: [['a', 'b'], [], []],
  scaleway: [['a', 'b'], [], []],
};

beforeEach(() => {
  fetchWithRetryMock.mockReset();
  stubScalewayProject();
});

it('the tables cover exactly the registered providers', () => {
  expect(Object.keys(API).sort()).toEqual(Object.keys(PROVIDERS).sort());
  expect(Object.keys(RECORDED).sort()).toEqual(Object.keys(PROVIDERS).sort());
});

describe.each(Object.keys(PROVIDERS))('%s', (id) => {
  // biome-ignore lint/suspicious/noExplicitAny: provider classes share BaseProvider's contract
  const provider = new (PROVIDERS as Record<string, any>)[id]('tok');
  const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);

  describe.each(['listNetworks', 'listLoadBalancers'])('%s', (method) => {
    it.each([
      ['every read answers', 0],
      ['the first read fails', 1],
      ['the second read fails', 2],
    ])('%s', async (_name, failing) => {
      serve(id, failing);
      expect(ids(await provider[method]())).toEqual(RECORDED[id][failing]);
    });

    it('the detailed walk keeps what it read before the failure, and says it is not whole', async () => {
      serve(id, 2);
      const detailed = await provider[`${method}Detailed`]();
      expect(ids(detailed.items)).toEqual(['a']);
      expect(detailed).toMatchObject({ complete: false, status: 500 });
    });
  });
});
