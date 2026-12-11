/**
 * A DNS write that hit a deadline may still land, so scale must read a record
 * still on the old server as `unknown` (hold, keep both servers), never `old`
 * (roll back and delete the replacement while the write later moves the
 * record onto it). Each case feeds readDnsMove the real error a backend
 * throws on its deadline, so the error and the classifier cannot drift apart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/lib/cli/progress.js', () => ({
  spinner: () => ({ start: () => {}, stop: () => {}, message: () => {} }),
  progressLog: () => {},
}));

const BACKENDS = ['hetzner', 'digitalocean', 'linode', 'vultr', 'scaleway', 'cloudflare'] as const;
const OLD = '1.1.1.1';
const NEW = '9.9.9.9';

const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** What readDnsMove makes of `dnsError` when the record still reads on the old server. */
async function verdict(dnsError: unknown) {
  const { readDnsMove } = await import('../../../src/scale.js');
  const envConfig = { provider: 'hetzner', dnsProvider: 'hetzner', dns: { zoneId: 'z1' } };
  const move = await readDnsMove(
    envConfig,
    'tok',
    'app.example.com',
    { oldIp: OLD, newIp: NEW, dnsError },
    { getDnsProvider: async () => ({ readARecords: async () => [{ value: OLD }] }) },
  );
  return move.state;
}

async function upsertError(backend: string): Promise<unknown> {
  const { upsertDomainRecord } = await import(`../../../src/lib/${backend}-dns.js`);
  return upsertDomainRecord({ token: 'tok', zoneId: 'z1' }, 'app.example.com', NEW).then(
    () => {
      throw new Error(`${backend}: the write did not fail`);
    },
    (err: unknown) => err,
  );
}

describe('readDnsMove: a write that hit a deadline is unknown, never old', () => {
  it('a plain failure on the old record is old (the rollback case still exists)', async () => {
    expect(await verdict(new Error('Hetzner DNS API error: invalid input (HTTP 422)'))).toBe('old');
  });

  it('Hetzner: the action that did not finish within its deadline', async () => {
    await import('../../../src/lib/hetzner-dns.js'); // loaded before the clock is faked
    vi.useFakeTimers();
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/zones/z1')) return json({ zone: { id: 'z1', name: 'example.com' } });
      if (url.includes('/rrsets?') || url.endsWith('/rrsets'))
        return json({
          rrsets: [{ name: 'app', type: 'A', ttl: 60, records: [{ value: OLD }] }],
          meta: { pagination: { next_page: null } },
        });
      if (url.includes('/actions/set_records'))
        return json({ action: { id: 7, status: 'running' } }, 201);
      if (url.endsWith('/actions/7')) return json({ action: { id: 7, status: 'running' } });
      throw new Error(`unexpected ${url}`);
    });
    const pending = upsertError('hetzner');
    await vi.advanceTimersByTimeAsync(61_000);
    const err = await pending;
    expect(String((err as Error).message)).toMatch(/did not finish within 60s/);
    expect(await verdict(err)).toBe('unknown');
  });

  it.each(BACKENDS)('%s: a request that hit its per-attempt timeout', async (backend) => {
    const signal = AbortSignal.timeout(1);
    await new Promise((r) => setTimeout(r, 20));
    fetchMock.mockRejectedValue(signal.reason);
    const err = await upsertError(backend);
    expect((err as Error).name).toBe('TimeoutError');
    expect(await verdict(err)).toBe('unknown');
  });

  it.each(BACKENDS)('%s: a gateway timeout (504) on every attempt', async (backend) => {
    await import(`../../../src/lib/${backend}-dns.js`);
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => new Response('', { status: 504 }));
    const pending = upsertError(backend);
    await vi.advanceTimersByTimeAsync(60_000);
    const err = await pending;
    expect((err as { status?: number }).status).toBe(504);
    expect(await verdict(err)).toBe('unknown');
  });
});
