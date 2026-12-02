/**
 * The three object calls the seal's history cleanup makes through a state
 * bucket's own client (lib/iac/state-history.js): list every key under a
 * prefix, read one object, delete exactly the keys it names. Each goes
 * through `_send`, the provider's retrying sender.
 */
import { describe, expect, it, vi } from 'vitest';
import { HetznerS3Provider } from '../../../src/lib/providers/hetzner-s3.js';
import { isS3NotFound } from '../../../src/lib/providers/s3-base.js';

type Sent = { constructor: { name: string }; input: Record<string, unknown> };
type Calls = {
  _send: (c: Sent, opts?: unknown) => Promise<unknown>;
  listObjectKeys: (b: string, prefix: string) => Promise<string[]>;
  getObjectBytes: (b: string, key: string, opts?: unknown) => Promise<Buffer>;
  putObjectBytes: (b: string, key: string, body: Buffer, opts?: unknown) => Promise<void>;
  deleteObjectKeys: (b: string, keys: string[], opts?: unknown) => Promise<void>;
};

function provider(answer: (c: Sent) => unknown) {
  const p = new HetznerS3Provider('ak', 'sk', 'fsn1') as unknown as Calls;
  const send = vi.fn(async (c: Sent, _opts?: unknown) => answer(c));
  p._send = send;
  return { p, send };
}

describe('S3CompatibleProvider object keys', () => {
  it('listObjectKeys follows continuation tokens and keeps the prefix', async () => {
    const pages = [['h/a', 'h/b'], ['h/c']];
    let page = 0;
    const { p, send } = provider(() => {
      const keys = pages[page++] ?? [];
      const more = page < pages.length;
      return {
        Contents: keys.map((Key) => ({ Key })),
        IsTruncated: more,
        NextContinuationToken: more ? 't1' : undefined,
      };
    });
    expect(await p.listObjectKeys('state-b', 'h/')).toEqual(['h/a', 'h/b', 'h/c']);
    expect(send.mock.calls.map((c) => c[0].input)).toEqual([
      { Bucket: 'state-b', Prefix: 'h/', ContinuationToken: undefined },
      { Bucket: 'state-b', Prefix: 'h/', ContinuationToken: 't1' },
    ]);
  });

  it('getObjectBytes reads the one object', async () => {
    const { p, send } = provider(() => ({
      Body: { transformToByteArray: async () => new TextEncoder().encode('{"a":1}') },
    }));
    expect((await p.getObjectBytes('state-b', 'h/a')).toString('utf8')).toBe('{"a":1}');
    expect(send.mock.calls[0][0].constructor.name).toBe('GetObjectCommand');
    expect(send.mock.calls[0][0].input).toEqual({ Bucket: 'state-b', Key: 'h/a' });
  });

  it("getObjectBytes hands the caller's send options to _send", async () => {
    const { p, send } = provider(() => ({
      Body: { transformToByteArray: async () => new Uint8Array() },
    }));
    const opts = { maxAttempts: 1, abortSignal: AbortSignal.timeout(60_000) };
    await p.getObjectBytes('state-b', 'h/a', opts);
    expect(send.mock.calls[0][1]).toBe(opts);
  });

  it("putObjectBytes writes the one object as JSON, with the caller's send options", async () => {
    const { p, send } = provider(() => ({}));
    const opts = { maxAttempts: 1, abortSignal: AbortSignal.timeout(60_000) };
    const body = Buffer.from('{"rev":1}\n');
    await p.putObjectBytes('state-b', 'vibecarbon/app/state.json', body, opts);
    expect(send.mock.calls[0][0].constructor.name).toBe('PutObjectCommand');
    expect(send.mock.calls[0][0].input).toEqual({
      Bucket: 'state-b',
      Key: 'vibecarbon/app/state.json',
      Body: body,
      ContentType: 'application/json',
    });
    expect(send.mock.calls[0][1]).toBe(opts);
  });

  it('isS3NotFound reads the HTTP status, whatever the store named the error', () => {
    const answered = (name: string, status: number) =>
      Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
    expect(isS3NotFound(answered('NoSuchKey', 404))).toBe(true);
    expect(isS3NotFound(answered('NoSuchBucket', 404))).toBe(true);
    // A 404 with no message, which the SDK names UnknownError.
    expect(isS3NotFound(answered('UnknownError', 404))).toBe(true);
    expect(isS3NotFound(answered('AccessDenied', 403))).toBe(false);
    expect(
      isS3NotFound(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
    ).toBe(false);
    expect(isS3NotFound(undefined)).toBe(false);
  });

  it('deleteObjectKeys deletes exactly the keys, in batches of 1000', async () => {
    const { p, send } = provider(() => ({}));
    const keys = Array.from({ length: 1500 }, (_, i) => `h/${i}`);
    await p.deleteObjectKeys('state-b', keys);
    const batches = send.mock.calls.map(
      (c) => (c[0].input.Delete as { Objects: Array<{ Key: string }> }).Objects,
    );
    expect(send.mock.calls.every((c) => c[0].constructor.name === 'DeleteObjectsCommand')).toBe(
      true,
    );
    expect(batches.map((b) => b.length)).toEqual([1000, 500]);
    expect(batches.flat().map((o) => o.Key)).toEqual(keys);
  });

  it("deleteObjectKeys hands the caller's send options to _send", async () => {
    const { p, send } = provider(() => ({}));
    const opts = { maxAttempts: 1, abortSignal: AbortSignal.timeout(60_000) };
    await p.deleteObjectKeys('state-b', ['h/a'], opts);
    expect(send.mock.calls[0][1]).toBe(opts);
  });

  it('a key the store reports in Errors fails the delete, rather than counting as gone', async () => {
    const { p } = provider(() => ({ Errors: [{ Key: 'h/a', Code: 'AccessDenied' }] }));
    await expect(p.deleteObjectKeys('state-b', ['h/a'])).rejects.toThrow(
      '1 object(s) in state-b were not deleted (first: h/a: AccessDenied)',
    );
  });

  it('no keys: no request', async () => {
    const { p, send } = provider(() => ({}));
    await p.deleteObjectKeys('state-b', []);
    expect(send).not.toHaveBeenCalled();
  });
});
