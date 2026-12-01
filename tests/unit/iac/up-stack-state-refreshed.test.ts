/**
 * `stateRefreshed` (lib/iac/index.js prepareStackForUp): an up whose caller
 * refreshed the stack's state a moment ago plans from that state instead of
 * refreshing again. Failover is the one caller: its size read is that
 * refresh (readStackServerSizes), and a second one would cost 10 to 37 s and
 * let a resize the provider finishes in between into the up's plan unseen by
 * the preview that ran on the read. Every other up refreshes as before.
 *
 * Driven on a fake stack: what matters is whether the up refreshed, and
 * whether the read says its refresh finished.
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
const progressLog = vi.hoisted(() => vi.fn());
vi.mock('../../../src/lib/cli/progress.js', () => ({ progressLog }));

const { readStackServerSizes, upStack } = await import('../../../src/lib/iac/index.js');

const SERVER = 'hcloud:index/server:Server';
const db = {
  type: SERVER,
  urn: `urn:pulumi:e4-standby::proj::${SERVER}::db`,
  inputs: { name: 'proj-e4-standby-db', serverType: 'cx23', labels: { role: 'db' } },
  outputs: { name: 'proj-e4-standby-db', serverType: 'cx23', labels: { role: 'db' } },
};

/** A stack that holds a server, so an up that may refresh does. */
function fakeStack({ refreshFails = false } = {}) {
  const calls: string[] = [];
  const stack = {
    exportStack: vi.fn(async () => ({
      deployment: { resources: [{ type: 'pulumi:pulumi:Stack' }, db] },
    })),
    refresh: vi.fn(async () => {
      calls.push('refresh');
      if (refreshFails) throw new Error('error: hcloud: server 42 read failed');
    }),
    up: vi.fn(async () => {
      calls.push('up');
      return { outputs: {}, summary: { result: 'succeeded' } };
    }),
    outputs: vi.fn().mockResolvedValue({}),
    cancel: vi.fn(),
  };
  selectStack.mockResolvedValue(stack);
  return { stack, calls };
}

const OPTS = { projectName: 'proj', provider: 'hetzner' };

afterEach(() => {
  selectStack.mockReset();
  progressLog.mockReset();
});

describe('an up refreshes first, unless its caller just did', () => {
  it('without the flag (scale, deploy, every other up): it refreshes, then ups', async () => {
    const { calls } = fakeStack();
    await upStack('e4-standby', () => ({}), OPTS);
    expect(calls).toEqual(['refresh', 'up']);
  });

  it('with stateRefreshed: no refresh, straight to the up', async () => {
    const { calls } = fakeStack();
    await upStack('e4-standby', () => ({}), { ...OPTS, stateRefreshed: true });
    expect(calls).toEqual(['up']);
  });
});

describe('readStackServerSizes says whether its refresh finished', () => {
  it('a refresh that finished: the sizes, and refreshed', async () => {
    const { calls } = fakeStack();
    expect(await readStackServerSizes('e4-standby', OPTS)).toEqual({
      servers: [{ urn: db.urn, name: 'proj-e4-standby-db', role: 'db', type: 'cx23' }],
      refreshed: true,
    });
    expect(calls).toEqual(['refresh']);
  });

  it('a refresh that failed: the sizes as the state stood, not refreshed, and a warning named for the read', async () => {
    fakeStack({ refreshFails: true });
    const read = await readStackServerSizes('e4-standby', OPTS);
    expect(read.refreshed).toBe(false);
    expect(read.servers).toHaveLength(1);
    expect(progressLog).toHaveBeenCalledWith(
      expect.stringMatching(/^\[pulumi\] pre-read refresh warning: /),
    );
  });

  it('always refreshes, whatever options it is handed', async () => {
    const { calls } = fakeStack();
    await readStackServerSizes('e4-standby', { ...OPTS, stateRefreshed: true } as never);
    expect(calls).toEqual(['refresh']);
  });
});
