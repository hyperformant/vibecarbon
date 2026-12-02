/**
 * An API that accepts the connection and says nothing ends a fetchWithRetry
 * attempt at its bound, and that is not retried: five attempts of undici's
 * 300 s header timeout was 25 minutes of silence, the provider calls under a
 * project sweep included.
 */
import net from 'node:net';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { fetchWithRetry } from '../../../src/lib/fetch-retry.js';

let server: net.Server;
let port: number;
let connections = 0;
beforeAll(async () => {
  server = net.createServer((socket) => {
    connections++;
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as net.AddressInfo).port;
});
afterAll(() => server.close());

it('fails a silent server with a TimeoutError, once, at the 60 s bound', async () => {
  const real = AbortSignal.timeout.bind(AbortSignal);
  const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(300));
  try {
    const err = await fetchWithRetry(`http://127.0.0.1:${port}/`).catch((e) => e);
    expect(err.name).toBe('TimeoutError');
    expect(spy).toHaveBeenCalledWith(60_000);
    expect(connections).toBe(1);
  } finally {
    spy.mockRestore();
  }
});
