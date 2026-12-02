/**
 * waitForSSH ends at a deadline, not after a count of probes.
 *
 * It used to make `maxAttempts` probes. A probe of a port that times out
 * runs its full 10 s, so thirty of them and the pauses between were 410 s. A
 * probe of a port that refuses is back in a moment, so the same thirty were
 * about 113 s: a server whose sshd started later than that was given up on,
 * with almost three quarters of the wait unused. The deadline is what the
 * count was worth when every probe timed out, so no wait is shorter than it
 * was and a refusing port gets all of it.
 *
 * The clock is vitest's: a probe "takes" as long as its fake timer, and no
 * test sleeps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.fn();
vi.mock('../../../src/lib/command.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  runCommandAsync: (...args: unknown[]) => run(...args),
}));

const { waitForSSH } = await import('../../../src/lib/deploy/compose/index.js');

const KEY = '/proj/.vibecarbon/deploy_key_prod';
const REFUSES_MS = 100;
const TIMES_OUT_MS = 10_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A probe that fails after `ms`, until the server has been up for `upAfterMs`. */
function server({ failsAfterMs, upAfterMs = Number.POSITIVE_INFINITY }: Record<string, number>) {
  const start = Date.now();
  run.mockImplementation(async () => {
    if (Date.now() - start >= upAfterMs) return 'ok';
    await pause(failsAfterMs);
    throw new Error('ssh: connect to host 203.0.113.9 port 22');
  });
  return { elapsed: () => Date.now() - start };
}

/** Run the wait to its end on the fake clock. */
async function settle(wait: Promise<boolean>) {
  await vi.runAllTimersAsync();
  return wait;
}

beforeEach(() => {
  vi.useFakeTimers();
  run.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('waitForSSH', () => {
  it('reaches a server whose port refuses for 200 s and then answers', async () => {
    const { elapsed } = server({ failsAfterMs: REFUSES_MS, upAfterMs: 200_000 });
    expect(await settle(waitForSSH('203.0.113.9', KEY, 30))).toBe(true);
    // Thirty quick refusals were over at 113 s. The 48th probe is the first
    // one after the server came up.
    expect(run).toHaveBeenCalledTimes(48);
    expect(elapsed()).toBe(204_700);
  });

  it('gives a port that refuses to the end the whole 410 s of 30 attempts', async () => {
    const { elapsed } = server({ failsAfterMs: REFUSES_MS });
    expect(await settle(waitForSSH('203.0.113.9', KEY, 30))).toBe(false);
    // 89 probes, where a count made 30; the last one ends just past the deadline.
    expect(run).toHaveBeenCalledTimes(89);
    expect(elapsed()).toBe(410_000 + REFUSES_MS);
  });

  it('a port that times out takes what it took before: 30 probes in 410 s', async () => {
    const { elapsed } = server({ failsAfterMs: TIMES_OUT_MS });
    expect(await settle(waitForSSH('203.0.113.9', KEY, 30))).toBe(false);
    expect(run).toHaveBeenCalledTimes(30);
    expect(elapsed()).toBe(410_000);
  });

  it("scale's 40 attempts are 40 probes in 560 s when the port times out", async () => {
    const { elapsed } = server({ failsAfterMs: TIMES_OUT_MS });
    expect(await settle(waitForSSH('203.0.113.9', KEY, 40))).toBe(false);
    expect(run).toHaveBeenCalledTimes(40);
    expect(elapsed()).toBe(560_000);
  });

  it('returns at once when the first probe answers, and each probe keeps its 10 s ceiling', async () => {
    const { elapsed } = server({ failsAfterMs: REFUSES_MS, upAfterMs: 0 });
    expect(await settle(waitForSSH('203.0.113.9', KEY))).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(elapsed()).toBe(0);
    const [argv, options] = run.mock.calls[0] as [string[], { timeout: number }];
    expect(argv[0]).toBe('ssh');
    expect(argv.slice(-3)).toEqual(['root@203.0.113.9', 'echo', 'ok']);
    expect(options.timeout).toBe(10_000);
  });
});
