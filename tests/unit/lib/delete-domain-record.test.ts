/**
 * Every DNS destroy path deletes the one record deploy creates, at the
 * environment's hostname, ownership-filtered: a record left at a released IP
 * points a stranger's later server at the name. `deleteDomainRecord` lives in
 * the DNS layer, not destroy.js, because destroy.js registers SIGINT/SIGTERM
 * handlers at module load. Every backend's is the one dnsBackend builds
 * (src/lib/dns-backend-helpers.js); Cloudflare's is tested here, plus source
 * pins that destroy.js's cleanupDnsRecords routes through it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteDomainRecord } from '../../../src/lib/cloudflare-dns.js';
import { readRepoFile } from '../../_shared/source-files.js';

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

function stubRecord(content: string | null) {
  fetchMock.mockImplementation((url: string, options?: RequestInit) => {
    if ((options?.method || 'GET') === 'DELETE') {
      return Promise.resolve(ok({ success: true }));
    }
    // deleteDNSRecord filters listed records by exact `r.name === name`, so
    // the stub must echo back the queried name, not a fixed placeholder.
    const name = url.match(/[?&]name=([^&]+)/)?.[1] || '';
    return Promise.resolve(
      ok({ result: content ? [{ id: 'root', name, type: 'A', content }] : [] }),
    );
  });
}

const deletes = () => fetchMock.mock.calls.filter(([, opts]) => opts?.method === 'DELETE');

describe('deleteDomainRecord', () => {
  // The second row is k8s: the record points at the cluster's floating IP,
  // which planDestroyTargets folds into ownedIps (M3 Task 9f).
  it.each([
    ['1.2.3.4', ['1.2.3.4']],
    ['129.212.153.70', ['10.0.1.1', '129.212.153.70']],
  ])('deletes the record when it points at an owned IP (%s)', async (ip, owned) => {
    stubRecord(ip);

    const result = await deleteDomainRecord('token', 'zone', 'e1.example.com', owned);

    expect(result).toEqual({ deletedAny: true, preservedTargets: [], failed: [] });
    expect(deletes()).toHaveLength(1);
    // Only the hostname itself is read: nothing below it is deploy's.
    const names = fetchMock.mock.calls.map(([url]) => String(url).match(/[?&]name=([^&]+)/)?.[1]);
    expect(names.filter(Boolean)).toEqual(['e1.example.com']);
  });

  it('preserves the record when it points at an unowned IP', async () => {
    stubRecord('5.6.7.8');

    const result = await deleteDomainRecord('token', 'zone', 'e1.example.com', ['1.2.3.4']);

    expect(result).toEqual({ deletedAny: false, preservedTargets: ['5.6.7.8'], failed: [] });
    expect(deletes()).toHaveLength(0);
  });

  it('reports not-found (not preserved) when the record does not exist', async () => {
    stubRecord(null);

    const result = await deleteDomainRecord('token', 'zone', 'absent.example.com', ['1.2.3.4']);

    expect(result).toEqual({ deletedAny: false, preservedTargets: [], failed: [] });
  });
});

describe('deleteDomainRecord wiring (registry-driven destroy call sites)', () => {
  // Destroy paths never import a specific backend: they dispatch
  // `getDnsProvider(id).deleteDomainRecord` through the registry, and every
  // DNS_PROVIDERS module exports the one dnsBackend builds, which deletes the
  // domain's record through the backend's ownership-filtered delete.
  const destroySrc = readRepoFile('src/destroy.js');
  const haSrc = readRepoFile('src/lib/deploy/compose/ha.js');
  const helpersSrc = readRepoFile('src/lib/dns-backend-helpers.js');

  it('EVERY registered backend module deletes the domain record through dnsBackend', async () => {
    const { DNS_PROVIDERS } = await import('../../../src/lib/dns-provider.js');
    const fromFactory = /export const \{[^}]*\bdeleteDomainRecord\b[^}]*\} = dnsBackend\(/;
    const factory = helpersSrc.split(/export function dnsBackend\(/)[1]?.split(/\n}\n/)[0];
    const body = factory?.split(/async deleteDomainRecord\(/)[1];
    expect(body, 'dns-backend-helpers.js: dnsBackend has no deleteDomainRecord').toBeDefined();
    expect(body).toContain('remove(domain, ownedIps)');
    for (const [id, row] of Object.entries(DNS_PROVIDERS)) {
      const src = readRepoFile('src/lib', row.modulePath.replace(/^\.\//, ''));
      expect(src, `${id}: deleteDomainRecord from dnsBackend`).toMatch(fromFactory);
    }
  });

  it('destroy.js dispatches the delete via the registry (no backend imports, no raw deletes)', () => {
    expect(destroySrc).toMatch(/dns\.deleteDomainRecord\(/);
    expect(destroySrc).not.toMatch(/from '\.\/lib\/cloudflare-dns\.js'/);
    expect(destroySrc).not.toMatch(/from '\.\/lib\/hetzner-dns\.js'/);
    expect(destroySrc).not.toMatch(/\bdeleteDNSRecord\b/);
  });

  it('destroy.js runs the shared DNS cleanup from both the compose-tier and k8s-tier sections', () => {
    const calls = destroySrc.match(/await cleanupDnsRecords\(\{/g) || [];
    expect(calls).toHaveLength(2);
  });

  it('ha.js deletes no DNS record: compose-ha destroys through cleanupDnsRecords', () => {
    expect(haSrc).not.toMatch(/deleteDomainRecord\(/);
  });
});
