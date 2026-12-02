/**
 * The one fetch the e2e sweeps use: a request that gets no answer in
 * SWEEP_HTTP_TIMEOUT_MS fails with a TimeoutError instead of waiting on the
 * kernel. A bare fetch() has no bound of its own until undici's 300 s header
 * timeout, so a silent API held a project sweep until the operator's own
 * timeout killed it (2026-12-01, proof run 2: DigitalOcean section, no output,
 * exit 124, three providers never swept). Not retried: the caller's walk marks
 * the listing incomplete and the sweep says so.
 *
 * tests/unit/e2e/sweep-network-bounds.test.ts keeps every sweep call on it.
 */
export const SWEEP_HTTP_TIMEOUT_MS = 30_000;

/**
 * @param {string | URL | Request} url
 * @param {RequestInit} [init] a signal of the caller's own wins
 * @returns {Promise<Response>}
 */
export function boundedFetch(url, init = {}) {
  return fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(SWEEP_HTTP_TIMEOUT_MS) });
}

/**
 * The S3 clients a sweep builds (a ListBuckets is a few hundred bytes). The AWS
 * SDK has no bound by default. Tighter than the CLI's 60 s because a sweep asks
 * every region in turn: ten silent regions at 60 s would be the 600 s hang again.
 */
export const SWEEP_S3_TIMEOUTS = Object.freeze({ connectionTimeout: 10_000, socketTimeout: 15_000 });
