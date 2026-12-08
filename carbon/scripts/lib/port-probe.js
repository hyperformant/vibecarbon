import { createServer } from 'node:net';

/**
 * Resolves to true if nothing holds the port on IPv4 or IPv6. Both families:
 * a listener bound only to [::1] (another project's Vite on `localhost`) is
 * invisible to a 0.0.0.0 bind, yet it is what the browser's `localhost` reaches.
 *
 * @param {number} port
 * @returns {Promise<boolean>}
 */
export function isPortFree(port) {
  const probeHost = (host) =>
    new Promise((resolve) => {
      const probe = createServer();
      // A host without IPv6 fails '::' with another code: that is not a conflict.
      probe.once('error', (err) => resolve(host === '::' && err.code !== 'EADDRINUSE'));
      probe.once('listening', () => probe.close(() => resolve(true)));
      // ipv6Only keeps the '::' probe off IPv4, so the two never collide with each other.
      probe.listen({ port, host, ipv6Only: true });
    });
  return Promise.all([probeHost('0.0.0.0'), probeHost('::')]).then((free) => free.every(Boolean));
}
