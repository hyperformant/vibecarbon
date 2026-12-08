/**
 * The connections this process is still opening.
 *
 * undici, which is Node's fetch, does not close a connection that is still
 * being opened when its request is aborted or its Agent destroyed. The attempt
 * lives on until undici's 10 s connect timeout, and an open socket keeps the
 * process alive: a command whose last request timed out on a host that drops
 * packets sat for up to 10 s after its last line. So every Agent the CLI
 * builds connects through trackOpening, and cli.js closes what is left once
 * the command has ended.
 */

const opening = new Set();

/**
 * Wrap an undici connector so each socket is remembered until it has opened.
 *
 * @template {(target: object, callback: (err: Error | null, socket?: object) => void) => any} C
 * @param {C} connect - from undici's buildConnector
 * @returns {C}
 */
export function trackOpening(connect) {
  return /** @type {C} */ (
    (target, callback) => {
      let socket;
      let settled = false;
      socket = connect(target, (err, connected) => {
        settled = true;
        opening.delete(socket);
        callback(err, connected);
      });
      if (!settled) opening.add(socket);
      return socket;
    }
  );
}

/**
 * Close every connection still being opened. For the end of a command only:
 * a request that is waiting on one of them never settles.
 */
export function closeOpeningConnections() {
  // No error: one would reject a request nobody awaits any more.
  for (const socket of opening) socket.destroy();
  opening.clear();
}
