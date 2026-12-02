/**
 * A local object store that speaks enough S3 for the state copy
 * (src/lib/state-copy.js): path-style GET and PUT of one object, and a
 * NoSuchKey 404 for a key it does not hold. The real provider class and the
 * real AWS SDK talk to it, so a test covers the request, the answer and the
 * 404 as they are on the wire.
 *
 * `requests` lists every request as `<METHOD> <bucket>/<key>`.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const NO_SUCH_KEY =
  '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code>' +
  '<Message>The specified key does not exist.</Message></Error>';

export async function startFakeS3() {
  const objects = new Map<string, Buffer>();
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://local').pathname).slice(1);
    requests.push(`${req.method} ${path}`);
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'PUT') {
        objects.set(path, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"fake"' }).end();
        return;
      }
      const found = req.method === 'GET' ? objects.get(path) : undefined;
      if (found) {
        res
          .writeHead(200, { 'content-type': 'application/json', 'content-length': found.length })
          .end(found);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/xml' }).end(NO_SUCH_KEY);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    objects,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
