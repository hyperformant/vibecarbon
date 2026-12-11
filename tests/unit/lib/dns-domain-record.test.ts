/**
 * Coverage for `upsertDomainRecord(auth, domain, ip)`: the shared A record
 * upsert that scale.js's `updateDNS` and failover.js's
 * `HA_DNS_STRATEGIES[*].updateDns` both call.
 *
 * Both call sites keep their own logging/fallback-warn messages; this test
 * only pins the wire calls this function itself makes (order + shape).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe('cloudflare upsertDomainRecord', () => {
  it('creates the domain A record alone, proxied:false', async () => {
    // createDNSRecord does list-then-create when no record exists.
    fetchMock.mockResolvedValueOnce(ok({ result: [] })); // list
    fetchMock.mockResolvedValueOnce(ok({ result: { id: 'r1' } })); // create

    const { upsertDomainRecord } = await import('../../../src/lib/cloudflare-dns.js');
    await upsertDomainRecord({ token: 'tok', zoneId: 'zone' }, 'e1.example.com', '1.2.3.4');

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const apexCreate = fetchMock.mock.calls[1];
    expect(apexCreate[1].method).toBe('POST');
    expect(JSON.parse(apexCreate[1].body)).toEqual({
      type: 'A',
      name: 'e1.example.com',
      content: '1.2.3.4',
      proxied: false,
      ttl: 1, // createDNSRecord's default: no call site overrides it
    });

    // Every call carries the token this function was handed.
    for (const call of fetchMock.mock.calls) {
      expect(call[1].headers.Authorization).toBe('Bearer tok');
    }
  });
});

describe('cloudflare setupSimple / setupHA', () => {
  // HTTP-01 needs the record DNS-only: an orange-cloud apex would answer the
  // challenge from Cloudflare's edge instead of the origin.
  it.each(['setupSimple', 'setupHA'] as const)(
    "%s creates a fresh domain's A record alone, proxied:false",
    async (fn) => {
      fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) =>
        init?.method === 'POST' || !init?.method
          ? ok({ result: init?.method === 'POST' ? { id: 'r' } : [] })
          : ok({ result: { id: 'r' } }),
      );
      const mod = await import('../../../src/lib/cloudflare-dns.js');
      if (fn === 'setupSimple') {
        await mod.setupSimple('tok', 'zone', 'e1.example.com', '1.2.3.4', { onProgress: () => {} });
      } else {
        await mod.setupHA(
          'tok',
          'zone',
          'e1.example.com',
          [{ healthCheck: 's1-health', ip: '1.2.3.4' }],
          {
            onProgress: () => {},
          },
        );
      }
      const aCreates = fetchMock.mock.calls
        .filter(([url, init]) => init?.method === 'POST' && String(url).endsWith('/dns_records'))
        .map(([, init]) => JSON.parse(init.body));
      expect(aCreates.map((b) => b.name)).toEqual(['e1.example.com']);
      for (const body of aCreates) expect(body.proxied).toBe(false);
    },
  );
});

describe('hetzner-dns upsertDomainRecord', () => {
  it('fetches the zone name once, then creates the domain rrset alone at ttl:60', async () => {
    // Zone name matches the domain, so the domain resolves to "@".
    fetchMock.mockResolvedValueOnce(ok({ zone: { id: 'zone', name: 'e1.example.com' } })); // getZone
    fetchMock.mockResolvedValueOnce(ok({ rrsets: [], meta: { pagination: {} } })); // list (createDNSRecord's existing-check)
    fetchMock.mockResolvedValueOnce(ok({ rrset: { name: '@', type: 'A' } })); // create

    const { upsertDomainRecord } = await import('../../../src/lib/hetzner-dns.js');
    await upsertDomainRecord({ token: 'tok', zoneId: 'zone' }, 'e1.example.com', '1.2.3.4');

    expect(fetchMock).toHaveBeenCalledTimes(3);

    const getZoneCall = fetchMock.mock.calls[0];
    expect(String(getZoneCall[0])).toContain('/zones/zone');

    const apexCreate = fetchMock.mock.calls[2];
    expect(apexCreate[1].method).toBe('POST');
    expect(JSON.parse(apexCreate[1].body)).toEqual({
      name: '@',
      type: 'A',
      ttl: 60,
      records: [{ value: '1.2.3.4' }],
    });

    // Every call carries the token this function was handed.
    for (const call of fetchMock.mock.calls) {
      expect(call[1].headers.Authorization).toBe('Bearer tok');
    }
  });
});
