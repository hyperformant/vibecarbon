import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * DigitalOcean's, Linode's and Vultr's DNS backends walk their listings with
 * the provider's own page walk (providers/<id>.js), which soft-fails with the
 * status. A DNS read must not: a page that fails after a good one throws the
 * API's own message, never answers with the pages read so far. A 403, which
 * fetchWithRetry does not retry. Each case also pins the DNS page size, which
 * differs from the provider's listings.
 */

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const BACKENDS = [
  {
    id: 'digitalocean',
    module: '../../../src/lib/digitalocean-dns.js',
    firstPage: json({
      domains: [{ name: 'one.example' }],
      links: { pages: { next: 'https://api.digitalocean.com/v2/domains?page=2' } },
    }),
    refused: json(
      { id: 'forbidden', message: 'You are not authorized to perform this operation' },
      403,
    ),
    error: /DigitalOcean DNS API error: You are not authorized to perform this operation/,
    pageSize: 'per_page=200',
  },
  {
    id: 'linode',
    module: '../../../src/lib/linode-dns.js',
    firstPage: json({ data: [{ id: 1, domain: 'one.example' }], page: 1, pages: 2 }),
    refused: json({ errors: [{ reason: 'Unauthorized' }] }, 403),
    error: /Linode DNS API error: Unauthorized/,
    pageSize: 'page_size=200',
  },
  {
    id: 'vultr',
    module: '../../../src/lib/vultr-dns.js',
    firstPage: json({
      domains: [{ domain: 'one.example' }],
      meta: { links: { next: 'CURSOR_TWO', prev: '' } },
    }),
    refused: json({ error: 'Unauthorized IP address', status: 403 }, 403),
    error: /Vultr DNS API error: Unauthorized IP address/,
    pageSize: 'per_page=500',
  },
];

describe.each(BACKENDS)('$id DNS page walk', ({ module, firstPage, refused, error, pageSize }) => {
  it('a page that fails after a good one throws the API message, never the pages read', async () => {
    fetchMock.mockResolvedValueOnce(firstPage).mockResolvedValueOnce(refused);
    const { getZones } = await import(module);
    await expect(getZones('tok')).rejects.toThrow(error);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url] of fetchMock.mock.calls) expect(String(url)).toContain(pageSize);
  });
});
