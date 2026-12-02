/**
 * deleteDNSRecord, per backend, against a zone it cannot read whole: destroy
 * calls it for the records it owns, and a listing that failed or stopped at
 * the page guard must throw, never answer "total 0" while the record still
 * points at an address being released. The file keeps the name of the
 * findARecordsAt cases it also held.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DNS_PROVIDERS } from '../../../src/lib/dns-provider.js';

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

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const OLD = '203.0.113.9';
const NEW = '198.51.100.7';

/** Route by URL substring: first matching key wins. */
function route(table: Record<string, unknown>) {
  fetchMock.mockImplementation(async (url: string) => {
    for (const [needle, body] of Object.entries(table)) {
      if (String(url).includes(needle)) return ok(body);
    }
    return new Response('{}', { status: 404 });
  });
}

describe('deleteDNSRecord on a listing it cannot read', () => {
  it('cloudflare-dns.js: deleteDNSRecord throws on a listing it cannot read, never reads it as empty', async () => {
    // Read as empty, a failed listing answered total 0 and destroy reported
    // the records gone while they still pointed at a released address.
    const mod = await import('../../../src/lib/cloudflare-dns.js');
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ success: false, errors: [] }), { status: 403 }),
    );
    await expect(mod.deleteDNSRecord('t', 'zone', 'example.com', [OLD])).rejects.toThrow(
      /HTTP 403/,
    );
    route({ '/dns_records': { success: false, errors: [{ message: 'Authentication error' }] } });
    await expect(mod.deleteDNSRecord('t', 'zone', 'example.com', [OLD])).rejects.toThrow(
      /Authentication error/,
    );
  });
});

/**
 * Every registered DNS backend's zone walks, read past their page guard.
 *
 * Each backend walks its zone's records page by page and stops at a page
 * guard. A zone longer than that is not read in full, and a partial read
 * that misses the record is a false answer: deleteDNSRecord says total 0 and
 * destroy reports the record gone while it still points at an address being
 * released. Past the guard it throws.
 *
 * The table is keyed by DNS_PROVIDERS, so a new backend fails the census
 * until it says how it pages (or why it does not walk the zone).
 */
describe('zone walks past the page guard, per registered DNS backend', () => {
  type Walk = {
    zoneId: string;
    /** Pages the walk reads before it stops. */
    guardPages: number;
    /** Record reads a walk past the guard makes before it throws (default guardPages). */
    readsPastGuard?: number;
    /** A zone of `last` pages (Infinity: endless), its record at OLD on the last page. */
    page: (n: number, last: number) => unknown;
  };
  const rows = (n: number, last: number, row: (name: string, ip: string) => unknown) => [
    row(`r${n}`, NEW),
    ...(n === last ? [row('deep', OLD)] : []),
  ];
  /** A backend whose deleteDNSRecord does not walk the zone says why instead. */
  const walks: Record<string, Walk | { notWalked: string }> = {
    digitalocean: {
      zoneId: 'example.com',
      guardPages: 20,
      page: (n, last) => ({
        domain_records: rows(n, last, (name, data) => ({ id: name, type: 'A', name, data })),
        links: n < last ? { pages: { next: 'more' } } : {},
      }),
    },
    linode: {
      zoneId: '42',
      guardPages: 20,
      page: (n, last) => ({
        data: rows(n, last, (name, target) => ({ id: name, type: 'A', name, target })),
        page: n,
        pages: Number.isFinite(last) ? last : 25,
      }),
    },
    scaleway: {
      zoneId: 'example.com',
      guardPages: 20,
      // It reads one page past the guard: a short page there ends the zone.
      readsPastGuard: 21,
      // Scaleway's walk ends on a short page, so a zone is full pages and
      // then an empty one.
      page: (n, last) => ({
        records:
          n > last
            ? []
            : Array.from({ length: 100 }, (_, i) =>
                n === last && i === 0
                  ? { id: 'deep', type: 'A', name: 'deep', data: OLD }
                  : { id: `${n}-${i}`, type: 'A', name: `r${n}-${i}`, data: NEW },
              ),
      }),
    },
    vultr: {
      zoneId: 'example.com',
      guardPages: 20,
      page: (n, last) => ({
        records: rows(n, last, (name, data) => ({ id: name, type: 'A', name, data })),
        meta: { links: { next: n < last ? String(n) : '' } },
      }),
    },
    cloudflare: { notWalked: 'its listing is filtered to the one name and type, one page' },
    hetzner: {
      zoneId: 'z1',
      // getRrsets reads through listHetznerPages, at most 100 pages.
      guardPages: 100,
      page: (n, last) => ({
        rrsets: rows(n, last, (name, value) => ({ name, type: 'A', records: [{ value }] })),
        meta: { pagination: { next_page: n < last ? n + 1 : null } },
      }),
    },
  };

  /** Registered backends the table does not cover, and table rows no backend is registered for. */
  const census = (registered: string[], covered: string[]) => ({
    missing: registered.filter((id) => !covered.includes(id)),
    stale: covered.filter((id) => !registered.includes(id)),
  });

  it('covers every registered DNS backend, and nothing else', () => {
    expect(census(Object.keys(DNS_PROVIDERS), Object.keys(walks))).toEqual({
      missing: [],
      stale: [],
    });
  });

  it('bites: a backend registered without a row is named', () => {
    expect(census([...Object.keys(DNS_PROVIDERS), 'newdns'], Object.keys(walks)).missing).toEqual([
      'newdns',
    ]);
  });

  /** Serve the zone, counting record reads; answer every write. */
  const serve = (walk: Walk, last: number) => {
    const recordReads: string[] = [];
    const writes: string[] = [];
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const u = new URL(url);
      if (init?.method && init.method !== 'GET') {
        writes.push(`${init.method} ${u.pathname}`);
        return ok({ success: true });
      }
      if (/\/(records|dns_records|rrsets)$/.test(u.pathname)) {
        recordReads.push(url);
        return ok(walk.page(recordReads.length, last));
      }
      // The zone's name, for the backends that address it by id.
      if (u.pathname.endsWith('/domains/42')) return ok({ domain: 'example.com' });
      if (u.pathname.endsWith('/zones/z1')) return ok({ zone: { id: 'z1', name: 'example.com' } });
      return new Response('{}', { status: 404 });
    });
    return { recordReads, writes };
  };
  for (const [id, row] of Object.entries(DNS_PROVIDERS)) {
    const walk = walks[id];
    if (!walk || 'notWalked' in walk) continue;
    const file = row.modulePath.replace('./', '');
    const deleteDeep = async () =>
      (await import(`../../../src/lib/${file}`)).deleteDNSRecord(
        't',
        walk.zoneId,
        'deep.example.com',
        [OLD],
      );

    it(`${id}: deleteDNSRecord on a zone longer than the page guard throws, never reads part as the whole`, async () => {
      const { recordReads, writes } = serve(walk, Number.POSITIVE_INFINITY);
      await expect(deleteDeep()).rejects.toThrow(/more than \d+ records/);
      // The guard still bounds the walk, and nothing was deleted on it.
      expect(recordReads).toHaveLength(walk.readsPastGuard ?? walk.guardPages);
      expect(writes).toEqual([]);
    });

    // A zone that ends exactly at the guard is whole (for Scaleway, 2000
    // records: twenty full pages, then an empty one).
    it(`${id}: deleteDNSRecord reads a zone of ${walk.guardPages} pages whole, to the record on its last page`, async () => {
      const { writes } = serve(walk, walk.guardPages);
      expect(await deleteDeep()).toMatchObject({ deleted: 1, total: 1 });
      expect(writes).toHaveLength(1);
    });
  }
});
