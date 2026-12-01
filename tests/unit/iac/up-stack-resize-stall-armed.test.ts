/**
 * Every up is watched for a resize the provider stalls (lib/iac/index.js
 * runUp, lib/iac/resize-stall.js), whatever command runs it and whether or
 * not it names itself: the watch arms on the provider alone. Before
 * 2026-11-30 only an up whose caller passed a rerun command (a scale) was
 * watched, and a deploy or failover that resized a server waited out the
 * provider's hour. Driven on a fake stack whose up emits the engine's events
 * and ends when its signal aborts, as the real one does on a SIGINT.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const selectStack = vi.fn();
vi.mock('../../../src/lib/state-passphrase.js', async (orig) =>
  (await import('../../_shared/state-passphrase-stub.js')).fixedStatePassphrase(await orig()),
);
vi.mock('@pulumi/pulumi/automation/index.js', () => ({
  LocalWorkspace: {
    selectStack: (...a: unknown[]) => selectStack(...a),
    createStack: () => {
      throw new Error('no create');
    },
    create: async () => ({ listStacks: async () => [] }),
  },
}));
vi.mock('../../../src/lib/cli/progress.js', () => ({ progressLog: vi.fn() }));

// The provider instance the watch reads through: a Vultr instance powered
// off on its old plan, every read.
const providers = vi.hoisted(() => ({
  made: [] as string[],
  refuse: false,
  readResizeState: async () => ({
    poweredOn: false,
    plan: 'vc2-1c-2gb',
    detail: 'power_status stopped, status active, server_status ok',
  }),
}));
vi.mock('../../../src/lib/providers/index.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/lib/providers/index.js')>();
  return {
    ...actual,
    getProvider: (name: string) => {
      providers.made.push(name);
      if (providers.refuse) throw new Error('Vultr API token refused');
      return { readResizeState: providers.readResizeState };
    },
  };
});

const { upStack } = await import('../../../src/lib/iac/index.js');
const { ResizeStallError } = await import('../../../src/lib/iac/resize-stall.js');

const TYPE = 'vultr:index/instance:Instance';
const DB_ID = 'bea05fc1-e5e1-4df9-ac87-1bfe8ea886c3';

/** The engine's resourcePreEvent of the db's resize (or another op). */
function dbEvent(op = 'update') {
  const inputs = {
    label: 'myapp-prod-db',
    region: 'ewr',
    plan: 'vc2-1c-2gb',
    tags: ['project:myapp', 'environment:prod', 'role:db'],
  };
  return {
    resourcePreEvent: {
      metadata: {
        op,
        urn: `urn:pulumi:prod::myapp::${TYPE}::db`,
        type: TYPE,
        old: { id: DB_ID, inputs, outputs: { ...inputs, mainIp: '144.202.9.194' } },
        new: { inputs: { ...inputs, plan: 'vc2-4c-8gb' } },
        diffs: ['plan'],
      },
    },
  };
}

type UpOpts = { onEvent?: (e: unknown) => void; signal?: EventTarget };

/**
 * A stack whose up emits `events`, then ends: at once, after `forMs`, or
 * (`hang`) only when its signal aborts. A wait cut short by the signal ends
 * the up as the engine's cancel does.
 */
function fakeStack(events: unknown[], { hang = false, forMs = 0 } = {}) {
  const seen: UpOpts[] = [];
  const stack = {
    cancel: vi.fn().mockResolvedValue(undefined),
    exportStack: vi
      .fn()
      .mockResolvedValue({ deployment: { resources: [{ type: 'pulumi:pulumi:Stack' }] } }),
    refresh: vi.fn().mockResolvedValue(undefined),
    up: vi.fn(async (opts: UpOpts) => {
      seen.push(opts);
      for (const e of events) opts.onEvent?.(e);
      if (hang || forMs > 0) {
        await new Promise<void>((resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('update canceled')));
          if (!hang) setTimeout(resolve, forMs);
        });
      }
      return { outputs: {}, summary: { result: 'succeeded' } };
    }),
    outputs: vi.fn().mockResolvedValue({}),
  };
  selectStack.mockResolvedValue(stack);
  return { stack, seen };
}

// The watch's minutes as milliseconds (a test seam; production passes none).
const FAST = { thresholdMs: 100, pollMs: 20, terminateAfterMs: 50 };

afterEach(() => {
  providers.made.length = 0;
  selectStack.mockReset();
});

describe('runUp arms the stall watch on the provider alone', () => {
  it('a Vultr up that names no command is watched, and a stall stops it in words that fit any command', async () => {
    const { seen } = fakeStack([dbEvent()], { hang: true });
    const err = await upStack('prod', () => ({}), {
      projectName: 'p',
      provider: 'vultr',
      resizeStall: FAST,
    }).catch((e: unknown) => e);

    expect(seen[0].signal).toBeDefined();
    expect(err).toBeInstanceOf(ResizeStallError);
    const stall = err as InstanceType<typeof ResizeStallError>;
    expect(stall.message).toContain('powered off and still on vc2-1c-2gb');
    expect(stall.message).toContain(
      'so the run stopped here rather than wait up to an hour on it.',
    );
    // No command line to end on: the hint ends on its prose.
    expect(stall.hint).toMatch(
      /run the same run again: it resizes whatever is still on the old plan\.$/,
    );
    expect(providers.made).toEqual(['vultr']);
  });

  it('a deploy that names itself stops in its own words, ending on its rerun line', async () => {
    fakeStack([dbEvent()], { hang: true });
    const err = await upStack('prod', () => ({}), {
      projectName: 'p',
      provider: 'vultr',
      resizeStall: {
        ...FAST,
        command: 'restore',
        rerunCommand: 'vibecarbon deploy prod -mode k8s -restore latest -y',
      },
    }).catch((e: unknown) => e);
    const stall = err as InstanceType<typeof ResizeStallError>;
    expect(stall.message).toContain('so the deploy stopped here');
    expect(stall.hint).toContain('goes on with the restore.');
    expect(stall.hint.endsWith('\n  vibecarbon deploy prod -mode k8s -restore latest -y')).toBe(
      true,
    );
  });

  it('an up with no resize never builds the provider: its token is never touched', async () => {
    const { seen } = fakeStack([dbEvent('create'), dbEvent('same')]);
    await upStack('prod', () => ({}), { projectName: 'p', provider: 'vultr' });
    expect(seen[0].signal).toBeDefined();
    expect(providers.made).toEqual([]);
  });

  it('a provider whose resizes need no watch passes no signal', async () => {
    for (const provider of ['hetzner', 'digitalocean', 'linode', 'scaleway']) {
      const { seen } = fakeStack([dbEvent()]);
      await upStack('prod', () => ({}), { projectName: 'p', provider });
      expect(seen[0].signal, provider).toBeUndefined();
    }
    expect(providers.made).toEqual([]);
  });

  it('an up that names no provider passes no signal', async () => {
    const { seen } = fakeStack([dbEvent()]);
    await upStack('prod', () => ({}), { projectName: 'p' });
    expect(seen[0].signal).toBeUndefined();
  });

  it('a provider that refuses to be built is a failed read: no news, never a stop', async () => {
    providers.refuse = true;
    try {
      // The resize runs four thresholds long, every read failing: the up
      // ends on its own, never interrupted.
      const { seen } = fakeStack([dbEvent()], { forMs: 400 });
      await expect(
        upStack('prod', () => ({}), { projectName: 'p', provider: 'vultr', resizeStall: FAST }),
      ).resolves.toBeDefined();
      expect(seen[0].signal).toBeDefined();
      expect(providers.made.length).toBeGreaterThan(1);
    } finally {
      providers.refuse = false;
    }
  });
});
