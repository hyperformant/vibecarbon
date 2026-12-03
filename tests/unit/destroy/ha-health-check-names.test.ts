import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Destroy deletes the health checks an HA deploy created (Cloudflare's
 * setupHA makes one per node). It used to miss every one: k8s-ha named them by
 * region (`<project>-<region>`, two environments in the same regions shared
 * them) and destroy derived `<server.name>-health` from the saved servers,
 * which k8s-ha saves as `primary` and `standby`. Both sides now name a node's
 * check by its Pulumi stack (haHealthCheckName), which a failover never
 * changes, and destroy derives the names from the saved config
 * (planDestroyTargets).
 *
 * Each case runs the tier's real DNS writer for what deploy hands setupHA, and
 * the tier's real destroy path, over a config shaped as that tier saves it,
 * for what destroy deletes.
 */

const dns = {
  setupHA: vi.fn(async () => ({ success: true })),
  deleteApexAndWildcard: vi.fn(async () => ({
    deletedAny: true,
    preservedTargets: [],
    failed: [],
  })),
  deleteHealthCheck: vi.fn(async () => true),
};
vi.mock('../../../src/lib/dns-provider.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  getDnsProvider: async () => dns,
  resolveDnsToken: () => 'cf-token',
}));

// k8s-ha records its targets on disk before the write; nothing to keep here.
vi.mock('../../../src/lib/config.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  updateProjectConfig: () => {},
}));

// The compose teardown's compute side: a provider that finds nothing.
class NoServers {
  static NAME = 'Fake';
  async listServersDetailed() {
    return { items: [], complete: true };
  }
  serverLabels() {
    return {};
  }
  labelValue(_key: string, value: string) {
    return value;
  }
  async findServersByName() {
    return [];
  }
  async deleteServer() {
    return true;
  }
  async deleteFirewallByName() {
    return { deleted: false };
  }
  async deleteSSHKeyByName() {
    return false;
  }
}
vi.mock('../../../src/lib/providers/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  providerFor: () => NoServers,
}));

vi.mock('@clack/prompts', () => {
  const mk = () => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() });
  return {
    spinner: mk,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(), step: vi.fn() },
  };
});

const { EFFECTS } = await import('../../../src/lib/deploy/effects/index.js');
const { k8sHaSideNode } = await import('../../../src/lib/deploy/effects/k8s-ha.js');
const { cleanupDnsRecords, DESTROY_EFFECTS, planDestroyTargets } = await import(
  '../../../src/destroy.js'
);
const { createLeakLedger } = await import('../../../src/lib/destroy/leak-ledger.js');

const PROJECT = 'quorum';
const DNS = { dnsProvider: 'cloudflare', dns: { provider: 'cloudflare', zoneId: 'zone-1' } };

/** The health check names the deploy handed setupHA. */
const deployedNames = () =>
  (dns.setupHA.mock.calls[0] as unknown[])[3] as Array<{ healthCheck: string }>;

/** What destroy deleted, less the domain's own check (setupSimple's, not setupHA's). */
const deletedHaNames = (domain: string) =>
  dns.deleteHealthCheck.mock.calls
    .map((call) => (call as unknown[])[2] as string)
    .filter((name) => name !== `${domain}-health`);

beforeEach(() => {
  for (const fn of Object.values(dns)) fn.mockClear();
});

describe('compose-ha: destroy deletes the health checks deploy created', () => {
  const domain = 'e2.example.com';
  /** As persist-pending-config saves it: servers by stack, ha naming each role's stack. */
  const saved = (primaryStack: string, standbyStack: string) => ({
    status: 'deployed',
    deployMode: 'compose-ha',
    provider: 'hetzner',
    ha: {
      enabled: true,
      failoverRegion: 'hel1',
      primary: { stack: `e2-${primaryStack}` },
      standby: { stack: `e2-${standbyStack}` },
    },
    servers: [
      {
        name: `${PROJECT}-e2-${primaryStack}`,
        stack: `e2-${primaryStack}`,
        id: 1,
        ip: '203.0.113.1',
      },
      {
        name: `${PROJECT}-e2-${standbyStack}`,
        stack: `e2-${standbyStack}`,
        id: 2,
        ip: '203.0.113.2',
      },
    ],
    domain,
    ...DNS,
  });

  it.each([
    ['a first deploy', 'primary', 'standby'],
    ['after a failover (the standby stack serves)', 'standby', 'primary'],
  ])('%s', async (_case, primaryStack, standbyStack) => {
    const ctx: Record<string, unknown> = {
      projectConfig: { projectName: PROJECT },
      environment: 'e2',
      domain,
      dnsProvider: 'cloudflare',
      dnsZoneId: 'zone-1',
      dnsToken: 'tok',
      primary: { ip: '203.0.113.1', stack: primaryStack },
      standby: { ip: '203.0.113.2', stack: standbyStack },
      // The pair as persist-pending-config records it: each by its stack.
      nodes: [
        { role: 'primary', stack: `e2-${primaryStack}`, ip: '203.0.113.1' },
        { role: 'standby', stack: `e2-${standbyStack}`, ip: '203.0.113.2' },
      ],
    };
    await EFFECTS.haStartDnsUpdate(ctx);
    await ctx.dnsUpdatePromise;

    const envConfig = saved(primaryStack, standbyStack);
    const spin = { start: () => {}, stop: () => {}, message: () => {} };
    const results = {
      leaks: createLeakLedger(),
      servers: [] as string[],
      firewalls: [] as string[],
      sshKeys: [] as string[],
      dns: [] as string[],
      healthChecks: [] as string[],
    };
    // The compose teardown, which compose-ha's destroy plan runs.
    await DESTROY_EFFECTS.destroyComposeServices(
      {
        plan: planDestroyTargets(envConfig, { projectName: PROJECT }, 'e2'),
        envConfig,
        projectConfig: { projectName: PROJECT },
        environment: 'e2',
        providerToken: 'hz-token',
        results,
        spinner: spin,
        tracker: { spinner: () => spin },
        cwd: '/tmp/vibecarbon-ha-health-check-nowhere',
        args: {},
      },
      {},
    );

    const names = deployedNames().map((s) => s.healthCheck);
    expect(names).toEqual([
      `${PROJECT}-e2-${primaryStack}-health`,
      `${PROJECT}-e2-${standbyStack}-health`,
    ]);
    expect(deletedHaNames(domain).sort()).toEqual([...names].sort());
    expect(results.healthChecks.sort()).toEqual([...names, `${domain}-health`].sort());
    expect(results.leaks.entries).toEqual([]);
  });
});

describe('k8s-ha: destroy deletes the health checks deploy created', () => {
  const domain = 'e4.example.com';
  const cluster = (ip: string, stack: string) => ({ masterIp: ip, floatingIp: ip, stack });
  /** As the orchestrator's success save writes it (ha.primary/standby by role). */
  const saved = (primaryStack: string, standbyStack: string) => ({
    status: 'deployed',
    deployMode: 'kubernetes',
    provider: 'hetzner',
    region: 'nbg1',
    secondaryRegion: 'hel1',
    ha: {
      enabled: true,
      failoverRegion: 'hel1',
      primary: { ingressIp: '203.0.113.11', floatingIp: '203.0.113.11', stack: primaryStack },
      standby: { ingressIp: '203.0.113.12', floatingIp: '203.0.113.12', stack: standbyStack },
    },
    servers: [
      { name: 'primary', role: 'primary', ip: '198.51.100.1' },
      { name: 'standby', role: 'standby', ip: '198.51.100.2' },
    ],
    domain,
    ...DNS,
  });

  it.each([
    ['a first deploy', 'e4-primary', 'e4-standby'],
    ['after a failover (the standby stack serves)', 'e4-standby', 'e4-primary'],
  ])('%s', async (_case, primaryStack, standbyStack) => {
    const envConfig = saved(primaryStack, standbyStack);
    await EFFECTS.haK8sUpdateDns({
      options: {
        projectName: PROJECT,
        environment: 'e4',
        domain,
        dnsProvider: 'cloudflare',
        dnsZoneId: 'zone-1',
        dnsToken: 'tok',
        haStacks: { primary: envConfig.ha.primary, standby: envConfig.ha.standby },
      },
      // The pair as the fan-out records it.
      nodes: [
        k8sHaSideNode('primary', cluster('203.0.113.11', primaryStack), 'nbg1'),
        k8sHaSideNode('standby', cluster('203.0.113.12', standbyStack), 'hel1'),
      ],
      dnsUpdatePromise: Promise.resolve(null),
    });

    const plan = planDestroyTargets(envConfig, { projectName: PROJECT }, 'e4');
    const results = {
      dns: [] as string[],
      healthChecks: [] as string[],
      leaks: { leak: vi.fn(), foreign: vi.fn() },
    };
    await cleanupDnsRecords({
      envConfig,
      ownedIps: plan.ownedIps,
      healthChecks: plan.healthChecks,
      providerToken: 'hz-token',
      s: { start: () => {}, stop: () => {}, message: () => {} },
      results,
    });

    const names = deployedNames().map((s) => s.healthCheck);
    expect(names).toEqual([
      `${PROJECT}-${primaryStack}-health`,
      `${PROJECT}-${standbyStack}-health`,
    ]);
    expect(deletedHaNames(domain).sort()).toEqual([...names].sort());
    expect(results.leaks.leak).not.toHaveBeenCalled();
  });
});

it('two environments in the same regions never share a health check name', () => {
  const names = (environment: string) =>
    planDestroyTargets(
      {
        deployMode: 'kubernetes',
        ha: { enabled: true },
        secondaryRegion: 'hel1',
        domain: `${environment}.example.com`,
      },
      { projectName: PROJECT },
      environment,
    ).healthChecks;
  expect(names('e4').filter((n: string) => names('e5').includes(n))).toEqual([]);
});
