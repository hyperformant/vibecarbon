/**
 * Hetzner DNS getZones and getRrsets read through the shared page walk
 * (listHetznerPages), which stops after a set number of pages.
 *
 * Both used to follow `meta.pagination.next_page` in a `while (true)`, so an
 * API that kept naming a next page kept the command reading. A walk that
 * stops early, at the guard or on a failed page, throws: part of the list
 * would read as "no such zone" or "no record at that name".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/lib/cli/progress.js', () => ({
  spinner: () => ({ start: () => {}, stop: () => {}, message: () => {} }),
  progressLog: () => {},
}));

const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const { getRrsets, getZones } = await import('../../../src/lib/hetzner-dns.js');

const BASE = 'https://api.hetzner.cloud/v1';
const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));

/**
 * Serve a listing of `last` pages, one row a page. Finite on purpose: the
 * unbounded walk read every one of them, so it fails here instead of hanging.
 */
function serve(key: string, last: number) {
  fetchMock.mockImplementation(async (url: string) => {
    const page = Number(new URL(url).searchParams.get('page'));
    return new Response(
      JSON.stringify({
        [key]: [{ id: `row${page}` }],
        meta: { pagination: { next_page: page < last ? page + 1 : null } },
      }),
      { status: 200 },
    );
  });
}

describe('Hetzner DNS listings', () => {
  it('getZones reads every page, in order, at its page size', async () => {
    serve('zones', 3);
    expect(await getZones('tok')).toEqual([{ id: 'row1' }, { id: 'row2' }, { id: 'row3' }]);
    expect(urls()).toEqual([
      `${BASE}/zones?per_page=50&page=1`,
      `${BASE}/zones?per_page=50&page=2`,
      `${BASE}/zones?per_page=50&page=3`,
    ]);
  });

  it('getRrsets reads every page, in order, at its page size', async () => {
    serve('rrsets', 2);
    expect(await getRrsets('tok', 'z1')).toHaveLength(2);
    expect(urls()).toEqual([
      `${BASE}/zones/z1/rrsets?per_page=100&page=1`,
      `${BASE}/zones/z1/rrsets?per_page=100&page=2`,
    ]);
  });

  it('getZones stops at 100 pages and says the project has more zones than it reads', async () => {
    serve('zones', 150);
    await expect(getZones('tok')).rejects.toThrow(
      'the Hetzner project has more than 5000 zones, more than vibecarbon reads',
    );
    expect(fetchMock).toHaveBeenCalledTimes(100);
  });

  it('getRrsets stops at 100 pages and says the zone has more records than it reads', async () => {
    serve('rrsets', 150);
    await expect(getRrsets('tok', 'z1')).rejects.toThrow(
      'the zone has more than 10000 records, more than vibecarbon reads',
    );
    expect(fetchMock).toHaveBeenCalledTimes(100);
  });

  it('a listing of exactly 100 pages is whole', async () => {
    serve('rrsets', 100);
    expect(await getRrsets('tok', 'z1')).toHaveLength(100);
  });

  it('a page that fails mid-walk throws with its status, never part of the list or the token', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ zones: [{ id: 'row1' }], meta: { pagination: { next_page: 2 } } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response('{"error":{"message":"forbidden"}}', { status: 403 }));
    const failed = await getZones('tok-secret').catch((err: Error) => err);
    expect((failed as Error).message).toBe('Hetzner DNS API error: HTTP 403 listing zones');
  });
});
