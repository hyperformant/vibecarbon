/**
 * The one way the CLI reaches an app's public domain from the operator's
 * machine: deploy's health and TLS probes, `carbon8 status`'s readiness
 * and TLS rows, and deploy's failure diagnostics all go through here.
 *
 * Resolution always goes through public DNS (makePublicDnsLookup), so every
 * caller sees what deploy saw; `status` once called a healthy redeploy
 * ENOTFOUND because only deploy did. TLS: full verification against the
 * platform roots plus the staging roots under a staging ACME_CA_SERVER;
 * `verifyTls: false` only for the k8s health gate (probePublicHealth).
 * Why: docs/decisions/2026-08-28-the-health-probe-resolves-through-public-dns-itself.md
 *
 * tests/unit/deploy/public-domain-probe-census.test.ts fails on any request to
 * an `https://${domain}` URL in src/ that does not route through this module.
 */

import tls from 'node:tls';
import { Agent, buildConnector, Response, fetch as undiciFetch } from 'undici';
import { trackOpening } from '../opening-connections.js';
import { readOperatorVar } from '../operator-env.js';
import { makePublicDnsLookup, resolvePublicA } from './public-dns-lookup.js';
import { stagingProbeCa } from './staging-ca.js';

/**
 * The trust store a verifying probe uses: undefined (the platform roots) on
 * production ACME, the platform roots plus the LE staging roots on staging.
 *
 * @returns {string[]|undefined}
 */
export function probeTrustStore() {
  return (readOperatorVar('ACME_CA_SERVER').value || '').includes('staging')
    ? stagingProbeCa()
    : undefined;
}

/**
 * Socket options for a connection to `domain`: public-DNS lookup, SNI pinned
 * to the domain, the shared trust policy.
 *
 * @param {string} domain
 * @param {{ verifyTls?: boolean, lookup?: Function, ca?: string[] }} [opts]
 *   `lookup` and `ca` are test seams.
 * @returns {Record<string, unknown>} undici `connect` / `tls.connect` options
 */
export function publicProbeConnect(domain, { verifyTls = true, lookup, ca } = {}) {
  const opts = { lookup: lookup ?? makePublicDnsLookup(), servername: domain };
  if (verifyTls === false) {
    opts.rejectUnauthorized = false;
  } else {
    const trust = ca ?? probeTrustStore();
    if (trust) opts.ca = trust;
  }
  return opts;
}

/** Statuses whose Response may not carry a body. */
const NULL_BODY_STATUS = new Set([204, 205, 304]);

/**
 * The most a probe buffers. Probes read health endpoints (a few hundred
 * bytes); a domain answering more than this is not one, and the probe errors
 * instead of holding it in memory.
 */
export const PUBLIC_PROBE_MAX_BODY_BYTES = 1024 * 1024;

/**
 * Read a response body into one buffer, refusing past the cap.
 *
 * @param {ReadableStream<Uint8Array>|null} body
 * @param {string} url
 * @returns {Promise<Uint8Array>}
 */
async function readCapped(body, url) {
  const chunks = [];
  let total = 0;
  if (body) {
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > PUBLIC_PROBE_MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(`${url} answered over 1 MB; public probes read health endpoints only`);
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * `fetch` an `https://<domain>/...` URL through public DNS. Each call gets its
 * own dispatcher (a fresh lookup, no pooled socket to a stale address), the
 * body is read in full, and the dispatcher is closed before returning, so a
 * short-lived command never waits on an idle keep-alive socket. The response
 * is a standard Response over the buffered body. For health endpoints only:
 * the body is capped at PUBLIC_PROBE_MAX_BODY_BYTES and a larger one errors.
 *
 * undici's Agent and undici's fetch are always paired: Node's bundled fetch
 * rejects the npm package's Agent (`invalid onRequestStart method`).
 *
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {{ verifyTls?: boolean, lookup?: Function, ca?: string[], port?: number }} [opts]
 *   `lookup`, `ca` and `port` are test seams (`port` dials a local server in
 *   place of the URL's own port)
 * @returns {Promise<Response>}
 */
export async function fetchPublicDomain(url, init = {}, { port, ...opts } = {}) {
  const target = new URL(url);
  if (port) target.port = String(port);
  // destroy() below leaves a connection that is still opening: cli.js closes it.
  const connect = buildConnector(publicProbeConnect(target.hostname, opts));
  const dispatcher = new Agent({ connect: trackOpening(connect) });
  try {
    const res = await undiciFetch(target, { ...init, dispatcher });
    const body = NULL_BODY_STATUS.has(res.status) ? null : await readCapped(res.body, url);
    return new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  } finally {
    await dispatcher.destroy().catch(() => {});
  }
}

/**
 * `tls.connect` with the host resolved through public DNS. The caller's
 * own socket options (SNI, trust store, verification) are passed as given.
 *
 * @param {import('node:tls').ConnectionOptions} options
 * @param {() => void} [onSecure]
 * @param {{ lookup?: Function }} [opts] `lookup` is a test seam
 * @returns {import('node:tls').TLSSocket}
 */
export function connectPublicTls(options, onSecure, { lookup } = {}) {
  return tls.connect({ ...options, lookup: lookup ?? makePublicDnsLookup() }, onSecure);
}

/**
 * The curl arguments that pin `domain`:443 to its public answer
 * (`--resolve domain:443:ip`), for an operator-side curl. Empty when nothing
 * resolves, so curl reports its own failure.
 *
 * @param {string} domain
 * @param {{ resolve?: (hostname: string) => Promise<string[]> }} [opts]
 * @returns {Promise<string[]>}
 */
export async function publicCurlResolveArgs(domain, { resolve = resolvePublicA } = {}) {
  const ips = await resolve(domain).catch(() => []);
  return ips.length > 0 ? ['--resolve', `${domain}:443:${ips[0]}`] : [];
}
