/**
 * Whether a server answers on a TCP port from this machine, for the resize
 * stall watch (lib/iac/resize-stall.js): a server still on its old plan
 * that its provider reports running but that does not answer is a stalled
 * resize too (Vultr run 46515843791: SSH timed out for 44 minutes while
 * Vultr said `power running`).
 *
 * The answer is one of three, and only silence counts against the server:
 *   - true: some attempt was answered, accepted or refused. A refusal (RST)
 *     comes from the server's own kernel, so the machine is up even when
 *     sshd is not yet;
 *   - false: every attempt went unanswered until its timeout;
 *   - null: an attempt could not tell, because the failure was this
 *     machine's (no route, network down, an address it cannot use) or an
 *     ICMP unreachable that a router on either end may have sent. Nothing
 *     can be read from it, either way.
 * A few attempts with a gap between them, any one of which answers, so a
 * burst of dropped SYNs at a home router (it drops them in bursts) is not
 * read as a server gone quiet.
 */
import net from 'node:net';

/** Connect attempts per probe; any one answered is enough. */
export const TCP_ANSWER_ATTEMPTS = 3;
/** How long one attempt waits for any answer. */
export const TCP_ANSWER_TIMEOUT_MS = 5_000;
/** The wait between attempts. */
export const TCP_ANSWER_GAP_MS = 2_000;

/** A reply from the far end: the server's kernel answered. */
const ANSWERED = new Set(['ECONNREFUSED', 'ECONNRESET']);
/** Silence: nothing came back. */
const SILENT = new Set(['ETIMEDOUT']);

/**
 * One connect: `answered`, `silent` (nothing came back within `timeoutMs`),
 * or `unknown` (a failure that does not say which end it was).
 * @param {string} host - an IP address
 * @param {number} port
 * @param {number} timeoutMs
 * @returns {Promise<'answered' | 'silent' | 'unknown'>}
 */
export function connectOnce(host, port, timeoutMs) {
  return new Promise((resolve) => {
    /** @type {net.Socket | null} */
    let socket = null;
    let done = false;
    /** @param {'answered' | 'silent' | 'unknown'} result */
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish('silent'), timeoutMs);
    timer.unref?.();
    try {
      socket = net.connect({ host, port });
    } catch {
      finish('unknown');
      return;
    }
    socket.once('connect', () => finish('answered'));
    // `on`, not `once`: an error after the first must still have a listener.
    socket.on('error', (/** @type {NodeJS.ErrnoException} */ err) => {
      const code = err?.code ?? '';
      if (ANSWERED.has(code)) finish('answered');
      else if (SILENT.has(code)) finish('silent');
      else finish('unknown');
    });
  });
}

/**
 * Whether `host` answers on `port`: true, false or null (see the module doc).
 * @param {string | null | undefined} host
 * @param {number} port
 * @param {{
 *   attempts?: number,
 *   timeoutMs?: number,
 *   gapMs?: number,
 *   connect?: typeof connectOnce,
 *   sleep?: (ms: number) => Promise<void>,
 * }} [opts]
 * @returns {Promise<boolean | null>}
 */
export async function tcpAnswers(
  host,
  port,
  {
    attempts = TCP_ANSWER_ATTEMPTS,
    timeoutMs = TCP_ANSWER_TIMEOUT_MS,
    gapMs = TCP_ANSWER_GAP_MS,
    connect = connectOnce,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref?.()),
  } = {},
) {
  if (!host || net.isIP(host) === 0) return null;
  let unknown = false;
  for (let i = 0; i < attempts; i += 1) {
    if (i > 0) await sleep(gapMs);
    const result = await connect(host, port, timeoutMs);
    if (result === 'answered') return true;
    if (result === 'unknown') unknown = true;
  }
  return unknown ? null : false;
}
