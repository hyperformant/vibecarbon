/**
 * Both HA tiers write their records through one writer, writeHaRecords
 * (dns-result.js), from the deploy's nodes: the provider's setupHA with the
 * apex and wildcard at the role primary and one health check per node named
 * by its stack. The address a record points at stays each tier's: a compose
 * server's own IP, a k8s side's ingress IP.
 *
 * What stays each tier's own, and is tested here: k8s-ha records its targets
 * on disk before the write (compose-ha did at persist-pending-config); k8s-ha
 * writes again at its barrier only when an IP moved; compose-ha's barrier
 * waits for propagation. The missing-token warning is both tiers' now (k8s-ha
 * had it, compose-ha was silent).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({
  order: [] as string[],
  setupHA: vi.fn(),
  saved: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../../src/lib/dns-provider.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  getDnsProvider: async () => ({ setupHA: H.setupHA }),
}));
// k8s-ha's on-disk targets: record each write, in order with the DNS calls.
vi.mock('../../../src/lib/config.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  updateProjectConfig: (fn: (c: Record<string, unknown>) => void) => {
    const config = { environments: { prod: {} as Record<string, unknown> } };
    fn(config);
    H.order.push('saved');
    H.saved.push(config.environments.prod);
  },
}));
vi.mock('../../../src/lib/dns-propagation.js', () => ({
  waitForDNSPropagation: vi.fn(async () => true),
}));

const p = await import('@clack/prompts');
const { writeHaRecords, writesHaRecords, haRecordTarget } = await import(
  '../../../src/lib/deploy/dns-result.js'
);
const { COMPOSE_HA_EFFECTS } = await import('../../../src/lib/deploy/effects/compose-ha.js');
const { K8S_HA_EFFECTS, k8sHaSideNode } = await import('../../../src/lib/deploy/effects/k8s-ha.js');

const DNS = {
  projectName: 'proj',
  environment: 'prod',
  domain: 'app.example.com',
  dnsProvider: 'cloudflare',
  dnsToken: 'tok',
  dnsZoneId: 'zone-1',
};

/** The same pair as each tier records it: compose by server IP, k8s by ingress IP. */
const composeNodes = [
  { role: 'primary', stack: 'prod-primary', ip: '203.0.113.1', region: 'nbg1' },
  { role: 'standby', stack: 'prod-standby', ip: '203.0.113.2', region: 'hel1' },
];
const k8sNodes = () => [
  k8sHaSideNode(
    'primary',
    { stack: 'prod-primary', masterIp: '198.51.100.1', floatingIp: '203.0.113.1' },
    'nbg1',
  ),
  k8sHaSideNode(
    'standby',
    { stack: 'prod-standby', masterIp: '198.51.100.2', floatingIp: '203.0.113.2' },
    'hel1',
  ),
];

const composeCtx = (over: Record<string, unknown> = {}) => ({
  ...DNS,
  projectConfig: { projectName: 'proj' },
  primary: { ip: '203.0.113.1' },
  standby: { ip: '203.0.113.2' },
  nodes: composeNodes,
  onProgress: () => {},
  ...over,
});
const k8sCtx = (over: Record<string, unknown> = {}) => ({
  options: { ...DNS },
  nodes: k8sNodes(),
  dnsUpdatePromise: Promise.resolve(null),
  ...over,
});

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  H.order.length = 0;
  H.saved.length = 0;
  H.setupHA.mockReset();
  H.setupHA.mockImplementation(async () => {
    H.order.push('setupHA');
    return { success: true, mode: 'dns' };
  });
  warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
  vi.spyOn(p.log, 'info').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const callsBut = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.map((c) => (c as unknown[]).slice(0, 4));

describe('writeHaRecords, both HA tiers’ one writer', () => {
  it('compose-ha and k8s-ha write the same DNS calls for the same pair', async () => {
    const compose = composeCtx();
    await COMPOSE_HA_EFFECTS.haStartDnsUpdate(compose);
    await COMPOSE_HA_EFFECTS.haUpdateDns(compose);
    const composeCalls = callsBut(H.setupHA);
    H.setupHA.mockClear();
    await K8S_HA_EFFECTS.haK8sUpdateDns(k8sCtx());
    expect(callsBut(H.setupHA)).toEqual(composeCalls);
    expect(composeCalls).toEqual([
      [
        'tok',
        'zone-1',
        'app.example.com',
        [
          { healthCheck: 'proj-prod-primary-health', ip: '203.0.113.1' },
          { healthCheck: 'proj-prod-standby-health', ip: '203.0.113.2' },
        ],
      ],
    ]);
  });

  it("each tier's target: a compose server's own IP, a k8s side's ingress IP", () => {
    expect(composeNodes.map(haRecordTarget)).toEqual(['203.0.113.1', '203.0.113.2']);
    // Never the k8s master's own address when the cluster has an ingress IP.
    expect(k8sNodes().map(haRecordTarget)).toEqual(['203.0.113.1', '203.0.113.2']);
    // DigitalOcean and Vultr: the master's own address is the ingress IP.
    const doNode = k8sHaSideNode(
      'primary',
      { stack: 'prod-primary', masterIp: '198.51.100.1' },
      'nyc3',
    );
    expect(haRecordTarget(doNode)).toBe('198.51.100.1');
  });

  it('the role primary is the apex target whatever the order of the nodes', async () => {
    const swapped = [composeNodes[1], composeNodes[0]];
    const where = await writeHaRecords(DNS, swapped);
    expect(where).toEqual({ primaryIp: '203.0.113.1', standbyIp: '203.0.113.2' });
    expect((H.setupHA.mock.calls[0] as unknown[])[3]).toEqual([
      { healthCheck: 'proj-prod-primary-health', ip: '203.0.113.1' },
      { healthCheck: 'proj-prod-standby-health', ip: '203.0.113.2' },
    ]);
  });

  it('after a failover each health check keeps its stack name', async () => {
    const failedOver = [
      { role: 'primary', stack: 'prod-standby', ip: '203.0.113.2' },
      { role: 'standby', stack: 'prod-primary', ip: '203.0.113.1' },
    ];
    await writeHaRecords(DNS, failedOver);
    expect((H.setupHA.mock.calls[0] as unknown[])[3]).toEqual([
      { healthCheck: 'proj-prod-standby-health', ip: '203.0.113.2' },
      { healthCheck: 'proj-prod-primary-health', ip: '203.0.113.1' },
    ]);
  });

  it('waits for the 0.0.0.0 warm-up write of the same apex record first', async () => {
    let release = () => {};
    const warmup = new Promise<void>((r) => {
      release = r;
    });
    const write = writeHaRecords(DNS, composeNodes, { warmup });
    await new Promise((r) => setTimeout(r, 10));
    expect(H.setupHA).not.toHaveBeenCalled();
    release();
    await write;
    expect(H.setupHA).toHaveBeenCalledTimes(1);
  });

  it('a refused write throws, naming the provider and the domain', async () => {
    H.setupHA.mockResolvedValue({ success: false, error: 'rate limited' });
    await expect(writeHaRecords(DNS, composeNodes)).rejects.toThrow(
      'Cloudflare HA DNS records for app.example.com was not set: rate limited',
    );
  });

  it('writes only with a domain, a managed provider, its token and zone id', () => {
    expect(writesHaRecords(DNS)).toBe(true);
    expect(writesHaRecords({ ...DNS, dnsProvider: 'manual' })).toBe(false);
    expect(writesHaRecords({ ...DNS, dnsToken: null })).toBe(false);
    expect(writesHaRecords({ ...DNS, dnsZoneId: null })).toBe(false);
    expect(writesHaRecords({ ...DNS, domain: null })).toBe(false);
  });
});

describe('what stays each tier’s own', () => {
  // k8s-ha's early write (inside the cluster fan-out) passes the same silent
  // onProgress: preplan-spinner-coverage.test.ts pins it.
  it("compose-ha's early write is silent (the boot spinner owns the line)", async () => {
    const ctx = composeCtx() as Record<string, unknown>;
    await COMPOSE_HA_EFFECTS.haStartDnsUpdate(ctx);
    await ctx.dnsUpdatePromise;
    const [, , , , opts] = H.setupHA.mock.calls[0] as unknown[];
    expect(typeof (opts as { onProgress?: unknown }).onProgress).toBe('function');
  });

  it("k8s-ha's barrier writes the targets on disk before the records point at them", async () => {
    await K8S_HA_EFFECTS.haK8sUpdateDns(k8sCtx());
    expect(H.order).toEqual(['saved', 'setupHA']);
    expect(H.saved[0]).toEqual({
      ha: {
        primary: { ingressIp: '203.0.113.1', floatingIp: '203.0.113.1' },
        standby: { ingressIp: '203.0.113.2', floatingIp: '203.0.113.2' },
      },
    });
    // Its barrier rewrite runs under its own spinner (setupHA's).
    const [, , , , opts] = H.setupHA.mock.calls[0] as unknown[];
    expect((opts as { onProgress?: unknown }).onProgress).toBeUndefined();
  });

  it("compose-ha's write saves nothing: persist-pending-config already did", async () => {
    await COMPOSE_HA_EFFECTS.haStartDnsUpdate(composeCtx());
    await COMPOSE_HA_EFFECTS.haUpdateDns(composeCtx({ dnsUpdatePromise: undefined }));
    expect(H.saved).toEqual([]);
  });

  it("k8s-ha's barrier writes again only when an IP moved since the early write", async () => {
    const early = { primaryIp: '203.0.113.1', standbyIp: '203.0.113.2' };
    await K8S_HA_EFFECTS.haK8sUpdateDns(k8sCtx({ dnsUpdatePromise: Promise.resolve(early) }));
    expect(H.setupHA).not.toHaveBeenCalled();
    await K8S_HA_EFFECTS.haK8sUpdateDns(
      k8sCtx({ dnsUpdatePromise: Promise.resolve({ ...early, primaryIp: '203.0.113.9' }) }),
    );
    expect(H.setupHA).toHaveBeenCalledTimes(1);
  });

  it("k8s-ha's barrier rewrite waits for the warm-up too", async () => {
    let release = () => {};
    const dnsWarmupPromise = new Promise<void>((r) => {
      release = r;
    });
    const barrier = K8S_HA_EFFECTS.haK8sUpdateDns(k8sCtx({ dnsWarmupPromise }));
    await new Promise((r) => setTimeout(r, 10));
    expect(H.setupHA).not.toHaveBeenCalled();
    release();
    await barrier;
    expect(H.setupHA).toHaveBeenCalledTimes(1);
  });

  it("compose-ha's barrier awaits the early write and then waits for propagation", async () => {
    const { waitForDNSPropagation } = await import('../../../src/lib/dns-propagation.js');
    const ctx = composeCtx();
    await COMPOSE_HA_EFFECTS.haStartDnsUpdate(ctx);
    await COMPOSE_HA_EFFECTS.haUpdateDns(ctx);
    expect(H.setupHA).toHaveBeenCalledTimes(1);
    expect(waitForDNSPropagation).toHaveBeenCalledWith('app.example.com', '203.0.113.1', 120_000);
  });

  it.each([
    ['compose-ha', () => COMPOSE_HA_EFFECTS.haUpdateDns(composeCtx({ dnsZoneId: null }))],
    [
      'k8s-ha',
      () => K8S_HA_EFFECTS.haK8sUpdateDns(k8sCtx({ options: { ...DNS, dnsZoneId: null } })),
    ],
  ])(
    '%s: no zone id is one warning to set the records by hand, and no write',
    async (_tier, run) => {
      await run();
      expect(H.setupHA).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'Cloudflare HA DNS skipped (missing token or zone id): configure DNS manually',
      );
    },
  );
});
