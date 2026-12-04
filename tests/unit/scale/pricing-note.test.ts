import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// scale shows the env's own provider pricing page before it changes anything,
// on both the compose and the k8s path: a cost disclosure the user reads
// before confirming.

const costNotes: string[] = [];
const confirmed: string[] = [];
vi.mock('@clack/prompts', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    intro() {},
    note: (msg: string, title?: string) => {
      if (title === 'Cost') costNotes.push(msg);
    },
    outro() {},
    // The compose scale's confirmation, declined: it comes after the note.
    confirm: async ({ message }: { message: string }) => {
      confirmed.push(message);
      return false;
    },
    cancel() {},
    spinner: () => ({ start() {}, stop() {}, message() {} }),
    log: { info() {}, warn() {}, step() {}, success() {}, message() {}, error() {} },
  };
});

let projectConfig: Record<string, unknown> = {};
vi.mock('../../../src/lib/project-guard.js', () => ({
  assertInProjectDir: () => projectConfig,
}));
vi.mock('../../../src/lib/cli/intro.js', () => ({ introCommand: () => {} }));
vi.mock('../../../src/lib/operator-ip.js', () => ({
  ensureOperatorIpAccess: async () => ({ added: false }),
}));
vi.mock('../../../src/lib/operator-ip-gate.js', () => ({ requireOperatorIpAccess: vi.fn() }));
vi.mock('../../../src/lib/deploy/compose/server-state-sync.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  resolveServerStateOptions: async () => ({}),
}));
vi.mock('../../../src/lib/iac/converge-cluster.js', () => ({
  convergeClusterInfra: vi.fn(async () => ({ outputs: {} })),
}));
// The scale stops at its plan: only what it prints before matters here.
vi.mock('../../../src/lib/deploy/plan/runner.js', () => ({ runPlan: vi.fn() }));
vi.mock('../../../src/lib/providers/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  resolveProviderToken: () => null,
}));

const { run } = await import('../../../src/scale.js');
const { runPlan } = await import('../../../src/lib/deploy/plan/runner.js');
const { HetznerProvider } = await import('../../../src/lib/providers/hetzner.js');
const { DigitalOceanProvider } = await import('../../../src/lib/providers/digitalocean.js');
const { seedCatalog } = await import('../helpers/catalog-fixtures.js');

let restore: (() => void) | undefined;
beforeEach(() => {
  costNotes.length = 0;
  confirmed.length = 0;
  vi.mocked(runPlan).mockClear();
  for (const P of [HetznerProvider, DigitalOceanProvider]) {
    vi.spyOn(P, 'promptApiToken').mockResolvedValue('tok' as never);
    vi.spyOn(P, 'fetchServerTypes').mockResolvedValue(false as never);
  }
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
});
afterEach(() => {
  restore?.();
  restore = undefined;
  vi.restoreAllMocks();
});

describe('scale prints the provider pricing page before it changes anything', () => {
  it('compose on Hetzner, before the confirmation (declined: nothing runs)', async () => {
    restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner');
    projectConfig = {
      projectName: 'proj',
      environments: {
        prod: {
          status: 'deployed',
          provider: 'hetzner',
          deployMode: 'compose',
          region: 'nbg1',
          serverType: 'cpx22',
          servers: [{ id: 1, ip: '203.0.113.10' }],
        },
      },
    };
    await expect(run(['prod', '-type', 'cpx32'])).rejects.toThrow('exit 1');
    expect(confirmed).toEqual(['Scale 1 server from cpx22 to cpx32?']);
    expect(runPlan).not.toHaveBeenCalled();
    expect(costNotes).toEqual(['Current Hetzner Cloud pricing: https://www.hetzner.com/cloud/']);
  });

  it('k8s on DigitalOcean', async () => {
    projectConfig = {
      projectName: 'proj',
      environments: {
        prod: {
          status: 'deployed',
          provider: 'digitalocean',
          deployMode: 'kubernetes',
          region: 'sfo3',
          masterServerType: 's-2vcpu-4gb-amd',
          dbServerType: 's-1vcpu-2gb-amd',
          workerServerType: 's-2vcpu-4gb-amd',
        },
      },
    };
    await run(['prod', '-y', '-type', 's-4vcpu-8gb']);
    expect(runPlan).toHaveBeenCalled();
    expect(costNotes).toEqual([
      `Current DigitalOcean pricing: ${DigitalOceanProvider.PRICING_URL}`,
    ]);
  });
});
