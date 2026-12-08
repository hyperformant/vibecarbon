/**
 * fetch, for the requests every command makes to our own site in the
 * background, with one difference: an abort closes the connection at once,
 * also one that is still being opened.
 *
 * Node's fetch keeps a connection attempt alive after its request is aborted,
 * until undici's 10 s connect timeout, and an open socket keeps the process
 * alive. While the site did not answer, every command waited 10 s to exit.
 *
 * shortcut: no redirects are followed, so the API must answer on the host the
 * CLI asks; follow them here if the site ever moves its API behind one.
 */

import http from 'node:http';
import https from 'node:https';

/**
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal }} [init]
 * @returns {Promise<{ ok: boolean, status: number, json: () => Promise<any> }>}
 */
export function request(url, { method = 'GET', headers, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    // agent: false gives the request a socket of its own, closed when it ends.
    const options = { method, headers, agent: false };
    const onResponse = (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text) });
      });
    };
    const req = url.startsWith('http:')
      ? http.request(url, options, onResponse)
      : https.request(url, options, onResponse);
    req.on('error', reject);
    signal?.addEventListener('abort', () => req.destroy(signal.reason), { once: true });
    req.end(body);
  });
}
