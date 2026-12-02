/**
 * The gated write of a domain's apex and wildcard records at one address:
 * compose's (effects/index.js, the start-dns-update and update-dns steps) and
 * single-cluster k8s's (k8s/dns-record.js). The two make the same write, in
 * the same order, under two step names that are on disk in every project's
 * state file, and differ only in what they show while it runs.
 *
 * Driven through the real effects and the real writer. Pinned for both:
 *   - the order: the 0.0.0.0 warm-up write settles, then the gate is read,
 *     the step is started, the backend is fetched, the record is written and
 *     the step is completed
 *   - the perf markers, by name: deploy.dns.warm, then deploy.dns.create
 *   - the gate's inputs ({ domain, dnsProvider, serverIp }) and the step's
 *     result ({ serverIp }), under each flow's own step name
 *   - a satisfied gate writes nothing and fetches no backend
 *   - a refused write throws one line and leaves the step started
 * and for each, its own progress output.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  events: [] as string[],
  spin: [] as string[],
  setupSimple: null as unknown as ReturnType<typeof import('vitest').vi.fn>,
}));

vi.mock('../../../src/lib/perf.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/perf.js')>()),
  perfAsync: async (name: string, fn: () => Promise<unknown>) => {
    h.events.push(`perf ${name}`);
    try {
      return await fn();
    } finally {
      h.events.push(`perf ${name} done`);
    }
  },
}));
const getDnsProvider = async (id: string) => {
  h.events.push(`getDnsProvider ${id}`);
  return { setupSimple: h.setupSimple };
};
// compose reads the backend from the module; k8s is handed the function.
vi.mock('../../../src/lib/dns-provider.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/dns-provider.js')>()),
  getDnsProvider: (id: string) => getDnsProvider(id),
}));
vi.mock('../../../src/lib/dns-propagation.js', () => ({
  waitForDNSPropagation: async () => true,
  resolveNameservers: vi.fn(),
}));
// The deploy's spinner (cli/progress.js wraps clack's), as a recorder.
vi.mock('../../../src/lib/cli/progress.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/cli/progress.js')>()),
  spinner: () => ({
    start: (m: string) => h.spin.push(`start ${m}`),
    stop: (m: string, code?: number) => h.spin.push(`stop ${m}${code ? ` (${code})` : ''}`),
    message: (m: string) => h.spin.push(`message ${m}`),
  }),
}));

const { EFFECTS } = await import('../../../src/lib/deploy/effects/index.js');
const { createK8sDnsWriter } = await import('../../../src/lib/deploy/k8s/dns-record.js');

const DOMAIN = 'e1.example.com';
const IP = '203.0.113.10';

/** A state tracker that records every call, and whose gate a test can close. */
function recordingState(skip = false) {
  return {
    shouldSkip: (id: string, inputs: unknown) => {
      h.events.push(`shouldSkip ${id} ${JSON.stringify(inputs)}`);
      return skip;
    },
    startStep: (id: string, inputs: unknown) => {
      h.events.push(`startStep ${id} ${JSON.stringify(inputs)}`);
    },
    completeStep: (id: string, result: unknown) => {
      h.events.push(`completeStep ${id} ${JSON.stringify(result)}`);
    },
  };
}

interface Flow {
  name: string;
  step: string;
  /** Make the write, the way a deploy with nothing started early does. */
  write: (o: { skip?: boolean; warm?: Promise<unknown> }) => Promise<unknown>;
}

const base = (o: { skip?: boolean; warm?: Promise<unknown> }) => ({
  domain: DOMAIN,
  dnsProvider: 'cloudflare',
  dnsToken: 'tok',
  dnsZoneId: 'zone-1',
  dnsWarmupPromise: o.warm ?? Promise.resolve(),
  state: recordingState(o.skip),
});

const FLOWS: Flow[] = [
  {
    name: 'compose',
    step: 'compose-dns-update',
    write: (o) =>
      (EFFECTS.updateDns as (ctx: unknown) => Promise<void>)({ ...base(o), serverIp: IP }),
  },
  {
    name: 'single-cluster k8s',
    step: 'k8s-dns-update',
    write: (o) =>
      createK8sDnsWriter({ ...base(o), getDnsProvider } as never).finish({ floatingIp: IP }),
  },
];

const INPUTS = JSON.stringify({ domain: DOMAIN, dnsProvider: 'cloudflare', serverIp: IP });

/** The events of the write itself: compose's propagation wait follows it. */
const writeEvents = () => h.events.filter((e) => !e.includes('waitForPropagation'));

beforeEach(() => {
  h.events.length = 0;
  h.spin.length = 0;
  h.setupSimple = vi.fn(async () => {
    h.events.push('setupSimple');
    return { success: true };
  });
});

describe.each(FLOWS)('$name: the gated apex record write', ({ step, write }) => {
  it('warm-up, gate, start, backend, write, complete, in that order and under its step name', async () => {
    await write({});
    expect(writeEvents()).toEqual([
      'perf deploy.dns.warm',
      'perf deploy.dns.warm done',
      `shouldSkip ${step} ${INPUTS}`,
      `startStep ${step} ${INPUTS}`,
      'getDnsProvider cloudflare',
      'perf deploy.dns.create',
      'setupSimple',
      'perf deploy.dns.create done',
      `completeStep ${step} ${JSON.stringify({ serverIp: IP })}`,
    ]);
    expect(h.setupSimple.mock.calls[0].slice(0, 4)).toEqual(['tok', 'zone-1', DOMAIN, IP]);
  });

  it('reads the gate only once the 0.0.0.0 warm-up write has settled', async () => {
    let release!: () => void;
    const warm = new Promise<void>((r) => {
      release = r;
    });
    const run = write({ warm });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.events).toEqual(['perf deploy.dns.warm']);
    release();
    await run;
    expect(h.setupSimple).toHaveBeenCalledTimes(1);
  });

  it('a satisfied gate writes nothing, starts no step and fetches no backend', async () => {
    await write({ skip: true });
    expect(writeEvents()).toEqual([
      'perf deploy.dns.warm',
      'perf deploy.dns.warm done',
      `shouldSkip ${step} ${INPUTS}`,
    ]);
    expect(h.setupSimple).not.toHaveBeenCalled();
  });

  it('a refused write throws one line and leaves the step started, not completed', async () => {
    h.setupSimple = vi.fn(async () => ({ success: false, error: 'zone not found' }));
    await expect(write({})).rejects.toThrow(
      `DNS A record for ${DOMAIN} was not set: zone not found`,
    );
    expect(h.events).toContain(`startStep ${step} ${INPUTS}`);
    expect(h.events).toContain('perf deploy.dns.create done');
    expect(h.events.some((e) => e.startsWith('completeStep'))).toBe(false);
  });
});

describe('compose: what the write shows', () => {
  const ctx = (skip = false) => ({ ...base({ skip }), serverIp: IP });
  const updateDns = EFFECTS.updateDns as (ctx: unknown) => Promise<void>;
  const startDnsUpdate = EFFECTS.startDnsUpdate as (ctx: unknown) => Promise<void>;

  it('written by update-dns itself: its spinner carries the backend progress', async () => {
    h.setupSimple = vi.fn(async (...args: unknown[]) => {
      (args[4] as { onProgress: (m: string) => void }).onProgress('creating records');
      return { success: true };
    });
    await updateDns(ctx());
    expect(h.setupSimple.mock.calls[0]).toHaveLength(5);
    expect(h.spin.slice(0, 3)).toEqual([
      `start Pointing ${DOMAIN} → ${IP}...`,
      'message creating records',
      `stop DNS A record set: ${DOMAIN} → ${IP}`,
    ]);
  });

  it('written in the background by start-dns-update: silent, and update-dns reports it', async () => {
    h.setupSimple = vi.fn(async (...args: unknown[]) => {
      (args[4] as { onProgress: (m: string) => void }).onProgress('creating records');
      return { success: true };
    });
    const c = ctx();
    await startDnsUpdate(c);
    await (c as { dnsUpdatePromise?: Promise<unknown> }).dnsUpdatePromise;
    expect(h.spin).toEqual([]);
    await updateDns(c);
    expect(h.setupSimple).toHaveBeenCalledTimes(1);
    expect(h.spin.slice(0, 2)).toEqual([
      `start Pointing ${DOMAIN} → ${IP}...`,
      `stop DNS A record set: ${DOMAIN} → ${IP}`,
    ]);
  });

  it('a satisfied gate says the record already points there', async () => {
    await updateDns(ctx(true));
    expect(h.spin.slice(0, 2)).toEqual([
      `start Pointing ${DOMAIN} → ${IP}...`,
      `stop DNS A record already points ${DOMAIN} → ${IP}`,
    ]);
  });

  it('a refused write stops the spinner as failed', async () => {
    h.setupSimple = vi.fn(async () => ({ success: false, error: 'zone not found' }));
    await expect(updateDns(ctx())).rejects.toThrow('zone not found');
    expect(h.spin).toEqual([
      `start Pointing ${DOMAIN} → ${IP}...`,
      'stop DNS A record not set (1)',
    ]);
  });
});

describe('single-cluster k8s: what the write shows', () => {
  const writer = (extra: Record<string, unknown> = {}) =>
    createK8sDnsWriter({ ...base({}), getDnsProvider, ...extra } as never);

  it('the early write is silent: it hands the backend a progress sink', async () => {
    const w = writer();
    w.onInfraReady({ floatingIp: IP });
    await vi.waitFor(() => expect(h.setupSimple).toHaveBeenCalledTimes(1));
    expect(h.setupSimple.mock.calls[0]).toEqual([
      'tok',
      'zone-1',
      DOMAIN,
      IP,
      { onProgress: expect.any(Function) },
    ]);
  });

  it("the post-deploy write hands it none, so the backend's own spinner shows", async () => {
    await writer().finish({ floatingIp: IP });
    expect(h.setupSimple).toHaveBeenCalledExactlyOnceWith('tok', 'zone-1', DOMAIN, IP);
  });

  it('records the address it owns before the warm-up wait and the gate', async () => {
    const persistOwnedIp = vi.fn(() => {
      h.events.push('persistOwnedIp');
    });
    await writer({ persistOwnedIp }).finish({ floatingIp: IP });
    expect(h.events.slice(0, 2)).toEqual(['persistOwnedIp', 'perf deploy.dns.warm']);
    expect(persistOwnedIp).toHaveBeenCalledExactlyOnceWith({ ingressIp: IP, floatingIp: IP });
  });
});
