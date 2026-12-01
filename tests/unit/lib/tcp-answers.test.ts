/**
 * The resize stall watch's reachability probe (src/lib/tcp-answers.js):
 * whether a server answers on a TCP port from this machine. Only silence
 * counts against a server; a failure that does not say which end it was is
 * unknown (null), never silence; any one answered attempt is enough, so a
 * burst of dropped SYNs at a home router is not read as a server gone quiet.
 */
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectOnce,
  TCP_ANSWER_ATTEMPTS,
  TCP_ANSWER_GAP_MS,
  TCP_ANSWER_TIMEOUT_MS,
  tcpAnswers,
} from '../../../src/lib/tcp-answers.js';

type Result = 'answered' | 'silent' | 'unknown';

/** A connect that answers each attempt from `results`, in order. */
function scripted(results: Result[]) {
  const calls: Array<[string, number, number]> = [];
  const connect = vi.fn(async (host: string, port: number, timeoutMs: number) => {
    calls.push([host, port, timeoutMs]);
    return results[calls.length - 1] ?? 'silent';
  });
  const sleep = vi.fn(async () => {});
  return { connect, sleep, calls };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('tcpAnswers', () => {
  it('a few attempts, a few seconds each', () => {
    expect(TCP_ANSWER_ATTEMPTS).toBe(3);
    expect(TCP_ANSWER_TIMEOUT_MS).toBe(5_000);
    expect(TCP_ANSWER_GAP_MS).toBe(2_000);
  });

  it('answered on the first attempt: true, and no more attempts', async () => {
    const { connect, sleep, calls } = scripted(['answered']);
    await expect(tcpAnswers('140.82.17.173', 22, { connect, sleep })).resolves.toBe(true);
    expect(calls).toEqual([['140.82.17.173', 22, 5_000]]);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('two attempts dropped, the third answered: true (a SYN burst lost at the router)', async () => {
    const { connect, sleep } = scripted(['silent', 'silent', 'answered']);
    await expect(tcpAnswers('140.82.17.173', 22, { connect, sleep })).resolves.toBe(true);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[2_000], [2_000]]);
  });

  it('every attempt silent: false', async () => {
    const { connect, sleep } = scripted(['silent', 'silent', 'silent']);
    await expect(tcpAnswers('140.82.17.173', 22, { connect, sleep })).resolves.toBe(false);
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it('any attempt that could not tell makes a silent probe unknown, never silence', async () => {
    for (const results of [
      ['unknown', 'silent', 'silent'],
      ['silent', 'unknown', 'silent'],
      ['unknown', 'unknown', 'unknown'],
    ] as Result[][]) {
      const { connect, sleep } = scripted(results);
      await expect(tcpAnswers('140.82.17.173', 22, { connect, sleep })).resolves.toBeNull();
    }
  });

  it('but an answer after one that could not tell still answers', async () => {
    const { connect, sleep } = scripted(['unknown', 'answered']);
    await expect(tcpAnswers('140.82.17.173', 22, { connect, sleep })).resolves.toBe(true);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['a name, not an address', 'db.example.com'],
  ])('a host that is %s is not probed: unknown', async (_label, host) => {
    const { connect, sleep } = scripted(['answered']);
    await expect(tcpAnswers(host, 22, { connect, sleep })).resolves.toBeNull();
    expect(connect).not.toHaveBeenCalled();
  });
});

describe('connectOnce', () => {
  it('a listening port answers', async () => {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    try {
      await expect(connectOnce('127.0.0.1', port, 2_000)).resolves.toBe('answered');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("a refused port answers too: the refusal is the server's own kernel", async () => {
    // A port that was just listening and is now closed refuses.
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    await expect(connectOnce('127.0.0.1', port, 2_000)).resolves.toBe('answered');
  });

  /** net.connect replaced by a socket that does nothing, or fails with `code`. */
  function fakeSocket(code?: string) {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    vi.spyOn(net, 'connect').mockImplementation((() => {
      if (code) {
        queueMicrotask(() => socket.emit('error', Object.assign(new Error(code), { code })));
      }
      return socket;
    }) as unknown as typeof net.connect);
    return socket;
  }

  it('nothing back before the timeout is silent, and the socket is let go', async () => {
    vi.useFakeTimers();
    const socket = fakeSocket();
    const result = connectOnce('140.82.17.173', 22, 5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(result).resolves.toBe('silent');
    expect(socket.destroy).toHaveBeenCalled();
  });

  it.each([
    ['ECONNREFUSED', 'answered'],
    ['ECONNRESET', 'answered'],
    ['ETIMEDOUT', 'silent'],
    // This machine's own failures, and ICMP unreachables a router may send:
    // none says the server is down.
    ['ENETUNREACH', 'unknown'],
    ['ENETDOWN', 'unknown'],
    ['EHOSTUNREACH', 'unknown'],
    ['EADDRNOTAVAIL', 'unknown'],
    ['EPERM', 'unknown'],
    ['EACCES', 'unknown'],
    ['EMFILE', 'unknown'],
  ])('%s reads as %s', async (code, expected) => {
    const socket = fakeSocket(code);
    await expect(connectOnce('140.82.17.173', 22, 5_000)).resolves.toBe(expected);
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('a connect that throws is unknown', async () => {
    vi.spyOn(net, 'connect').mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(connectOnce('140.82.17.173', 22, 5_000)).resolves.toBe('unknown');
  });
});
