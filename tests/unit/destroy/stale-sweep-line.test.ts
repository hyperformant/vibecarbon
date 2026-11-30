/**
 * A sweep line that a stack's second `pulumi destroy` made false is
 * withdrawn, on the provider's word alone, before anything acts on the
 * ledger.
 *
 * Evidence (e2e run 46477456182, Vultr k8s final-destroy, 2026-11-30): the
 * first `pulumi destroy` of civ3 failed (a 500 detaching the db instance
 * from its VPC). The orphaned-server sweep deleted both servers, and Vultr
 * finishes an instance delete after it answers, so the backstop's VPC delete
 * seconds later was refused with HTTP 400 "The following servers are
 * attached to this VPC network". The stack's second pass then deleted the
 * VPC ("nothing it listed is left"). The LEAK line stayed: the app and
 * backups buckets were kept, the report printed `LEAK network`, and destroy
 * exited 2 over an empty account.
 *
 * The real k8s teardown effect runs here against a fake provider and a
 * scripted `pulumi destroy` (destroyK8s), then the -purge app bucket step,
 * so what is pinned is the whole path from the refused delete to the bucket
 * verdict and the exit code:
 *   - the line goes when the read after the second pass says the VPC is gone;
 *   - it stays when the VPC is still there, the read fails, or the read
 *     gives no clear answer, and the bucket is then kept;
 *   - only a stack whose destroy ran once more is read again;
 *   - every class the sweeps record for a stack (server, firewall, SSH key,
 *     reserved IP, network) is read the same way.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';
import { teardownProvider } from '../../_shared/teardown-provider.js';

vi.mock('@clack/prompts', async (orig) =>
  (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['warn', 'error', 'info', 'success', 'message', 'step'],
  }),
);

/** A server as Vultr lists it: its name is `label`, and it has no `name`. */
type Server = { id: number; label: string; labels: Record<string, string> };

const REFUSAL =
  'DELETE /vpcs/1c0c1ff5 failed: HTTP 400 {"error":"The following servers are attached to this VPC network: 149.28.41.80","status":400}';

/** What the fake provider holds and does; each test sets it. */
const cloud = {
  servers: [] as Server[],
  networks: [] as string[],
  firewalls: [] as string[],
  sshKeys: [] as string[],
  /** Reserved IP addresses on the account. */
  addresses: [] as string[],
  /** The VPC delete is refused while this holds (Vultr's detach is still running). */
  detaching: false,
  /** The firewall delete is refused while this holds. */
  firewallRefused: false,
  /** deleteSSHKeyByName throws while this holds. */
  sshKeyThrows: false,
  /** Server ids whose delete fails. */
  stuckServers: new Set<number>(),
  /** What backstopResourceListed does instead of reading the fake account. */
  read: null as null | (() => unknown),
  /** Every backstopResourceListed call. */
  reads: [] as unknown[][],
  /** Server listings since the second pass (the reads of a server line). */
  serverListings: 0,
};

function FakeProvider() {
  return teardownProvider({
    ctor: FakeProvider,
    methods: {
      listServersDetailed: async () => {
        cloud.serverListings += 1;
        return { items: [...cloud.servers], complete: true };
      },
      listVolumesDetailed: async () => ({ items: [], complete: true }),
      serverLabels: (sv: Server) => sv.labels,
      // The real accessor: the sweep must name a server through it.
      serverName: VultrProvider.prototype.serverName,
      serverRegion: () => 'ewr',
      labelValue: (_key: string, value: string) => value,
      deleteServer: async (id: number) => {
        if (cloud.stuckServers.has(id))
          throw new Error('Failed to delete server: server is locked');
        cloud.servers = cloud.servers.filter((sv) => sv.id !== id);
        // Vultr answers the delete, and the detach from the VPC trails it.
        cloud.detaching = true;
      },
      deleteFirewallByName: async (name: string) => {
        if (!cloud.firewalls.includes(name)) return { deleted: false, apiError: null };
        if (cloud.firewallRefused) {
          return { deleted: false, apiError: new Error('firewall group is in use') };
        }
        cloud.firewalls = cloud.firewalls.filter((n) => n !== name);
        return { deleted: true, apiError: null };
      },
      deleteSSHKeyByName: async (name: string) => {
        if (cloud.sshKeyThrows) throw new Error('GET /ssh-keys answered HTTP 503');
        const found = cloud.sshKeys.includes(name);
        cloud.sshKeys = cloud.sshKeys.filter((n) => n !== name);
        return found;
      },
      deleteNetworkByName: async (name: string) => {
        if (!cloud.networks.includes(name)) return { deleted: false, apiError: null };
        if (cloud.detaching) return { deleted: false, apiError: new Error(REFUSAL) };
        cloud.networks = cloud.networks.filter((n) => n !== name);
        return { deleted: true, apiError: null };
      },
      // DigitalOcean's read by droplet; this fake reads by tags instead.
      reservedIpAssignment: undefined,
      // The recorded address is this cluster's and still held by its db
      // server, which the sweep could not delete.
      reservedIpLabelMatch: async (address: string) =>
        cloud.addresses.includes(address)
          ? { found: true, matches: true, tags: [], holder: "this cluster's server proj-civ3-db" }
          : { found: false },
      deleteReservedIpsByLabels: async () => ({ deleted: [], failed: [] }),
      backstopResourceListed: async (kind: string, name: string, labels?: unknown) => {
        cloud.reads.push([kind, name, labels]);
        if (cloud.read) return cloud.read();
        const held = {
          network: cloud.networks,
          firewall: cloud.firewalls,
          'ssh-key': cloud.sshKeys,
          'reserved-ip': cloud.addresses,
        }[kind];
        if (!held) throw new Error(`no read for ${kind}`);
        return held.includes(name);
      },
    },
    serverIdsEmpty: true,
    deleteVerbs: /^(delete|remove|destroy|release)/,
    deleted: () => ({ deleted: false, apiError: null }),
  });
}
const promptObjectStorageCredentials = vi.fn(async () => ({ accessKey: 'ak', secretKey: 'sk' }));
Object.assign(FakeProvider, {
  NAME: 'Vultr',
  getPublicIP: () => '149.28.41.80',
  K8S_DESTROY_BACKSTOP: true,
  promptObjectStorageCredentials,
});

const s3 = {
  deletePrefix: vi.fn(async () => ({ objectsRemoved: 0 })),
  emptyAndDeleteBucket: vi.fn(async () => ({ deleted: true, objectsRemoved: 3, warnings: [] })),
  locateBucket: vi.fn(async (): Promise<string | null> => null),
  bucketListedIn: vi.fn(async (): Promise<string | null> => null),
  addressableRegions: vi.fn(() => ['ewr']),
  forRegion: vi.fn(() => s3),
};

// A cluster on record (a recorded reserved IP) has its PersistentVolumes
// captured first: none here, read in full.
vi.mock('../../../src/lib/csi-volumes.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  captureClusterCsiVolumes: () => ({ ok: true, volumeIds: [], regions: [], skippedDrivers: [] }),
}));

vi.mock('../../../src/lib/providers/index.js', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return { ...real, providerFor: () => FakeProvider, getObjectStorageProvider: async () => s3 };
});

type Outcome = Error | { destroyed: boolean; resourceCount?: number };
/** Each stack's `pulumi destroy` outcomes, in order: a function runs as the pass. */
let script: Record<string, Array<Outcome | (() => Outcome)>> = {};
const destroyCalls: string[] = [];
vi.mock('../../../src/lib/deploy/k8s/index.js', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    destroyK8s: async ({ environment }: { environment: string }) => {
      destroyCalls.push(environment);
      const step = script[environment]?.shift();
      if (!step) throw new Error(`destroyK8s was called once too often for ${environment}`);
      const next = typeof step === 'function' ? step() : step;
      if (next instanceof Error) throw next;
      return next;
    },
  };
});

// A stack whose state cannot be read has its record removed unread, or kept
// (settleUnreadableStacks): the store and git are out of this test.
const removeStackState = vi.fn(async (_stackEnv: string, _o: unknown) => ({ removed: true }));
vi.mock('../../../src/lib/iac/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  removeStackState: (e: string, o: unknown) => removeStackState(e, o),
}));
vi.mock('../../../src/lib/state-passphrase.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  statePassphraseProvenance: () => ({ madeHere: false, thisRun: false, head: 'no-git' }),
}));

const { createLeakLedger } = await import('../../../src/lib/destroy/leak-ledger.js');
const { StatePassphraseError } = await import('../../../src/lib/state-passphrase.js');
const { deriveEnvAppBucketName } = await import('../../../src/lib/providers/s3-base.js');
const { DESTROY_EFFECTS, entryKeptReason, recordSweepLine } = await import(
  '../../../src/destroy.js'
);

const DB_ERROR =
  'error detaching VPCs prior to deleting instance 3c26f6e3: gave up after 4 attempts, last error: "{"error":"Unable to detach private networks: Host error (1).","status":500}"';

/** destroyStack's error for the first pass of `stackEnv`: the db and all it waits on are left. */
function firstPassFailed(stackEnv: string) {
  const error = new Error(
    `pulumi destroy for stack "${stackEnv}" failed, 4 resource(s) remain in its state: ${DB_ERROR}`,
  ) as Error & { remainingResources: unknown[] };
  const r = (type: string, logicalName: string, id: string, err: string | null = null) => ({
    type,
    logicalName,
    name: null,
    id,
    error: err,
  });
  error.remainingResources = [
    r('vultr:index/instance:Instance', 'db', '3c26f6e3', DB_ERROR),
    r('vultr:index/instance:Instance', 'master', '22cbf792'),
    r('vultr:index/vpc:Vpc', 'network', '1c0c1ff5'),
    r('vultr:index/firewallGroup:FirewallGroup', 'firewall', 'fw-1'),
  ];
  return error;
}

/**
 * The second pass as it went in the run: its refresh drops what the sweeps
 * deleted, and its destroy deletes what is left of the stack.
 */
const secondPassFinishes = (stackEnv: string) => () => {
  const prefix = `proj-${stackEnv}-`;
  cloud.servers = cloud.servers.filter((sv) => !sv.label.startsWith(prefix));
  cloud.networks = cloud.networks.filter((n) => !n.startsWith(prefix));
  cloud.firewalls = cloud.firewalls.filter((n) => !n.startsWith(prefix));
  cloud.sshKeys = cloud.sshKeys.filter((n) => !n.startsWith(prefix));
  cloud.addresses = [];
  cloud.detaching = false;
  cloud.serverListings = 0;
  return { destroyed: true, resourceCount: 4 };
};

const node = (id: number, stackEnv: string, role: string): Server => ({
  id,
  label: `proj-${stackEnv}-${role}`,
  labels: { 'managed-by': 'vibecarbon', project: 'proj', environment: stackEnv, role },
});

/** A stack's resources on the account, as the first pass left them. */
function leftOf(stackEnv: string, firstId: number) {
  cloud.servers.push(node(firstId, stackEnv, 'master'), node(firstId + 1, stackEnv, 'db'));
  cloud.networks.push(`proj-${stackEnv}-network`);
}

const spinner = { start: () => {}, stop: () => {}, message: () => {} };
const APP_BUCKET = deriveEnvAppBucketName({ projectName: 'proj', bucketSalt: 'cf806d' }, 'civ3');

function makeCtx(tier: 'k8s' | 'k8s-ha' = 'k8s', envExtra: Record<string, unknown> = {}) {
  const stackEnvs = tier === 'k8s-ha' ? ['civ3-primary', 'civ3-standby'] : ['civ3'];
  const envConfig = {
    provider: 'vultr',
    tier,
    servers: [],
    region: 'ewr',
    s3: { bucket: APP_BUCKET, region: 'ewr' },
    ...envExtra,
  };
  const stops: string[] = [];
  const recording = { ...spinner, stop: (m?: string) => stops.push(m ?? '') };
  return {
    plan: {
      tier,
      stackEnvs,
      hasPulumiStack: true,
      clusterNames: stackEnvs.map((e) => `proj-${e}`),
      ownedIps: [],
    },
    envConfig,
    projectConfig: {
      projectName: 'proj',
      bucketSalt: 'cf806d',
      environments: { civ3: envConfig },
    },
    environment: 'civ3',
    args: { purgeBackups: true },
    providerToken: 'tok',
    results: {
      leaks: createLeakLedger(),
      servers: [] as string[],
      firewalls: [] as string[],
      sshKeys: [] as string[],
      dns: [] as string[],
      healthChecks: [] as string[],
      volumes: [] as string[],
      loadBalancers: [] as string[],
      unreleasedReservedIps: [] as string[],
      pulumiDestroyFailed: false,
    },
    spinner: recording,
    tracker: { spinner: () => recording },
    cwd: '/tmp/vibecarbon-stale-sweep-line-nowhere',
    stops,
  };
}
type Ctx = ReturnType<typeof makeCtx>;

type Effect = (c: unknown, a: unknown) => Promise<void>;
const effects = DESTROY_EFFECTS as Record<string, Effect>;
/** The k8s teardown, then the -purge app bucket step: its first reader of the ledger. */
async function destroy(ctx: Ctx) {
  await effects.destroyK8sInfra(ctx, {});
  await effects.deleteAppBucket(ctx, {});
}
const lines = (ctx: Ctx) =>
  ctx.results.leaks.entries.map(
    (e: { severity: string; resourceClass: string; resource: string }) =>
      `${e.severity} ${e.resourceClass} ${e.resource}`,
  );
const bucketKept = (ctx: Ctx) => ctx.stops.some((m) => m.startsWith('S3 bucket kept'));

let printed: string[];
beforeEach(() => {
  cloud.servers = [];
  cloud.networks = [];
  cloud.firewalls = [];
  cloud.sshKeys = [];
  cloud.addresses = [];
  cloud.detaching = false;
  cloud.firewallRefused = false;
  cloud.sshKeyThrows = false;
  cloud.stuckServers = new Set();
  cloud.read = null;
  cloud.reads = [];
  cloud.serverListings = 0;
  script = {};
  destroyCalls.length = 0;
  removeStackState.mockClear();
  s3.emptyAndDeleteBucket.mockClear();
  printed = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    printed.push(args.map(String).join(' '));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('run 46477456182: the backstop refused the VPC, and the second pass deleted it', () => {
  it('the read after the second pass finds no VPC: no line, the bucket is deleted, exit 0', async () => {
    leftOf('civ3', 1);
    script = { civ3: [firstPassFailed('civ3'), secondPassFinishes('civ3')] };
    const ctx = makeCtx();
    await destroy(ctx);

    // The sequence as it ran: the sweep deleted both servers, the VPC
    // delete was refused, and the stack's destroy ran once more.
    expect(cloud.servers).toEqual([]);
    expect(ctx.stops).toContain(`VPC backstop failed: ${REFUSAL}`);
    expect(destroyCalls).toEqual(['civ3', 'civ3']);
    // The VPC was read by the backstop's own identity, after the second pass.
    expect(cloud.reads).toEqual([
      ['network', 'proj-civ3-network', { project: 'proj', environment: 'civ3' }],
    ]);
    expect(printed.join('\n')).toContain(
      "network proj-civ3-network is gone now (Vultr no longer has it), so it's off the leak report",
    );
    expect(lines(ctx)).toEqual([]);
    expect(entryKeptReason(ctx.results, ctx.envConfig)).toBeNull();
    expect(s3.emptyAndDeleteBucket).toHaveBeenCalledExactlyOnceWith(APP_BUCKET);
    expect(bucketKept(ctx)).toBe(false);
    expect(ctx.results.leaks.exitCode()).toBe(0);
  });

  it('the orphaned servers are named by their label, not "undefined"', async () => {
    leftOf('civ3', 1);
    script = { civ3: [firstPassFailed('civ3'), secondPassFinishes('civ3')] };
    const ctx = makeCtx();
    await destroy(ctx);

    expect(ctx.results.servers).toEqual(['proj-civ3-master', 'proj-civ3-db']);
    expect(ctx.stops).toContain('Deleted proj-civ3-master');
    expect(ctx.stops.join('\n')).not.toContain('undefined');
  });
});

describe('the line stays unless the provider proves the VPC gone', () => {
  const refusedThenSecondPass = (after: () => void) => {
    leftOf('civ3', 1);
    script = {
      civ3: [
        firstPassFailed('civ3'),
        () => {
          after();
          return { destroyed: true, resourceCount: 4 };
        },
      ],
    };
  };
  const leakStays = (ctx: Ctx) => {
    expect(lines(ctx)).toEqual(['leak network proj-civ3-network']);
    expect(entryKeptReason(ctx.results, ctx.envConfig)?.because).toContain(
      'the leak report lists what a re-run can still find and remove (network)',
    );
    expect(s3.emptyAndDeleteBucket).not.toHaveBeenCalled();
    expect(bucketKept(ctx)).toBe(true);
    expect(ctx.results.leaks.exitCode()).toBe(2);
  };

  it('the VPC is still there after the second pass: the leak stays, and the bucket is kept', async () => {
    // The second pass finished its stack, and the VPC is still listed.
    refusedThenSecondPass(() => {
      cloud.servers = [];
    });
    const ctx = makeCtx();
    await destroy(ctx);

    expect(cloud.reads).toHaveLength(1);
    expect(printed.join('\n')).toContain(
      'network proj-civ3-network is still on Vultr, so it stays on the leak report',
    );
    leakStays(ctx);
  });

  it('the read fails: the line stays', async () => {
    refusedThenSecondPass(() => {
      cloud.networks = [];
    });
    cloud.read = () => {
      throw new Error('the VPC listing could not be read whole (HTTP 503)');
    };
    const ctx = makeCtx();
    await destroy(ctx);

    expect(printed.join('\n')).toContain(
      "couldn't check network proj-civ3-network again (the VPC listing could not be read whole (HTTP 503)), so it stays on the leak report",
    );
    leakStays(ctx);
  });

  it.each([
    ['undefined', undefined],
    ['a string', 'gone'],
    ['null', null],
  ])('the read answers %s, not a boolean: the line stays', async (_, answer) => {
    refusedThenSecondPass(() => {
      cloud.networks = [];
    });
    cloud.read = () => answer;
    const ctx = makeCtx();
    await destroy(ctx);

    leakStays(ctx);
  });

  it('the first pass finished the stack: no second pass, so the line is never read again', async () => {
    leftOf('civ3', 1);
    // Pulumi reported success, yet the sweeps found the stack's servers and
    // the VPC; nothing after the backstop removes anything of it.
    script = { civ3: [{ destroyed: true, resourceCount: 7 }] };
    const ctx = makeCtx();
    await destroy(ctx);

    expect(destroyCalls).toEqual(['civ3']);
    expect(cloud.reads).toEqual([]);
    expect(lines(ctx)).toEqual(['leak network proj-civ3-network']);
    expect(ctx.results.leaks.exitCode()).toBe(2);
  });

  it('the second pass fails too, after deleting the VPC: the read still takes the backstop line back', async () => {
    leftOf('civ3', 1);
    const stillFailing = firstPassFailed('civ3');
    stillFailing.remainingResources = stillFailing.remainingResources.slice(0, 1);
    script = {
      civ3: [
        firstPassFailed('civ3'),
        () => {
          cloud.networks = [];
          return stillFailing;
        },
      ],
    };
    const ctx = makeCtx();
    await destroy(ctx);

    // Pulumi's own line for what it still lists stays, and keeps the entry.
    expect(lines(ctx)).toEqual(['unverified Instance db (id 3c26f6e3)']);
    expect(ctx.results.pulumiDestroyFailed).toBe(true);
    expect(ctx.results.leaks.exitCode()).toBe(2);
  });
});

describe('every class the sweeps record for a stack is read the same way', () => {
  it('server, firewall, SSH key, reserved IP and network all fail, the second pass removes them, and every line goes', async () => {
    leftOf('civ3', 1);
    cloud.firewalls = ['proj-civ3-firewall'];
    cloud.sshKeys = ['proj-civ3-ewr-key'];
    cloud.addresses = ['203.0.113.7'];
    cloud.firewallRefused = true;
    cloud.sshKeyThrows = true;
    cloud.stuckServers = new Set([2]);
    script = { civ3: [firstPassFailed('civ3'), secondPassFinishes('civ3')] };
    const ctx = makeCtx('k8s', { floatingIp: '203.0.113.7' });

    await effects.destroyK8sInfra(ctx, {});
    // Before the second pass each class recorded its line; after it, none is left.
    expect(cloud.reads.map(([kind]) => kind).sort()).toEqual([
      'firewall',
      'network',
      'reserved-ip',
      'ssh-key',
    ]);
    // The server line is read through one server listing read whole.
    expect(cloud.serverListings).toBe(1);
    expect(printed.filter((l) => l.includes('is gone now'))).toHaveLength(5);
    expect(lines(ctx)).toEqual([]);
    expect(ctx.results.unreleasedReservedIps).toEqual([]);
    expect(entryKeptReason(ctx.results, ctx.envConfig)).toBeNull();
    expect(ctx.results.leaks.exitCode()).toBe(0);
  });

  it('the same failures with a second pass that removes nothing: every line stays', async () => {
    leftOf('civ3', 1);
    cloud.firewalls = ['proj-civ3-firewall'];
    cloud.sshKeys = ['proj-civ3-ewr-key'];
    cloud.addresses = ['203.0.113.7'];
    cloud.firewallRefused = true;
    cloud.sshKeyThrows = true;
    cloud.stuckServers = new Set([2]);
    script = { civ3: [firstPassFailed('civ3'), { destroyed: true, resourceCount: 4 }] };
    const ctx = makeCtx('k8s', { floatingIp: '203.0.113.7' });

    await effects.destroyK8sInfra(ctx, {});
    expect(lines(ctx).sort()).toEqual([
      'leak firewall proj-civ3-firewall',
      'leak network proj-civ3-network',
      'leak reserved-ip 203.0.113.7',
      'leak server proj-civ3-db (id 2, ewr)',
      'unverified ssh-key proj-civ3-ewr-key',
    ]);
    expect(ctx.results.unreleasedReservedIps).toEqual(['203.0.113.7']);
    expect(ctx.results.leaks.exitCode()).toBe(2);
  });
});

describe('k8s-ha: only a stack whose destroy ran once more is read again', () => {
  it("the standby's VPC line goes after its second pass; the primary's, with no second pass, stays", async () => {
    leftOf('civ3-primary', 1);
    leftOf('civ3-standby', 11);
    script = {
      // The primary's destroy reported success; its VPC refusal has no later step.
      'civ3-primary': [{ destroyed: true, resourceCount: 7 }],
      'civ3-standby': [firstPassFailed('civ3-standby'), secondPassFinishes('civ3-standby')],
    };
    const ctx = makeCtx('k8s-ha');
    await effects.destroyK8sInfra(ctx, {});

    expect(cloud.reads).toEqual([
      ['network', 'proj-civ3-standby-network', { project: 'proj', environment: 'civ3-standby' }],
    ]);
    expect(lines(ctx)).toEqual(['leak network proj-civ3-primary-network']);
    expect(ctx.results.leaks.exitCode()).toBe(2);
  });

  // settleUnreadableStacks removes a stack record it cannot read only when
  // the backstop ran and the ledger is clean, judged after the withdrawal:
  // a line the second pass proved false no longer keeps the other stack's
  // record, and one it did not still does.
  describe("with the primary's state unreadable and the standby run again", () => {
    const unreadablePrimary = (secondPass: Outcome | (() => Outcome)) => {
      // Only the standby has anything left on the account.
      leftOf('civ3-standby', 11);
      script = {
        'civ3-primary': [new StatePassphraseError('missing', 'unset')],
        'civ3-standby': [firstPassFailed('civ3-standby'), secondPass],
      };
    };
    const recordLines = (ctx: Ctx) =>
      ctx.results.leaks.entries
        .filter((e: { resourceClass: string }) => e.resourceClass === 'pulumi-stack')
        .map((e: { resource: string }) => e.resource);

    it("the standby's VPC is proven gone: the ledger is clean, so the primary's record is removed unread", async () => {
      unreadablePrimary(secondPassFinishes('civ3-standby'));
      const ctx = makeCtx('k8s-ha');
      await effects.destroyK8sInfra(ctx, {});

      expect(destroyCalls).toEqual(['civ3-primary', 'civ3-standby', 'civ3-standby']);
      expect(removeStackState.mock.calls.map(([stackEnv]) => stackEnv)).toEqual(['civ3-primary']);
      expect(lines(ctx)).toEqual([]);
      expect(ctx.results.pulumiDestroyFailed).toBe(false);
      expect(entryKeptReason(ctx.results, ctx.envConfig)).toBeNull();
      expect(ctx.results.leaks.exitCode()).toBe(0);
    });

    it("the standby's VPC is still there: its leak stays, and the primary's record is kept", async () => {
      unreadablePrimary(() => {
        cloud.servers = [];
        return { destroyed: true, resourceCount: 4 };
      });
      const ctx = makeCtx('k8s-ha');
      await effects.destroyK8sInfra(ctx, {});

      expect(removeStackState).not.toHaveBeenCalled();
      expect(recordLines(ctx)).toEqual(['civ3-primary (civ3-primary)']);
      expect(lines(ctx)).toContain('leak network proj-civ3-standby-network');
      expect(ctx.results.pulumiDestroyFailed).toBe(true);
      expect(entryKeptReason(ctx.results, ctx.envConfig)).not.toBeNull();
      expect(ctx.results.leaks.exitCode()).toBe(2);
    });
  });
});

describe('recordSweepLine', () => {
  const entry = { resourceClass: 'network', resource: 'proj-civ3-network', reason: 'refused' };
  const results = () =>
    ({ leaks: createLeakLedger() }) as Record<string, unknown> & {
      leaks: ReturnType<typeof createLeakLedger>;
      sweepRechecks?: unknown[];
    };

  it.each([
    ['no recheck', undefined],
    ['a read without its stacks', { gone: async () => true }],
    ['no read and no reason', { gone: null }],
    ['no read and a blank reason', { gone: null, why: '  ' }],
  ])('refuses a line with %s, recording nothing', (_, recheck) => {
    const r = results();
    expect(() => recordSweepLine(r, 'leak', entry, recheck)).toThrow(
      'names neither the read that can prove it gone nor why none can',
    );
    expect(r.leaks.entries).toEqual([]);
  });

  it('records only leak and unverified lines', () => {
    const r = results();
    expect(() => recordSweepLine(r, 'foreign', entry, { gone: null, why: 'x' })).toThrow(
      'not foreign',
    );
  });

  it('keeps a read with the line, and none for a line no later step can change', () => {
    const r = results();
    const gone = async () => true;
    const line = recordSweepLine(r, 'leak', entry, { stacks: ['civ3'], gone });
    recordSweepLine(r, 'unverified', { ...entry, reason: 'scan' }, { gone: null, why: 'why' });
    expect(r.leaks.entries).toHaveLength(2);
    expect(r.sweepRechecks).toEqual([{ line, stacks: ['civ3'], gone }]);
  });
});
