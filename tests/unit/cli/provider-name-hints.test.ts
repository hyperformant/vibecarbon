/**
 * The console hints and progress lines destroy and scale print name the
 * environment's own provider (Provider.NAME, TOKEN_ENV, PRICING_URL), never a
 * hardcoded "Hetzner". Each case runs the real code path against a provider
 * named FakeCloud, so a literal provider name anywhere on the path fails it.
 */
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const FAKE = { NAME: 'FakeCloud', TOKEN_ENV: 'FAKECLOUD_API_TOKEN' };

const out = vi.hoisted(() => ({
  notes: [] as string[],
  warns: [] as string[],
  errors: [] as string[],
  starts: [] as string[],
}));
vi.mock('@clack/prompts', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    intro() {},
    outro() {},
    note: (msg: string) => out.notes.push(msg),
    log: {
      info() {},
      step() {},
      success() {},
      message() {},
      warn: (msg: string) => out.warns.push(msg),
      error: (msg: string) => out.errors.push(msg),
    },
  };
});
vi.mock('../../../src/lib/cli/progress.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  spinner: () => ({
    start: (m: string) => out.starts.push(m),
    stop() {},
    error() {},
    message() {},
  }),
}));
vi.mock('../../../src/lib/cli/intro.js', () => ({ introCommand: () => {} }));

/** What providerFor answers once a test sets it; the real one until then (destroy's SPEC reads it at load). */
const holder = vi.hoisted(() => ({ Provider: null as unknown }));
const s3 = vi.hoisted(() => ({
  emptyAndDeleteBucket: async (_b: string): Promise<unknown> => ({ deleted: true }),
  locateBucket: async () => null,
  bucketListedIn: async () => null,
  addressableRegions: () => ['fsn1'],
}));
vi.mock('../../../src/lib/providers/index.js', async (orig) => {
  const real = (await orig()) as { providerFor: (...a: unknown[]) => unknown };
  return {
    ...real,
    providerFor: (...a: unknown[]) => holder.Provider ?? real.providerFor(...a),
    getObjectStorageProvider: async () => s3,
    // No token anywhere: the orphan path stops at it, and scale fetches no catalog.
    resolveProviderToken: () => '',
  };
});

const projectHolder = vi.hoisted(() => ({ config: {} as Record<string, unknown> }));
vi.mock('../../../src/lib/project-guard.js', () => ({
  assertInProjectDir: () => projectHolder.config,
}));
vi.mock('../../../src/lib/config.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  loadProjectConfig: () => projectHolder.config,
}));
vi.mock('../../../src/lib/iac/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  listStacks: async () => ['leaked-env'],
}));
vi.mock('../../../src/lib/operator-ip.js', () => ({
  ensureOperatorIpAccess: async () => ({ added: false }),
}));
vi.mock('../../../src/lib/deploy/compose/server-state-sync.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  resolveServerStateOptions: async () => ({}),
}));
// The k8s stack's own destroy is out of scope: it succeeds.
vi.mock('../../../src/lib/deploy/k8s/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  destroyK8s: async () => ({ destroyed: true, resourcesDeleted: 1, summary: { delete: 1 } }),
}));
vi.mock('../../../src/lib/iac/converge-cluster.js', () => ({
  convergeClusterInfra: async () => ({ outputs: {} }),
}));

const destroyJs = await import('../../../src/destroy.js');
const { SCALE_EFFECTS, run: scale } = await import('../../../src/scale.js');
const { createLeakLedger } = await import('../../../src/lib/destroy/leak-ledger.js');
const { HetznerProvider } = await import('../../../src/lib/providers/hetzner.js');
const { teardownProvider } = await import('../../_shared/teardown-provider.js');
const { seedCatalog } = await import('../helpers/catalog-fixtures.js');

type Effect = (ctx: unknown, a?: unknown) => Promise<void>;
const DESTROY_EFFECTS = destroyJs.DESTROY_EFFECTS as unknown as Record<string, Effect>;
type Entry = { resourceClass: string; resource: string; hint: string };
const spin = { start() {}, stop() {}, message() {} };

class Exit extends Error {}
beforeEach(() => {
  for (const list of Object.values(out)) list.length = 0;
  vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Exit();
  }) as never);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'clear').mockImplementation(() => {});
});
afterEach(() => {
  holder.Provider = null;
  vi.restoreAllMocks();
});

describe('destroy: the app bucket -purge could not delete', () => {
  const BUCKET = 'myapp-cd9ecc-prod-storage';
  const credentials: { value: object | null } = { value: { accessKey: 'a', secretKey: 's' } };
  async function purgeAppBucket() {
    holder.Provider = { ...FAKE, promptObjectStorageCredentials: async () => credentials.value };
    const envConfig = {
      provider: 'hetzner',
      deployMode: 'compose',
      status: 'deployed',
      s3: { bucket: BUCKET, region: 'fsn1' },
    };
    const leaks = createLeakLedger();
    await DESTROY_EFFECTS.deleteAppBucket({
      envConfig,
      projectConfig: {
        projectName: 'myapp',
        bucketSalt: 'cd9ecc',
        environments: { prod: envConfig },
      },
      environment: 'prod',
      args: { purgeBackups: true },
      results: { leaks, s3Bucket: null },
      spinner: spin,
      isK8s: false,
    });
    return leaks.entries as Entry[];
  }

  it('with no credentials, points to the provider console and never to a rerun', async () => {
    credentials.value = null;
    try {
      const [entry, ...rest] = await purgeAppBucket();
      expect(rest).toEqual([]);
      expect(entry.hint).toBe(
        'Empty it via the FakeCloud Object Storage console, then DeleteBucket; it keeps billing until removed.',
      );
      expect(entry.hint).not.toMatch(/again|re-?run/i);
    } finally {
      credentials.value = { accessKey: 'a', secretKey: 's' };
    }
  });

  it('when the delete fails, says to empty it in the provider console', async () => {
    const emptyAndDelete = vi
      .spyOn(s3, 'emptyAndDeleteBucket')
      .mockRejectedValue(new Error('HTTP 500'));
    const [entry] = await purgeAppBucket();
    expect(emptyAndDelete).toHaveBeenCalledWith(BUCKET);
    expect(entry.hint).toBe(
      'Empty manually via the FakeCloud Object Storage console, then DeleteBucket. Bucket continues to incur storage charges until deleted.',
    );
  });
});

describe('destroy: a compose firewall or SSH key that would not delete', () => {
  async function destroyCompose() {
    function FakeProvider() {
      return teardownProvider({
        ctor: FakeProvider,
        methods: {
          listServersDetailed: async () => ({ items: [], complete: true }),
          deleteFirewallByName: async () => ({
            deleted: false,
            everExisted: true,
            apiError: new Error('still attached'),
          }),
          deleteSSHKeyByName: async () => {
            throw new Error('HTTP 503');
          },
        },
        serverIdsEmpty: true,
        deleted: () => ({ deleted: false, everExisted: false, apiError: null }),
      });
    }
    Object.assign(FakeProvider, { ...FAKE, COMPOSE_FLOATING_IP: false });
    holder.Provider = FakeProvider;
    const envConfig = { deployMode: 'compose', provider: 'hetzner', region: 'nbg1', servers: [] };
    const results = {
      leaks: createLeakLedger(),
      servers: [],
      firewalls: [],
      sshKeys: [],
      dns: [],
      healthChecks: [],
      volumes: [],
      loadBalancers: [],
    };
    await DESTROY_EFFECTS.destroyComposeServices(
      {
        plan: destroyJs.planDestroyTargets(envConfig, { projectName: 'proj' }, 'prod'),
        envConfig,
        projectConfig: { projectName: 'proj' },
        environment: 'prod',
        providerToken: 'tok',
        results,
        spinner: spin,
        tracker: { spinner: () => spin },
        cwd: '/nonexistent-vibecarbon-cwd',
        args: {},
      },
      {},
    );
    return results.leaks.entries as Entry[];
  }

  it('the leaked firewall names the provider console', async () => {
    const firewall = (await destroyCompose()).find((e) => e.resourceClass === 'firewall');
    expect(firewall?.hint).toBe(
      'Delete it via the FakeCloud console, because a leaked firewall makes the next deploy fail with a name-already-in-use error.',
    );
  });

  it('the leaked SSH key names the provider console, with no em dash', async () => {
    const key = (await destroyCompose()).find((e) => e.resourceClass === 'ssh-key');
    expect(key?.hint).toBe(
      "Delete it via the FakeCloud console, because a leaked key blocks the next deploy's key registration by name.",
    );
  });
});

describe('destroy: the k8s backstop SSH key it could not check', () => {
  it('names the provider console, with no em dash', async () => {
    function FakeProvider() {
      return teardownProvider({
        ctor: FakeProvider,
        methods: {
          listServersDetailed: async () => ({ items: [], complete: true }),
          deleteSSHKeyByName: async () => {
            throw new Error('HTTP 503');
          },
        },
        serverIdsEmpty: true,
        deleted: () => ({ deleted: false, everExisted: false, apiError: null }),
      });
    }
    Object.assign(FakeProvider, { ...FAKE, K8S_DESTROY_BACKSTOP: true });
    const results = {
      leaks: createLeakLedger(),
      firewalls: [],
      sshKeys: [],
      unreleasedReservedIps: [],
    };
    await destroyJs.sweepK8sBackstopTargets({
      provider: FakeProvider(),
      targets: destroyJs.planK8sBackstopTargets({
        plan: { tier: 'k8s', stackEnvs: ['prod'] },
        envConfig: { region: 'nbg1' },
        projectConfig: { projectName: 'proj' },
      }),
      results,
      s: spin,
      projectName: 'proj',
      environment: 'prod',
      args: {},
    });
    const key = (results.leaks.entries as Entry[]).find((e) => e.resourceClass === 'ssh-key');
    expect(key?.hint).toBe(
      "Delete it via the FakeCloud console, because a leaked key blocks the next deploy's key registration by name.",
    );
  });
});

describe('destroy: a k8s volume left in place', () => {
  it('says to delete it in the provider console (Volumes) and names no repo script', async () => {
    function FakeProvider() {
      return teardownProvider({
        ctor: FakeProvider,
        methods: {
          listServersDetailed: async () => ({ items: [], complete: true }),
          listVolumesDetailed: async () => ({
            items: [
              { id: 'vol-1', name: 'pvc-01234567-89ab-cdef-0123-456789abcdef', region: 'nbg1' },
            ],
            complete: true,
          }),
          volumeName: (v: { name: string }) => v.name,
          volumeRegion: (v: { region: string }) => v.region,
          volumeLabels: () => ({}),
          volumeCreatedAt: () => null,
          volumeAttachedServerIds: () => [],
          labelValue: (_k: string, v: string) => v,
          deleteReservedIpsByLabels: async () => ({ deleted: [], failed: [] }),
        },
        serverIdsEmpty: true,
        deleted: () => ({ deleted: false, everExisted: false, apiError: null, removed: true }),
      });
    }
    // No owner signal on these volumes: a pvc-* one in the cluster's region is reported, never deleted.
    Object.assign(FakeProvider, {
      ...FAKE,
      K8S_DESTROY_BACKSTOP: true,
      ORPHAN_VOLUME_REGION_GUESS: false,
      getPublicIP: () => null,
    });
    holder.Provider = FakeProvider;
    const leaks = createLeakLedger();
    await DESTROY_EFFECTS.destroyK8sInfra(
      {
        plan: {
          tier: 'k8s',
          stackEnvs: ['prod'],
          hasPulumiStack: true,
          clusterNames: ['proj-prod'],
          ownedIps: [],
        },
        // The master is on record but no kubeconfig was fetched, so the
        // PersistentVolume capture fails and the volume's owner is unknown.
        envConfig: {
          provider: 'hetzner',
          tier: 'k8s',
          region: 'nbg1',
          servers: [{ role: 'master', name: 'master', ip: '203.0.113.7', id: 'srv-1' }],
        },
        projectConfig: { projectName: 'proj' },
        environment: 'prod',
        providerToken: 'tok',
        results: {
          leaks,
          servers: [],
          firewalls: [],
          sshKeys: [],
          dns: [],
          healthChecks: [],
          volumes: [],
          loadBalancers: [],
          unreleasedReservedIps: [],
        },
        spinner: spin,
        tracker: { spinner: () => spin },
        cwd: '/nonexistent-vibecarbon-cwd',
      },
      {},
    );
    const deferred = (leaks.entries as Entry[]).find((e) => e.resourceClass === 'volume-deferred');
    expect(deferred?.hint).toBe(
      'Confirm no live cluster owns it, then delete it in the FakeCloud console (Volumes); it keeps billing until it is removed.',
    );
    expect(deferred?.hint).not.toMatch(/sweep-|scripts\//);
  });
});

describe('destroy: a k8s stack the second pass could not finish', () => {
  it('says to clean up in the provider console', async () => {
    await destroyJs.settleFailedStackDestroys({
      stacks: [{ stackEnv: 'prod', dirLabel: '', error: new Error('pulumi failed') }],
      sweptStacks: new Set(),
      destroyAgain: async () => ({ destroyed: true }),
      environment: 'prod',
      args: {},
      results: { leaks: createLeakLedger() },
      providerName: FAKE.NAME,
    });
    expect(out.warns).toContain(
      'You may need to manually clean up resources in the FakeCloud console.',
    );
  });
});

describe('destroy -orphans with no API token', () => {
  it("names the provider and its token variable, and stops before any stack's destroy", async () => {
    holder.Provider = { ...FAKE };
    projectHolder.config = { environments: {}, projectName: 'proj' };
    await expect(destroyJs.run(['-y', '-orphans'])).rejects.toThrow(Exit);
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(out.errors).toContain(
      "No FakeCloud API token found. Set FAKECLOUD_API_TOKEN in your shell or the project's .env.local. Cannot destroy orphan stacks.",
    );
  });
});

describe('scale: the provider named in its progress and cost lines', () => {
  class FakeCloud extends HetznerProvider {
    static NAME = FAKE.NAME;
    static PRICING_URL = 'https://fakecloud.example/pricing';
  }
  const pricing = () =>
    out.notes.filter((n) => n.startsWith('Current ')).map((n) => stripVTControlCharacters(n));

  it('registering the SSH key names the provider', async () => {
    const ctx: Record<string, unknown> = {
      provider: { createSSHKey: async () => 42 },
      Provider: FakeCloud,
      sshKeyName: 'proj-prod-key',
      sshPubKey: 'ssh-ed25519 AAAA',
    };
    await (SCALE_EFFECTS.scaleRegisterSshKey as Effect)(ctx);
    expect(out.starts).toEqual(['Registering SSH key with FakeCloud...']);
    expect(ctx.sshKeyId).toBe(42);
  });

  it('compose: the cost note names the provider and its pricing page', async () => {
    const restore = seedCatalog(HetznerProvider, '2026-10-22/hetzner');
    try {
      holder.Provider = FakeCloud;
      projectHolder.config = {
        projectName: 'proj',
        environments: {
          prod: {
            status: 'deployed',
            provider: 'hetzner',
            deployMode: 'compose',
            region: 'nbg1',
            servers: [{ id: 1, ip: '203.0.113.10', serverType: 'cpx22' }],
          },
        },
      };
      vi.spyOn(FakeCloud, 'promptApiToken').mockResolvedValue('tok' as never);
      // The run stops past the note, where it reads the deploy key this test has none of.
      await scale(['prod', '-y', '-type', 'cpx32']).catch(() => {});
      expect(pricing()).toEqual(['Current FakeCloud pricing: https://fakecloud.example/pricing']);
    } finally {
      restore();
    }
  });

  it('k8s: the cost note names the provider and its pricing page', async () => {
    holder.Provider = FakeCloud;
    projectHolder.config = {
      projectName: 'proj',
      environments: {
        prod: {
          status: 'deployed',
          provider: 'hetzner',
          deployMode: 'kubernetes',
          region: 'nbg1',
          masterServerType: 'cpx22',
          dbServerType: 'cpx22',
          workerServerType: 'cpx22',
        },
      },
    };
    vi.spyOn(FakeCloud, 'promptApiToken').mockResolvedValue(null as never);
    // The run stops past the note, at the API token it is refused.
    await expect(scale(['prod', '-y', '-type', 'cpx32'])).rejects.toThrow(Exit);
    expect(pricing()).toEqual(['Current FakeCloud pricing: https://fakecloud.example/pricing']);
  });
});
