/**
 * fetchWithRetry: global `fetch` with retries on transient errors, used by the
 * Hetzner DNS and Cloudflare clients. Retries `fetch failed` (undici's wrap of
 * a reset or DNS blip) and HTTP 429/500/502/503/504; any other 4xx returns at
 * once. Up to 5 attempts, backoff 1, 2, 4, 8 s, about 15 s in all.
 * A global keep-alive undici Agent shares one warm pool across every fetch()
 * in the process, so repeat calls skip a fresh TCP+TLS handshake, which was
 * the source of most "fetch failed" errors.
 */

import { Agent, buildConnector, setGlobalDispatcher } from 'undici';
import { progressLog } from './cli/progress.js';
import { trackOpening } from './opening-connections.js';

// Install once per process. Subsequent imports are no-ops (ES modules run
// top-level code exactly once). Tune connections for our fan-out: deploys
// talk to ~4 hosts in parallel; 16 per-origin is more than we need and
// leaves room for batch operations.
setGlobalDispatcher(
  new Agent({
    keepAliveTimeout: 30_000, // hold idle sockets 30s for reuse
    keepAliveMaxTimeout: 60_000,
    connections: 16, // per-origin cap
    pipelining: 1, // conservative — not all APIs tolerate pipelining
    // undici's own connector, with each socket remembered until it has opened.
    connect: trackOpening(buildConnector({})),
  }),
);

const DEFAULT_MAX_ATTEMPTS = 5;
// One attempt's bound. fetch() has none of its own until undici's 300 s header
// timeout, and that error reads as transient, so a silent API held a caller for
// 5 x 300 s. A TimeoutError is not transient: it fails the call, loudly, at once.
const ATTEMPT_TIMEOUT_MS = 60_000;
const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function isTransientNetworkError(err) {
  if (!err) return false;
  const msg = String(err.message || err);
  // Node fetch wraps low-level failures into these strings — the underlying
  // cause (ECONNRESET, ENOTFOUND, EAI_AGAIN) is buried in err.cause.
  return (
    /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network.*timeout|undici/i.test(
      msg,
    ) ||
    (err.cause &&
      /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR/i.test(String(err.cause.code ?? err.cause)))
  );
}

/**
 * @param {string | URL | Request} url
 * @param {RequestInit & { maxAttempts?: number; label?: string }} [init]
 */
export async function fetchWithRetry(url, init = {}) {
  const { maxAttempts = DEFAULT_MAX_ATTEMPTS, label, ...fetchInit } = init;
  // Label the retry line so a flaky deploy's output makes sense at a glance.
  // Prefer an explicit caller-supplied label; else derive from URL hostname.
  const op =
    label ||
    (() => {
      try {
        return new URL(String(url)).host;
      } catch {
        return 'fetch';
      }
    })();
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(url, {
        ...fetchInit,
        signal: fetchInit.signal ?? AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      });
      if (response.ok || !TRANSIENT_STATUS.has(response.status)) {
        return response;
      }
      // Drain & retry — the retry path re-issues the request with a fresh body
      // stream where applicable.
      lastErr = new Error(`HTTP ${response.status} on ${url}`);
      lastErr.status = response.status;
      // A gateway or request timeout: the request may still have been applied.
      lastErr.timedOut = response.status === 408 || response.status === 504;
    } catch (err) {
      if (!isTransientNetworkError(err)) throw err;
      lastErr = err;
    }
    if (attempt === maxAttempts) break;
    const backoffMs = Math.min(2 ** (attempt - 1) * 1000, 8000);
    // Surface the retry so a user staring at a slow deploy knows we're
    // not silently stuck. Routed through progressLog so it updates an active
    // spinner's line instead of shredding it — falls back to stderr (keeping it
    // out of captured stdout pipes) when no spinner is running.
    const reason = lastErr?.status
      ? `HTTP ${lastErr.status}`
      : (lastErr?.message || String(lastErr)).slice(0, 120);
    progressLog(
      `[retry] ${op}: attempt ${attempt}/${maxAttempts} failed (${reason}); retrying in ${backoffMs}ms`,
    );
    await new Promise((r) => setTimeout(r, backoffMs));
  }
  throw lastErr;
}
