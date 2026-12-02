/**
 * Every request HetznerProvider's page walks send, and what each caller makes
 * of the rows, recorded before the spelled-out listHetznerPages calls became
 * one private wrapper: the URL of each page (per_page, then the caller's own
 * query, then page), the request's init, and the caller's answer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithRetryMock = vi.fn();
vi.mock('../../../src/lib/fetch-retry.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  fetchWithRetry: (...args: unknown[]) => fetchWithRetryMock(...args),
}));

import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';

const BASE = 'https://api.hetzner.cloud/v1';
const AUTH = '{"headers":{"Authorization":"Bearer tok"}}';

// One row per page, carrying every field a caller reads.
const ROWS = [
  {
    id: 1,
    ip: '192.0.2.1',
    labels: { project: 'other' },
    server: null,
    name: 'other',
    public_key: 'ssh-ed25519 BBBB theirs',
  },
  {
    id: 2,
    ip: '192.0.2.2',
    labels: { project: 'p' },
    server: 7,
    name: 'k',
    public_key: 'ssh-ed25519 AAAA theirs',
  },
];

/** Two pages of one row each; `failing` (0 for none) answers HTTP 500. */
function serve(failing = 0) {
  fetchWithRetryMock.mockImplementation(async (url: string, init: { method?: string } = {}) => {
    if (init.method === 'POST') {
      return { ok: true, status: 201, json: async () => ({ ssh_key: { id: 9 } }) };
    }
    const { pathname, searchParams } = new URL(url);
    const page = Number(searchParams.get('page'));
    if (page === failing) return { ok: false, status: 500, json: async () => ({}) };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        [pathname.split('/').pop() as string]: [ROWS[page - 1]],
        meta: { pagination: { next_page: page === 1 ? 2 : null } },
      }),
    };
  });
}

const requests = () =>
  fetchWithRetryMock.mock.calls.map(([url, init]) => [
    String(url).replace(BASE, ''),
    JSON.stringify(init),
  ]);
const pages = (path: string, query = '') =>
  [1, 2].map((page) => [`${path}?per_page=50${query}&page=${page}`, AUTH]);

// biome-ignore lint/suspicious/noExplicitAny: the walks' callers, by name
type Provider = any;
const WHOLE = { items: ROWS, complete: true };

const WALKS: Array<[string, (p: Provider) => Promise<unknown>, string[][], unknown]> = [
  ['listServersDetailed', (p) => p.listServersDetailed(), pages('/servers'), WHOLE],
  [
    'listServersDetailed by label',
    (p) => p.listServersDetailed({ project: 'p', role: 'db node' }),
    pages('/servers', '&label_selector=project%3Dp%2Crole%3Ddb%20node'),
    WHOLE,
  ],
  ['listNetworksDetailed', (p) => p.listNetworksDetailed(), pages('/networks'), WHOLE],
  ['listVolumesDetailed', (p) => p.listVolumesDetailed(), pages('/volumes'), WHOLE],
  [
    'listLoadBalancersDetailed',
    (p) => p.listLoadBalancersDetailed(),
    pages('/load_balancers'),
    WHOLE,
  ],
  [
    'deleteReservedIpsByLabels',
    (p) => p.deleteReservedIpsByLabels({ project: 'p' }),
    pages('/floating_ips', '&label_selector=project%3Dp'),
    {
      deleted: [],
      failed: [
        {
          address: '192.0.2.2',
          held: true,
          reason: 'it is still assigned to server 7, which is still there',
        },
      ],
    },
  ],
  [
    'backstopResourceListed (reserved-ip)',
    (p) => p.backstopResourceListed('reserved-ip', '192.0.2.2'),
    pages('/floating_ips'),
    true,
  ],
  [
    'createSSHKey (the key is on the second page)',
    (p) => p.createSSHKey('k', 'ssh-ed25519 AAAA mine'),
    pages('/ssh_keys'),
    2,
  ],
];

// A block body: vitest would run a returned mock as the test's cleanup.
beforeEach(() => {
  fetchWithRetryMock.mockReset();
});

describe('HetznerProvider page walks', () => {
  it.each(WALKS)('%s: the recorded requests and answer', async (_name, call, sent, answer) => {
    serve();
    expect(await call(new HetznerProvider('tok'))).toEqual(answer);
    expect(requests()).toEqual(sent);
  });

  it.each([
    'listServersDetailed',
    'listNetworksDetailed',
    'listVolumesDetailed',
    'listLoadBalancersDetailed',
  ])('%s keeps the first page when the second fails, and says it is not whole', async (method) => {
    serve(2);
    const provider: Provider = new HetznerProvider('tok');
    expect(await provider[method]()).toEqual({ items: [ROWS[0]], complete: false, status: 500 });
  });

  it.each([
    ['deleteReservedIpsByLabels', (p: Provider) => p.deleteReservedIpsByLabels({ project: 'p' })],
    ['backstopResourceListed', (p: Provider) => p.backstopResourceListed('reserved-ip', 'x')],
  ])('%s refuses a listing it could not read whole', async (_name, call) => {
    serve(2);
    await expect(call(new HetznerProvider('tok'))).rejects.toThrow(/HTTP 500/);
  });

  it('createSSHKey is best effort: a failed page ends the walk and the create goes ahead', async () => {
    serve(2);
    expect(await new HetznerProvider('tok').createSSHKey('k', 'ssh-ed25519 AAAA mine')).toBe(9);
    const sent = fetchWithRetryMock.mock.calls.map(([url, init]) => [
      String(url).replace(BASE, ''),
      init.method ?? 'GET',
    ]);
    expect(sent).toEqual([
      ['/ssh_keys?per_page=50&page=1', 'GET'],
      ['/ssh_keys?per_page=50&page=2', 'GET'],
      ['/ssh_keys', 'POST'],
    ]);
  });
});
