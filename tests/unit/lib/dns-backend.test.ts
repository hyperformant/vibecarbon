import { describe, expect, it, vi } from 'vitest';
import { dnsBackend, RECORD_TTL } from '../../../src/lib/dns-backend-helpers.js';

/**
 * dnsBackend builds a DNS backend's setupSimple, setupHA,
 * upsertApexAndWildcard and deleteApexAndWildcard from its own record writer
 * and delete. Each case below is one backend's use: DigitalOcean and Vultr
 * (writer and delete, the address in `data`), Linode (the address in
 * `target`, and one zone-name read per call), Scaleway (the writer only) and
 * Cloudflare (the delete only). Each backend's suite covers its own requests.
 */

type Config = { type: string; name: string; value: string; ttl: number };

/** A backend whose writer answers with the record it wrote, ids by name. */
function backend(field = 'data') {
  const writes: Config[] = [];
  const removes: Array<[string, string[]]> = [];
  const records = vi.fn((_token: string, _zoneId: string) => ({
    write: async (config: Config) => {
      writes.push(config);
      return { id: `id-${config.name}`, [field]: config.value };
    },
    remove: async (name: string, ownedIps: string[]) => {
      removes.push([name, ownedIps]);
      return name.startsWith('*.')
        ? { deleted: 0, skippedTargets: ['198.51.100.9'], failed: [] }
        : { deleted: 1, skippedTargets: [], failed: [] };
    },
  }));
  return { records, writes, removes };
}

const quiet = { onProgress: () => {} };

describe('dnsBackend (DigitalOcean, Vultr)', () => {
  it('setupSimple writes the apex, then the wildcard, at RECORD_TTL', async () => {
    const b = backend();
    const { setupSimple } = dnsBackend({ label: 'DigitalOcean', records: b.records });
    const result = await setupSimple('tok', 'zone', 'app.example.com', '203.0.113.1', quiet);
    expect(b.writes).toEqual([
      { type: 'A', name: 'app.example.com', value: '203.0.113.1', ttl: RECORD_TTL },
      { type: 'A', name: '*.app.example.com', value: '203.0.113.1', ttl: RECORD_TTL },
    ]);
    expect(result).toEqual({
      success: true,
      mode: 'simple',
      record: { id: 'id-app.example.com', data: '203.0.113.1' },
    });
    expect(b.records).toHaveBeenCalledWith('tok', 'zone');
  });

  it('setupHA points both records at the primary and reports both addresses', async () => {
    const b = backend();
    const { setupHA } = dnsBackend({ label: 'Vultr', records: b.records });
    const result = await setupHA(
      'tok',
      'zone',
      'app.example.com',
      [{ ip: '203.0.113.1' }, { ip: '203.0.113.2' }],
      quiet,
    );
    expect(b.writes.map((w) => [w.name, w.value, w.ttl])).toEqual([
      ['app.example.com', '203.0.113.1', RECORD_TTL],
      ['*.app.example.com', '203.0.113.1', RECORD_TTL],
    ]);
    expect(result).toEqual({
      success: true,
      mode: 'dns',
      primaryIp: '203.0.113.1',
      standbyIp: '203.0.113.2',
    });
  });

  it('a refused write fails the setup with its message, never throws', async () => {
    const records = () => ({
      write: async () => {
        throw new Error('Failed to create DNS record: Unable to authenticate you');
      },
    });
    const { setupSimple, setupHA } = dnsBackend({ label: 'DigitalOcean', records });
    await expect(setupSimple('t', 'z', 'a.example.com', '203.0.113.1', quiet)).resolves.toEqual({
      success: false,
      error: 'Failed to create DNS record: Unable to authenticate you',
    });
    await expect(
      setupHA('t', 'z', 'a.example.com', [{ ip: '203.0.113.1' }], quiet),
    ).resolves.toMatchObject({ success: false });
  });

  it('upsertApexAndWildcard returns what each write answered, by name', async () => {
    const b = backend();
    const { upsertApexAndWildcard } = dnsBackend({ label: 'DigitalOcean', records: b.records });
    await expect(
      upsertApexAndWildcard({ token: 'tok', zoneId: 'zone' }, 'app.example.com', '203.0.113.5'),
    ).resolves.toEqual({
      'app.example.com': [{ id: 'id-app.example.com', value: '203.0.113.5' }],
      '*.app.example.com': [{ id: 'id-*.app.example.com', value: '203.0.113.5' }],
    });
    expect(b.writes.every((w) => w.ttl === RECORD_TTL)).toBe(true);
  });

  it('deleteApexAndWildcard deletes both names, ownership-filtered, and merges the results', async () => {
    const b = backend();
    const { deleteApexAndWildcard } = dnsBackend({ label: 'Vultr', records: b.records });
    const result = await deleteApexAndWildcard('tok', 'zone', 'app.example.com', ['203.0.113.1']);
    expect(b.removes).toEqual([
      ['app.example.com', ['203.0.113.1']],
      ['*.app.example.com', ['203.0.113.1']],
    ]);
    expect(result).toEqual({ deletedAny: true, preservedTargets: ['198.51.100.9'], failed: [] });
  });
});

describe('dnsBackend (Linode)', () => {
  it('reads the address from its field', async () => {
    const b = backend('target');
    const { upsertApexAndWildcard } = dnsBackend({
      label: 'Linode',
      field: 'target',
      records: b.records,
    });
    const written = await upsertApexAndWildcard(
      { token: 'tok', zoneId: '4321' },
      'app.example.com',
      '203.0.113.5',
    );
    expect(written['app.example.com']).toEqual([
      { id: 'id-app.example.com', value: '203.0.113.5' },
    ]);
  });

  it('makes one set of primitives per call, so a read they share is made once', async () => {
    const b = backend('target');
    const { setupSimple, setupHA, upsertApexAndWildcard, deleteApexAndWildcard } = dnsBackend({
      label: 'Linode',
      field: 'target',
      records: b.records,
    });
    await setupSimple('tok', '4321', 'a.example.com', '203.0.113.1', quiet);
    await setupHA('tok', '4321', 'a.example.com', [{ ip: '203.0.113.1' }], quiet);
    await upsertApexAndWildcard({ token: 'tok', zoneId: '4321' }, 'a.example.com', '203.0.113.1');
    await deleteApexAndWildcard('tok', '4321', 'a.example.com', ['203.0.113.1']);
    // Four calls, two records each: one set of primitives per call.
    expect(b.records).toHaveBeenCalledTimes(4);
    expect(b.writes).toHaveLength(6);
    expect(b.removes).toHaveLength(2);
  });
});

describe('dnsBackend with one primitive', () => {
  it('Scaleway: the setups and the flip need only the writer', async () => {
    const writes: Config[] = [];
    const { setupSimple, upsertApexAndWildcard } = dnsBackend({
      label: 'Scaleway',
      records: () => ({
        write: async (config: Config) => {
          writes.push(config);
          return { id: config.name, data: config.value };
        },
      }),
    });
    await expect(
      setupSimple('s', 'example.com', 'example.com', '203.0.113.1', quiet),
    ).resolves.toMatchObject({ success: true });
    await upsertApexAndWildcard(
      { token: 's', zoneId: 'example.com' },
      'example.com',
      '203.0.113.2',
    );
    expect(writes.map((w) => w.value)).toEqual([
      '203.0.113.1',
      '203.0.113.1',
      '203.0.113.2',
      '203.0.113.2',
    ]);
  });

  it('Cloudflare: the pair delete needs only the delete', async () => {
    const remove = vi.fn(async () => ({ deleted: 0, skippedTargets: [], failed: [] }));
    const { deleteApexAndWildcard } = dnsBackend({
      label: 'Cloudflare',
      records: () => ({ remove }),
    });
    await expect(deleteApexAndWildcard('cf', 'zone', 'e1.example.com', [])).resolves.toEqual({
      deletedAny: false,
      preservedTargets: [],
      failed: [],
    });
    expect(remove.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      'e1.example.com',
      '*.e1.example.com',
    ]);
  });
});
