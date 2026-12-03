/**
 * The compose effects run on every server of a deploy (effects/compose-nodes.js):
 * compose's one (ctx.serverIp) and compose-ha's pair (ctx.primary,
 * ctx.standby). Each helper is proven here for both callers.
 *
 * What compose-ha gained by running compose's effects, each a difference the
 * old copies had and the safer side kept:
 *   - the ledger gates (setup, logins, bundle) per server, keyed by its stack,
 *     and a pair server's type, so a resized (rebooted) server is set up again;
 *   - a new server's stale pin and ledger steps forgotten before its first ssh,
 *     and its key pinned after it, never a recorded server's on a warm deploy;
 *   - an SSH wait that fails at its deadline, naming the server (compose used
 *     to carry on into setup-server).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempDir } from '../../_shared/temp-dir.js';

const h = vi.hoisted(() => ({
  events: [] as string[],
  sshUp: true,
  seeded: [] as string[],
}));

vi.mock('@clack/prompts', async (orig) =>
  (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['info', 'warn', 'success', 'message', 'error', 'step'],
  }),
);

vi.mock('../../../src/lib/deploy/compose/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  waitForSSH: vi.fn(async (ip: string) => {
    h.events.push(`ssh:${ip}`);
    return h.sshUp;
  }),
  setupServer: vi.fn(async (ip: string, _key: string, timeoutMs: number) => {
    h.events.push(`cloudInit:${ip}:${timeoutMs}`);
  }),
  waitForDockerReady: vi.fn(async (ip: string) => {
    h.events.push(`dockerd:${ip}`);
    return true;
  }),
  startComposeStack: vi.fn(async (ip: string, _k: string, _p: string, opts: object) => {
    h.events.push(`start:${ip}:${JSON.stringify(opts)}`);
  }),
}));

vi.mock('../../../src/lib/host-keys.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  seedKnownHosts: vi.fn(async (_kh: string, ip: string) => {
    h.seeded.push(ip);
    return true;
  }),
}));

const nodes = await import('../../../src/lib/deploy/effects/compose-nodes.js');
const { EFFECTS } = await import('../../../src/lib/deploy/effects/index.js');
const { StateTracker } = await import('../../../src/lib/deploy/state.js');

const SINGLE = { serverIp: '192.0.2.1' };
const PAIR = {
  primary: { ip: '192.0.2.1', stack: 'primary', serverType: 'cpx22' },
  standby: { ip: '192.0.2.2', stack: 'standby', serverType: 'cpx22' },
};

let dir: string;
beforeEach(() => {
  h.events.length = 0;
  h.seeded.length = 0;
  h.sshUp = true;
  dir = createTempDir('vc-compose-nodes-');
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
});

describe('composeNodes', () => {
  it("compose: the one server, role primary, compose's perf prefix and no label", () => {
    expect(nodes.composeNodes(SINGLE)).toEqual([
      { ip: '192.0.2.1', role: 'primary', perf: 'deploy.compose' },
    ]);
  });

  it('compose-ha: primary then standby, each keeping its own fields, labelled by role', () => {
    // After a failover the role primary is the standby stack's server.
    const swapped = {
      primary: { ...PAIR.standby, fresh: true },
      standby: { ...PAIR.primary, fresh: false },
    };
    expect(nodes.composeNodes(swapped)).toEqual([
      {
        ...PAIR.standby,
        fresh: true,
        role: 'primary',
        perf: 'deploy.ha.compose.primary',
        label: 'primary 192.0.2.2',
      },
      {
        ...PAIR.primary,
        fresh: false,
        role: 'standby',
        perf: 'deploy.ha.compose.standby',
        label: 'standby 192.0.2.1',
      },
    ]);
  });

  it('ledgerStep: compose keeps the bare id; a pair server is keyed by its stack', () => {
    const [one] = nodes.composeNodes(SINGLE);
    const [primary, standby] = nodes.composeNodes(PAIR);
    expect(nodes.ledgerStep('compose-setup-files', one)).toBe('compose-setup-files');
    expect(nodes.ledgerStep('compose-setup-files', primary)).toBe('compose-setup-files:primary');
    expect(nodes.ledgerStep('compose-setup-files', standby)).toBe('compose-setup-files:standby');
  });
});

describe('forgetEarlierServer', () => {
  const STALE = '192.0.2.2 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOLDKEY4242';
  const OTHER = '192.0.2.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTHERHOST';

  it.each([
    ['compose', { serverIp: '192.0.2.2' }, ''],
    ['compose-ha', PAIR, ':standby'],
  ] as const)('%s: drops the setup steps and the pin for that server only', (_t, ctx, suffix) => {
    const sshKeyPath = join(dir, 'deploy_key_prod');
    writeFileSync(join(dir, 'known_hosts_prod'), `${OTHER}\n${STALE}\n`);
    const state = new StateTracker('shop', 'prod');
    const steps = ['compose-setup-server', 'compose-dockerhub-login', 'compose-ghcr-login'];
    for (const step of [...steps, 'compose-setup-files']) {
      for (const key of [`${step}${suffix}`, `${step}:other`]) {
        state.startStep(key, {});
        state.completeStep(key, {});
      }
    }
    const node = nodes.composeNodes(ctx).find((n) => n.ip === '192.0.2.2');
    nodes.forgetEarlierServer({ state, sshKeyPath }, node as never);
    expect(readFileSync(join(dir, 'known_hosts_prod'), 'utf8')).toBe(`${OTHER}\n`);
    for (const step of [...steps, 'compose-setup-files']) {
      expect(state.getStepResult(`${step}${suffix}`), step).toBeNull();
      expect(state.getStepResult(`${step}:other`), step).toEqual({});
    }
  });
});

describe('reachServer', () => {
  const ctx = { sshKeyPath: '/k/deploy_key_prod', environment: 'prod' };

  it('a new server: waits for SSH, then pins its key', async () => {
    await nodes.reachServer(ctx, { ip: '192.0.2.1', fresh: true });
    expect(h.events).toEqual(['ssh:192.0.2.1']);
    expect(h.seeded).toEqual(['192.0.2.1']);
  });

  it('a recorded server (a warm deploy): waits for SSH and keeps the key it was pinned to', async () => {
    await nodes.reachServer(ctx, { ip: '192.0.2.1', fresh: false });
    expect(h.events).toEqual(['ssh:192.0.2.1']);
    expect(h.seeded).toEqual([]);
  });

  it('fails at the deadline, naming the server and the rerun, and pins nothing', async () => {
    h.sshUp = false;
    await expect(nodes.reachServer(ctx, { ip: '192.0.2.9', fresh: true })).rejects.toThrow(
      /^Timed out waiting for SSH on 192\.0\.2\.9: .*vibecarbon deploy prod$/,
    );
    expect(h.seeded).toEqual([]);
  });

  it('compose-ha wait-for-ssh: both servers every deploy, pinning only a new one', async () => {
    await EFFECTS.haWaitForSsh({
      ...ctx,
      primary: { ip: '192.0.2.1', fresh: false },
      standby: { ip: '192.0.2.2', fresh: true },
      onProgress: () => {},
    });
    expect(h.events.sort()).toEqual(['ssh:192.0.2.1', 'ssh:192.0.2.2']);
    expect(h.seeded).toEqual(['192.0.2.2']);
  });

  it('compose-ha wait-for-ssh: a server SSH never reaches fails the step', async () => {
    h.sshUp = false;
    await expect(EFFECTS.haWaitForSsh({ ...ctx, ...PAIR, onProgress: () => {} })).rejects.toThrow(
      /Timed out waiting for SSH on 192\.0\.2\.1/,
    );
  });
});

describe('onEveryNode', () => {
  it('compose: runs the one server and returns its value', async () => {
    expect(await nodes.onEveryNode(SINGLE, async (n) => n.ip)).toEqual(['192.0.2.1']);
  });

  it('compose-ha: both run at once; a failure waits for the other to settle, then is thrown', async () => {
    let release!: () => void;
    const order: string[] = [];
    const run = nodes.onEveryNode(PAIR, async (n) => {
      if (n.role === 'primary') {
        order.push('primary:failed');
        throw new Error('primary failed');
      }
      await new Promise<void>((r) => {
        release = r;
      });
      order.push('standby:done');
    });
    const settled = run.then(
      () => order.push('resolved'),
      (e: Error) => order.push(`rejected ${e.message}`),
    );
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(['primary:failed']);
    release();
    await settled;
    expect(order).toEqual(['primary:failed', 'standby:done', 'rejected primary failed']);
  });
});

describe('awaitServerImages and startNodeStack', () => {
  it('waits for the transfer and the stack pulls, and a failed pull is thrown there', async () => {
    let pulled!: (v?: unknown) => void;
    const ctx: Record<string, unknown> = {
      ...PAIR,
      transferImagePromise: Promise.resolve(),
      stackPullPromise: new Promise((r) => {
        pulled = r;
      }),
    };
    let done = false;
    const barrier = nodes.awaitServerImages(ctx).then(() => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    pulled();
    await barrier;
    await expect(
      nodes.awaitServerImages({ ...PAIR, stackPullPromise: Promise.reject(new Error('429')) }),
    ).rejects.toThrow('429');
  });

  it("starts a server's stack with the deploy's attempt id", async () => {
    await nodes.startNodeStack(
      { sshKeyPath: '/k', projectConfig: { projectName: 'shop' }, attemptId: 'a1b2c3d4e5f6' },
      { ip: '192.0.2.2' },
    );
    expect(h.events).toEqual(['start:192.0.2.2:{"attemptId":"a1b2c3d4e5f6"}']);
  });
});

describe('setup-server on every server', () => {
  const base = (over: Record<string, unknown>) => ({
    sshKeyPath: '/k',
    envConfig: { provider: 'hetzner' },
    state: new StateTracker('shop', 'prod'),
    ...over,
  });

  it('compose: cloud-init, then dockerd, in every mode, once per server address', async () => {
    const ctx = base(SINGLE);
    await EFFECTS.setupServer(ctx);
    await EFFECTS.setupServer(ctx);
    expect(h.events).toEqual([
      expect.stringMatching(/^cloudInit:192\.0\.2\.1:\d+$/),
      'dockerd:192.0.2.1',
    ]);
    expect(ctx.state.getStepResult('compose-setup-server')).toEqual({ serverIp: '192.0.2.1' });
  });

  it('compose-ha: both servers, each with its own ledger step, skipped on a warm deploy', async () => {
    const ctx = base(PAIR);
    await EFFECTS.setupServer(ctx);
    expect(h.events.filter((e) => e.startsWith('dockerd:')).sort()).toEqual([
      'dockerd:192.0.2.1',
      'dockerd:192.0.2.2',
    ]);
    h.events.length = 0;
    await EFFECTS.setupServer(ctx);
    expect(h.events).toEqual([]);
  });

  it('compose-ha: a server an up resized (rebooted) is set up again, its peer is not', async () => {
    const ctx = base(PAIR);
    await EFFECTS.setupServer(ctx);
    h.events.length = 0;
    await EFFECTS.setupServer({ ...ctx, standby: { ...PAIR.standby, serverType: 'cpx32' } });
    expect(h.events).toEqual([
      expect.stringMatching(/^cloudInit:192\.0\.2\.2:\d+$/),
      'dockerd:192.0.2.2',
    ]);
  });
});
