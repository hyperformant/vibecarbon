/**
 * The visibility probe must read the GetObject Body (releasing its socket) and
 * treat a wrong body as "not ready". Live 2026-11-04: Linode kept the unread
 * streams open and the CLI never exited after deploy.
 */
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { HetznerS3Provider } from '../../../src/lib/providers/hetzner-s3.js';

type P = {
  bucketExists: (b: string) => Promise<boolean>;
  _send: (cmd: unknown, opts?: unknown) => Promise<unknown>;
  waitForBucketVisible: (b: string, o?: Record<string, unknown>) => Promise<boolean>;
};

function setup(content: string) {
  const p = new HetznerS3Provider('ak', 'sk', 'fsn1') as unknown as P;
  p.bucketExists = vi.fn(async () => true);
  const state = { consumed: false, gets: 0 };
  p._send = vi.fn(async (cmd: unknown) => {
    if ((cmd as object).constructor.name !== 'GetObjectCommand') return {};
    state.gets++;
    const body = Readable.from([Buffer.from(content)]) as Readable & {
      transformToString: () => Promise<string>;
    };
    body.on('end', () => {
      state.consumed = true;
    });
    body.on('close', () => {
      state.consumed = true;
    });
    body.transformToString = async () => {
      let s = '';
      for await (const c of body) s += c;
      return s;
    };
    return { Body: body };
  });
  return { p, state };
}

describe('waitForBucketVisible GetObject body', () => {
  it('consumes the body and succeeds when it equals probe', async () => {
    const { p, state } = setup('probe');
    await expect(p.waitForBucketVisible('b', { intervalMs: 0, budgetMs: 5000 })).resolves.toBe(
      true,
    );
    expect(state.consumed).toBe(true);
  });

  it('a body that is not probe is not ready (streak resets, budget exhausts)', async () => {
    const { p, state } = setup('garbage');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(p.waitForBucketVisible('b', { intervalMs: 5, budgetMs: 60 })).resolves.toBe(false);
    expect(state.gets).toBeGreaterThan(0);
  });
});
