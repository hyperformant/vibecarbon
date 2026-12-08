import net, { type AddressInfo } from 'node:net';

/**
 * An HTTPS host that takes each connection and never answers, so the TLS
 * handshake never finishes: what a client sees of a host that is down behind
 * a load balancer. `sawOpen` and `sawClose` settle on the first connection.
 * Call `close()` when the test is done.
 */
export async function silentSite() {
  let opened = () => {};
  let closed = () => {};
  const sawOpen = new Promise<void>((r) => (opened = r));
  const sawClose = new Promise<void>((r) => (closed = r));
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    opened();
    socket.resume();
    socket.on('error', () => {});
    socket.on('close', closed);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const close = () => {
    for (const socket of sockets) socket.destroy();
    server.close();
  };
  return { url: `https://127.0.0.1:${port}`, port, sawOpen, sawClose, close };
}

/** True when `p` settles within `ms`. */
export const settlesWithin = (ms: number, p: Promise<unknown>) =>
  Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);
