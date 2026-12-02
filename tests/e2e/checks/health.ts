/**
 * Infrastructure health verification checks for e2e tests.
 *
 * Verifies that deployed infrastructure is healthy after deploy, scale,
 * restore, and failover steps by probing key service endpoints.
 */

import https from 'node:https';
import { resolvePublicA } from '../../../src/lib/deploy/public-dns-lookup.js';
import type { HealthLatencies, VerificationResult } from '../scenarios/types.js';
import { pinnedIpFor } from '../utils/dns-pin.js';
import { resolveE2EAcmeCa } from '../utils/e2e-env.js';

// Public DNS, never the system resolver: the system resolver caches NXDOMAIN
// for domains destroyed and recreated between steps, failing health checks
// for the zone's SOA minimum TTL.

/**
 * Resolve a domain using our custom resolver (bypasses system DNS cache).
 * NEVER pinned — this is the real, published-record answer.
 *
 * 0.0.0.0 is treated as "not resolved yet" — it's the sentinel the deploy
 * orchestrator plants during DNS warmup (so Cloudflare/Hetzner edges cache
 * the zone before the real IP is known). One of our two upstream resolvers
 * (1.1.1.1, 8.8.8.8) sometimes still serves the cached 0.0.0.0 even after
 * the post-deploy update lands and the other resolver has refreshed —
 * dnsSafeFetch then connects to 0.0.0.0:443 and ECONNREFUSEs. Filtering it
 * out forces callers to retry until both resolvers agree on a real IP.
 * Observed run #7 compose db_insert (PR 1Y).
 */
async function resolvePublicIp(domain: string): Promise<string | null> {
  // The CLI's own public lookup (one approach): each public resolver is asked
  // on its own and any live answer wins, so one resolver's cached NXDOMAIN
  // (a destroy and restore on the same name, 2026-11-04) or stale 0.0.0.0
  // warm-up placeholder no longer hides a published record. The system
  // resolver never answers here: an empty result makes the caller retry.
  const addresses: string[] = await resolvePublicA(domain, {
    fallback: (_h: string, _o: object, cb: (err: null, a: never[]) => void) => cb(null, []),
  });
  return addresses[0] ?? null;
}

/**
 * The address a VERIFICATION CHECK should dial for `domain`.
 *
 * This is the single resolution seam every HTTP check in the e2e harness goes
 * through (dnsSafeFetch, waitForHealthy, and checkSslValid). Under an active
 * resolution pin (tests/e2e/utils/dns-pin.ts) it returns the pinned IP, so the
 * checks reach the address the record was just moved to, wherever the
 * operator's resolver chain is in the A record's TTL. The pin is entered by
 * the steps that follow a record move: verify-failover and verify-failback on
 * both HA modes, the observability checks of k8s-ha's reconverge-deploy,
 * verify-scale on the compose modes, and verify-restore, which pins to the
 * address the zone's authoritative servers publish. verify-deploy is never
 * pinned. Callers keep sending the domain as `Host` and TLS `servername`, so
 * certificate validity and name-based routing are still fully exercised.
 *
 * Outside a pin it is exactly `resolvePublicIp` — the customer cold path.
 *
 * `fallback` is injectable so the unpinned branch is unit-testable without
 * touching the network.
 */
export async function resolveCheckIp(
  domain: string,
  fallback: (domain: string) => Promise<string | null> = resolvePublicIp,
): Promise<string | null> {
  const pinned = pinnedIpFor(domain);
  if (pinned) return pinned;
  return fallback(domain);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Create an AbortSignal that fires after `ms` milliseconds. */
function timeoutSignal(ms: number): AbortSignal {
  return AbortSignal.timeout(ms);
}

/**
 * DNS-cache-bypassing fetch. Resolves the domain via Cloudflare/Google DNS
 * and connects directly to the IP with the correct Host header and TLS SNI.
 * Falls back to standard fetch if custom resolution fails.
 */
/**
 * Wait (bounded) for `domain` to resolve to `expectedIp` on the pinned public
 * resolvers (1.1.1.1/8.8.8.8) — the same resolvers every check's dnsSafeFetch
 * uses. verify-failover calls this before its check battery: after a fast
 * failover the A-record flip may not have propagated yet, and the checks
 * would otherwise hit the OLD scaled-down primary (502 upstream /
 * "missing" tables — overnight 2026-07-09 run 2; masked before by the buggy
 * 4m48s readiness-gate stall). Best-effort: returns false on timeout so the
 * caller can proceed and let the checks fail loudly with fresh context.
 *
 * DELIBERATELY UNPINNED. Its default resolver is `resolvePublicIp`, never
 * `resolveCheckIp` — under a resolution pin the latter would
 * hand back the pinned IP and this gate would return true instantly without
 * having observed a single real DNS answer. Its whole job is to watch the
 * PUBLISHED record move; a pin-aware version of it would be a false green.
 * (Whether the flip published at all is asserted separately and
 * authoritatively by `dns_failover_flip` — tests/e2e/checks/dns-flip.ts.)
 */
export async function waitForDnsToPoint(
  domain: string,
  expectedIp: string,
  opts: {
    budgetMs?: number;
    intervalMs?: number;
    resolve?: (domain: string) => Promise<string | null>;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<boolean> {
  const {
    budgetMs = 300_000,
    intervalMs = 5_000,
    resolve = resolvePublicIp,
    sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  } = opts;
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const ip = await resolve(domain);
    if (ip === expectedIp) return true;
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

/**
 * Injectable transport seam for {@link dnsSafeFetch}. Production leaves both
 * undefined; the unit tier supplies stubs so the pin's effect on the wire-level
 * request (dial address vs. Host/SNI) is assertable without a network or a
 * `node:https` module mock.
 */
export interface DnsSafeFetchDeps {
  resolveIp?: (domain: string) => Promise<string | null>;
  httpsRequest?: typeof https.request;
}

/** Statuses a fetch Response must carry with a null body (Fetch spec). */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

export async function dnsSafeFetch(
  url: string,
  init?: RequestInit,
  deps: DnsSafeFetchDeps = {},
): Promise<Response> {
  const resolveIp = deps.resolveIp ?? resolveCheckIp;
  const httpsRequest = deps.httpsRequest ?? https.request;
  const parsed = new URL(url);
  const domain = parsed.hostname;
  // Retry resolveCheckIp — one of our two pinned upstreams (1.1.1.1, 8.8.8.8)
  // sometimes still serves the cached 0.0.0.0 warmup record after the
  // post-deploy update has landed. resolvePublicIp filters 0.0.0.0 to null, so
  // retrying tends to land on the resolver that has the fresh record.
  // Without this, db_insert / etc. immediately ECONNREFUSE to 0.0.0.0:443
  // (PR 1Y). And on a freshly-created Hetzner DNS record both upstreams
  // can take >10s to publish — observed compose-only fanout5b 2026-05-01:
  // verify-deploy failed in 113s with "fetch failed" while a manual run
  // 35 min later resolved on attempt 0. Bumped from 5×2s=10s to 10×3s=30s.
  let ip: string | null = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    ip = await resolveIp(domain);
    if (ip) break;
    await new Promise((r) => setTimeout(r, 3_000));
  }

  if (ip && parsed.protocol === 'https:') {
    // Use undici/fetch with custom lookup to bypass system DNS cache.
    // Node.js fetch doesn't support `servername`, so we use https.request.
    return new Promise<Response>((resolve, reject) => {
      // What the request is still waiting for, so a timeout places the stall:
      // a timed-out connect, handshake and response all read the same without
      // it, and a burst's hung requests leave nothing else behind.
      let waitingFor = 'tcp connect';
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error(`Request timed out after ${REQUEST_TIMEOUT_MS}ms (${waitingFor})`));
      }, REQUEST_TIMEOUT_MS);

      const req = httpsRequest(
        {
          // The DIAL address — the pinned IP under a resolution pin, the
          // publicly-resolved one otherwise. `Host` and `servername` below stay
          // on the domain either way, so the server must still route by name
          // and present a certificate valid for the domain, never for the IP.
          hostname: ip,
          port: Number(parsed.port) || 443,
          path: parsed.pathname + parsed.search,
          method: (init?.method ?? 'GET').toUpperCase(),
          headers: {
            Host: domain,
            ...(init?.headers instanceof Headers
              ? Object.fromEntries(init.headers.entries())
              : (init?.headers as Record<string, string>)),
          },
          servername: domain,
          // Verified, against the trust store checkSslValid's trusted attempt
          // uses: Node's defaults, plus the Let's Encrypt staging roots when
          // E2E_ACME_CA is staging (trustLetsEncryptStagingRoots,
          // tests/e2e/utils/e2e-env.js, adds them to that store). No `ca` here,
          // so the two can never trust different roots. The app checks that
          // ride this transport run only once ssl_valid has passed
          // (runVerificationChecks' TLS gate), so a certificate still settling
          // shows as ssl_valid failing and the rest as blocked by it, never as
          // the app checks' own failures.
          rejectUnauthorized: true,
          timeout: REQUEST_TIMEOUT_MS,
        },
        (res) => {
          clearTimeout(timer);
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString();
            // Append each header value on its own: node hands Set-Cookie over
            // as an array, and a Record-built Headers would join the cookies
            // into one comma string getSetCookie() cannot split again.
            const responseHeaders = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (Array.isArray(value)) {
                for (const v of value) responseHeaders.append(name, v);
              } else if (value !== undefined) {
                responseHeaders.set(name, value);
              }
            }
            const status = res.statusCode ?? 500;
            // A null-body status (204 No Content, 304, ...) must be built with
            // a null body: `new Response('', { status: 204 })` throws, which
            // turned every 204 (the ForwardAuth cookie mint answers one) into
            // a transport error.
            resolve(
              new Response(NULL_BODY_STATUSES.has(status) ? null : body, {
                status,
                statusText: res.statusMessage ?? '',
                headers: responseHeaders,
              }),
            );
          });
        },
      );

      req.on('socket', (socket) => {
        if (!socket.connecting) {
          waitingFor = 'response';
          return;
        }
        socket.once('connect', () => {
          waitingFor = 'tls handshake';
        });
        socket.once('secureConnect', () => {
          waitingFor = 'response';
        });
      });

      req.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      if (init?.body) {
        req.write(typeof init.body === 'string' ? init.body : JSON.stringify(init.body));
      }
      req.end();
    });
  }

  // No IP after retries: throw (don't silently fall back to system fetch,
  // which would use system DNS and quietly mask the propagation failure
  // as a generic "fetch failed"). The outer per-check retry loop will
  // re-enter dnsSafeFetch with a fresh resolveCheckIp attempt budget.
  if (!ip && parsed.protocol === 'https:') {
    throw new Error(`DNS resolution failed for ${domain} after retries`);
  }

  // HTTP (not HTTPS) — fall back to standard fetch.
  return fetch(url, { ...init, signal: timeoutSignal(REQUEST_TIMEOUT_MS) });
}

export interface ServingGateResult {
  ok: boolean;
  attempts: number;
  elapsedMs: number;
  lastStatus: number | null;
  lastError: string | null;
}

/**
 * Wait (bounded) for the app root to actually SERVE — HTTP 200 with a
 * non-empty body. verify-scale calls this before its frontend render check:
 * a k8s master resize reboots the k3s control plane and restarts every pod
 * (traefik included), so "Pods Ready" can land ~40–60s before the ingress
 * path reliably serves again (CI run 29180322032: the render check's single
 * navigation hit that window, and its 30s DOM poll can't recover from a
 * failed navigation — while diagnostics seconds later saw HTTP/2 200).
 * Compose scale benefits too: it blue-green-replaces the VPS, so the domain
 * points at a freshly-booted stack. Best-effort: returns ok:false on timeout
 * so the caller proceeds and lets the render check fail loudly with fresh
 * context. Cannot mask a genuinely blank SPA — that still serves 200 + HTML
 * instantly and the render assertion still runs.
 */
export async function waitForAppServing(
  domain: string,
  opts: {
    budgetMs?: number;
    intervalMs?: number;
    fetchImpl?: (url: string) => Promise<{ status: number; text: () => Promise<string> }>;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<ServingGateResult> {
  const {
    budgetMs = 120_000,
    intervalMs = 3_000,
    fetchImpl = (url: string) => dnsSafeFetch(url),
    sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  } = opts;
  const start = Date.now();
  const deadline = start + budgetMs;
  let attempts = 0;
  let lastStatus: number | null = null;
  let lastError: string | null = null;
  for (;;) {
    attempts++;
    try {
      const res = await fetchImpl(`https://${domain}/`);
      lastStatus = res.status;
      lastError = null;
      if (res.status === 200) {
        const body = await res.text();
        if (body.trim().length > 0) {
          return { ok: true, attempts, elapsedMs: Date.now() - start, lastStatus, lastError };
        }
        lastError = 'HTTP 200 with empty body';
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() >= deadline) {
      return { ok: false, attempts, elapsedMs: Date.now() - start, lastStatus, lastError };
    }
    await sleep(intervalMs);
  }
}

/** High-resolution elapsed time in milliseconds since `start`. */
function elapsedMs(start: [number, number]): number {
  const [s, ns] = process.hrtime(start);
  return Math.round(s * 1_000 + ns / 1_000_000);
}

/** Calculate a percentile from a sorted array of numbers. */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

const REQUEST_TIMEOUT_MS = 10_000;

// Adaptive backoff between health-check retries: fast on the happy path
// (most failures recover within a couple of seconds once DNS propagates)
// while still tolerating ~35s of cold-start latency. Was 8 fixed retries ×
// 10s = 80s — over-budget for the typical sub-second recovery.
//
// Was bumped up to recover from a 113s flake (compose fanout5b 2026-05-01,
// e1 verify-deploy: "fetch failed" with curl --resolve working seconds
// later). The total budget here still allows >35s of recovery and the
// underlying DNS stale-cache issue is independently addressed by resolvePublicIp's
// 0.0.0.0 filter.
const HEALTH_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 10_000, 10_000];

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

/**
 * Injectable seams for the retrying health checks: the unit tier drives them
 * with a faked fetch and an instant sleep.
 */
export interface HealthCheckDeps {
  fetcher?: typeof dnsSafeFetch;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The app's liveness route answers `{"status":"ok", ...}` as JSON
 * (carbon/src/server/routes/health.ts). A bare 200 proves nothing: the SPA
 * catch-all answered 200 HTML for any path it did not know, so a check that
 * keyed on the status alone passed with the API not mounted at all.
 */
function isAppHealthBody(contentType: string, body: string): boolean {
  if (contentType.includes('text/html')) return false;
  try {
    return (JSON.parse(body) as { status?: unknown } | null)?.status === 'ok';
  } catch {
    return false;
  }
}

export async function checkApiHealth(
  domain: string,
  deps: HealthCheckDeps = {},
): Promise<VerificationResult> {
  const fetcher = deps.fetcher ?? dnsSafeFetch;
  const sleep = deps.sleep ?? defaultSleep;
  const url = `https://${domain}/api/health`;
  const start = process.hrtime();

  // waitForHealthy succeeded but DNS can lapse between then and the detail
  // checks (1.1.1.1 / 8.8.8.8 sometimes refresh out of sync for a freshly
  // created Hetzner DNS record); without retry, dnsSafeFetch falls through to
  // standard fetch which uses system DNS and immediately ENOTFOUNDs. Adaptive
  // backoff (HEALTH_RETRY_DELAYS_MS) keeps the happy path fast while
  // tolerating cold-start propagation.
  const MAX_RETRIES = HEALTH_RETRY_DELAYS_MS.length;
  let lastErr: Error | null = null;
  let lastStatus = 0;
  let lastBody = '';
  let lastContentType = '';

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetcher(url);
      const responseTimeMs = elapsedMs(start);
      const body = await res.text().catch(() => '');
      const contentType = res.headers.get('content-type') ?? '';

      if (res.status === 200 && isAppHealthBody(contentType, body)) {
        return {
          checkName: 'api_health',
          status: 'pass',
          responseTimeMs,
          details: { httpStatus: res.status, body: body.slice(0, 256), attempt },
        };
      }
      lastStatus = res.status;
      lastBody = body;
      lastContentType = contentType;
      lastErr = null;
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }

    if (attempt < MAX_RETRIES) {
      await sleep(HEALTH_RETRY_DELAYS_MS[attempt]);
    }
  }

  return {
    checkName: 'api_health',
    status: 'fail',
    responseTimeMs: elapsedMs(start),
    errorMessage: lastErr
      ? `${lastErr.message}${(lastErr as Error & { cause?: unknown }).cause ? ` (cause: ${String((lastErr as Error & { cause?: unknown }).cause)})` : ''}`
      : lastStatus === 200
        ? `Got 200 ${lastContentType || 'without a content type'} instead of the app's {"status":"ok"} after ${MAX_RETRIES + 1} attempts`
        : `Expected HTTP 200 {"status":"ok"}, got ${lastStatus} after ${MAX_RETRIES + 1} attempts`,
    details: {
      httpStatus: lastStatus,
      body: lastBody.slice(0, 256),
      attempts: MAX_RETRIES + 1,
      lastErrorName: lastErr?.name,
    },
  };
}

export async function checkAuthHealth(
  domain: string,
  deps: HealthCheckDeps = {},
): Promise<VerificationResult> {
  const fetcher = deps.fetcher ?? dnsSafeFetch;
  const sleep = deps.sleep ?? defaultSleep;
  // Better Auth's own liveness endpoint, served in-process by the app:
  // `{ ok: true }`. The app answers it, so there is no separate auth service
  // to wait for, only the app's own cold start.
  const url = `https://${domain}/api/auth/ok`;
  const start = process.hrtime();

  // Adaptive backoff (HEALTH_RETRY_DELAYS_MS): fast on the happy path, ~35s
  // total budget for K8s cold-start tail.
  const MAX_RETRIES = HEALTH_RETRY_DELAYS_MS.length;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetcher(url);
      const responseTimeMs = elapsedMs(start);
      const body = await res.text().catch(() => '');
      const contentType = res.headers.get('content-type') ?? '';

      let ok = false;
      if (res.status === 200 && !contentType.includes('text/html')) {
        try {
          ok = (JSON.parse(body) as { ok?: unknown }).ok === true;
        } catch {
          ok = false;
        }
      }
      if (ok) {
        return {
          checkName: 'auth_health',
          status: 'pass',
          responseTimeMs,
          details: { httpStatus: res.status, body: body.slice(0, 256), attempt },
        };
      }

      if (attempt === MAX_RETRIES) {
        // An HTML 200 is the SPA fallback answering: /api/auth is not mounted.
        const why =
          res.status === 200
            ? `Got 200 ${contentType || 'without a content type'} instead of {"ok":true}`
            : `Expected HTTP 200 {"ok":true} from /api/auth/ok, got ${res.status}`;
        return {
          checkName: 'auth_health',
          status: 'fail',
          responseTimeMs,
          errorMessage: why,
          details: { httpStatus: res.status, body: body.slice(0, 256), attempts: attempt + 1 },
        };
      }
    } catch (err) {
      if (attempt === MAX_RETRIES) {
        return {
          checkName: 'auth_health',
          status: 'fail',
          responseTimeMs: elapsedMs(start),
          errorMessage: err instanceof Error ? err.message : String(err),
          details: { attempts: attempt + 1 },
        };
      }
    }

    await sleep(HEALTH_RETRY_DELAYS_MS[attempt]);
  }

  // Unreachable, but TypeScript needs it
  return {
    checkName: 'auth_health',
    status: 'fail',
    responseTimeMs: elapsedMs(start),
    errorMessage: 'Exhausted retries',
  };
}

/**
 * The SPA shell's mount point (carbon/src/client/index.html). Every page the
 * app serves, its NotFound page included, is that shell, so this marker is
 * what tells the app's 404 apart from any other HTML 404 (an error page from
 * a proxy or a leftover gateway).
 */
export const APP_SHELL_MARKER = '<div id="root">';

/**
 * The app owns every path on the apex: Traefik routes `/` to it in every mode
 * and nothing else sits behind a path prefix. A path the app does not know is
 * a real 404 rendered by the app (an HTML NotFound page), never a Traefik
 * "404 page not found" (text/plain, no router matched) and never a 200 soft
 * 404. `/rest/v1/` is the probe because it is the path a stale gateway route
 * would still answer: if anything other than the app serves it, the deployed
 * routing is not the lean stack. Single attempt by design: it runs after
 * api_health has already proven the app serves this origin.
 */
export async function checkUnknownPathNotFound(
  domain: string,
  fetchFn: typeof dnsSafeFetch = dnsSafeFetch,
): Promise<VerificationResult> {
  const url = `https://${domain}/rest/v1/`;
  const start = process.hrtime();
  try {
    const res = await fetchFn(url);
    const responseTimeMs = elapsedMs(start);
    const contentType = res.headers.get('content-type') ?? '';
    const body = await res.text().catch(() => '');
    if (
      res.status === 404 &&
      contentType.includes('text/html') &&
      body.includes(APP_SHELL_MARKER)
    ) {
      return {
        checkName: 'unknown_path_not_found',
        status: 'pass',
        responseTimeMs,
        details: { httpStatus: res.status, contentType },
      };
    }
    return {
      checkName: 'unknown_path_not_found',
      status: 'fail',
      responseTimeMs,
      errorMessage:
        res.status === 404 && contentType.includes('text/html')
          ? `Got an HTML 404 for /rest/v1/ without the app shell (${APP_SHELL_MARKER}): something other than the app served it`
          : `Expected the app's HTML 404 for /rest/v1/, got ${res.status} ${contentType || 'without a content type'}`,
      details: { httpStatus: res.status, contentType, body: body.slice(0, 256) },
    };
  } catch (err) {
    return {
      checkName: 'unknown_path_not_found',
      status: 'fail',
      responseTimeMs: elapsedMs(start),
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

// Internal sentinel union for checkSslValid: 'retry' means "cert error on the
// TRUSTED attempt" — it never leaves the function (the loop maps it to a real
// pass/fail before returning). Exported shape only via the deps seam.
type SslAttemptResult = Omit<VerificationResult, 'status'> & {
  status: VerificationResult['status'] | 'retry';
};

export async function checkSslValid(
  domain: string,
  deps: {
    attemptFn?: (rejectUnauthorized: boolean) => Promise<SslAttemptResult>;
    sleep?: (ms: number) => Promise<void>;
    /** The CLI recorded TLS pending for this env (envConfig.tls.state). */
    tlsPending?: boolean;
    /** resolveCheckIp's unpinned lookup: resolvePublicIp unless a test injects one. */
    resolvePublic?: (domain: string) => Promise<string | null>;
    /** 443 unless a test serves elsewhere. */
    port?: number;
  } = {},
): Promise<VerificationResult> {
  const start = process.hrtime();

  // Resolve IP via custom DNS (like other checks) to bypass stale system DNS cache.
  const ip = await resolveCheckIp(domain, deps.resolvePublic);

  // First try with full CA validation. Since the harness trusts the Let's
  // Encrypt STAGING roots explicitly (tests/e2e/utils/e2e-env.js), the
  // trusted attempt covers BOTH production and staging chains.
  //
  // AN UNTRUSTED CERT IS A FAILURE (d4 runs 5 and 7, 2026-08-28): with
  // staging trusted, the only things that reach the untrusted path are the
  // Traefik default cert and the pilot-standby's self-signed cert — and the
  // old pass-with-a-note branch let verify-failover GRADE GREEN twice while
  // the promoted cluster served exactly those. The insecure attempt below
  // survives only as DIAGNOSTICS (it reads the served cert's identity for
  // the failure message); it can never produce a pass. Budget calibration
  // (the reason this stayed tolerant until now) came from run 11b: with the
  // single-ACME-issuer promote in place, the post-failover issuance lands
  // inside ~2 minutes; 180s of trusted retries clears it with margin while
  // staying well inside the verify step's 600s budget.
  const attempt = (rejectUnauthorized: boolean) =>
    new Promise<SslAttemptResult>((resolve) => {
      const req = https.request(
        {
          hostname: ip || domain,
          port: deps.port ?? 443,
          path: '/',
          method: 'HEAD',
          timeout: REQUEST_TIMEOUT_MS,
          rejectUnauthorized,
          ...(ip && { servername: domain, headers: { Host: domain } }),
        },
        (res) => {
          const responseTimeMs = elapsedMs(start);
          const socket = res.socket as import('node:tls').TLSSocket;
          const cert = socket.getPeerCertificate?.();
          const validTo = cert?.valid_to;
          const issuer = cert?.issuer?.O ?? 'unknown';

          res.resume();

          resolve({
            checkName: 'ssl_valid',
            status: 'pass',
            responseTimeMs,
            details: {
              validTo: validTo ?? 'unknown',
              subject: cert?.subject?.CN ?? 'unknown',
              issuer,
              staging: !rejectUnauthorized,
              // Public identity only: tls_reused compares it at later steps.
              serialNumber: cert?.serialNumber ?? '',
              fingerprint256: cert?.fingerprint256 ?? '',
            },
          });
        },
      );

      req.on('timeout', () => {
        req.destroy();
        resolve({
          checkName: 'ssl_valid',
          status: 'fail',
          responseTimeMs: elapsedMs(start),
          errorMessage: `SSL connection timed out after ${REQUEST_TIMEOUT_MS}ms`,
        });
      });

      req.on('error', (err) => {
        resolve({
          checkName: 'ssl_valid',
          status: rejectUnauthorized ? 'retry' : 'fail',
          responseTimeMs: elapsedMs(start),
          errorMessage: `SSL validation failed: ${err.message}`,
        });
      });

      req.end();
    });

  // 12 x 15s = 180s of TRUSTED retries — covers the post-failover ACME
  // issuance window (run 11b: ~2 min) with margin, inside the verify step's
  // 600s budget. There is no untrusted pass path.
  //
  // A deploy that finished TLS PENDING (envConfig.tls.state, src/lib/deploy/
  // tls-ready.js) stopped looking after its 180s first look, while issuance
  // carried on. It gets 32 x 15s = 480s here, so deploy plus this check
  // still cover the 660s the deploy used to wait on its own. Still no
  // untrusted pass: past it, the env's state is what `vibecarbon status`
  // shows and the server's tls-retry cron owns the next attempt.
  const MAX_SSL_RETRIES = deps.tlsPending ? 32 : 12;
  const SSL_RETRY_DELAY_MS = 15_000;
  const attemptFn = deps.attemptFn ?? attempt;
  const sleepFn = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let lastServed: SslAttemptResult['details'] | undefined;
  for (let retryNum = 0; retryNum <= MAX_SSL_RETRIES; retryNum++) {
    const result = await attemptFn(true);
    if (result.status === 'pass') return { ...result, status: 'pass' };

    if (result.status === 'retry') {
      // DIAGNOSTICS ONLY: read what the endpoint is actually serving so the
      // failure names the cert (TRAEFIK DEFAULT CERT / the standby
      // self-signed) instead of a bare handshake error. Never a pass.
      const served = await attemptFn(false);
      if (served.status === 'pass') lastServed = served.details;
    }

    if (retryNum < MAX_SSL_RETRIES) {
      await sleepFn(SSL_RETRY_DELAY_MS);
    } else {
      if (result.status === 'retry') {
        return {
          checkName: 'ssl_valid',
          status: 'fail',
          responseTimeMs: result.responseTimeMs,
          errorMessage:
            `certificate not trusted after ${Math.round((MAX_SSL_RETRIES * SSL_RETRY_DELAY_MS) / 1000)}s ` +
            `of trusted retries${deps.tlsPending ? ' (the deploy recorded TLS pending)' : ''} ` +
            `(${resolveE2EAcmeCa().staging ? 'staging roots ARE' : 'production roots are'} in the trust store, so this is a real ` +
            `defect — Traefik default or standby self-signed cert). ` +
            `Served: subject=${lastServed?.subject ?? 'unknown'} issuer=${lastServed?.issuer ?? 'unknown'}. ` +
            `Underlying: ${result.errorMessage ?? 'unknown'}`,
          details: lastServed,
        };
      }
      return { ...result, status: result.status };
    }
  }

  // Unreachable, but TypeScript needs it
  return {
    checkName: 'ssl_valid',
    status: 'fail',
    responseTimeMs: elapsedMs(start),
    errorMessage: 'Exhausted SSL retries',
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Whether the checks that need a trusted certificate may run: ssl_valid's
 * verdict for the domain. Every HTTPS transport here verifies the
 * certificate against the trust store ssl_valid uses, so until it passes
 * they could only fail on the certificate, and those failures would name
 * the app instead of the certificate.
 */
export interface TlsGate {
  open: boolean;
  /** Why it is closed: ssl_valid's own message. Empty when open. */
  reason: string;
}

/** The gate ssl_valid's result opens or keeps closed. */
export function tlsGateFrom(ssl: VerificationResult): TlsGate {
  if (ssl.status === 'pass') return { open: true, reason: '' };
  return { open: false, reason: ssl.errorMessage || `ssl_valid ${ssl.status}` };
}

/** The check that needs a trusted certificate, reported as blocked by ssl_valid. */
export function blockedByTls(checkName: string, gate: TlsGate): VerificationResult {
  return {
    checkName,
    status: 'skip',
    responseTimeMs: 0,
    errorMessage: `blocked by ssl_valid, which has not passed: ${gate.reason.split('\n')[0]}`,
    details: { blockedBy: 'ssl_valid' },
  };
}

/**
 * `run`'s results when the gate is open; otherwise each of `checkNames`,
 * blocked by ssl_valid, and `run` is never called.
 */
export async function behindTlsGate(
  gate: TlsGate,
  checkNames: readonly string[],
  run: () => Promise<VerificationResult[]>,
): Promise<VerificationResult[]> {
  return gate.open ? run() : checkNames.map((name) => blockedByTls(name, gate));
}

/** runHealthChecks' checks that need a trusted certificate. */
const HEALTH_CHECK_NAMES = ['api_health', 'auth_health', 'unknown_path_not_found'] as const;

/**
 * Run all infrastructure health checks against a deployed environment.
 * Returns an array of individual check results.
 *
 * ssl_valid runs first (or is `opts.ssl`, when the caller already ran it as
 * its TLS gate); the other three run only when it passed, and are reported
 * blocked by it otherwise.
 *
 * All checks are fault-tolerant -- they catch errors and return a fail status
 * rather than throwing.
 */
export async function runHealthChecks(
  domain: string,
  opts: { tlsPending?: boolean; ssl?: VerificationResult } = {},
): Promise<VerificationResult[]> {
  const ssl = opts.ssl ?? (await checkSslValid(domain, { tlsPending: opts.tlsPending }));
  // Run checks concurrently -- they are independent of each other.
  const gated = await behindTlsGate(tlsGateFrom(ssl), HEALTH_CHECK_NAMES, () =>
    Promise.all([
      checkApiHealth(domain),
      checkAuthHealth(domain),
      checkUnknownPathNotFound(domain),
    ]),
  );
  return [...gated, ssl];
}

/**
 * Measure health endpoint latencies by making N rapid sequential requests.
 * Returns p50, p95, p99 latencies.
 */
export async function measureHealthLatencies(
  domain: string,
  endpoint: string = '/api/health',
  samples: number = 10,
): Promise<HealthLatencies> {
  const latencies: number[] = [];
  const url = `https://${domain}${endpoint}`;

  for (let i = 0; i < samples; i++) {
    const start = process.hrtime();
    try {
      const res = await dnsSafeFetch(url);
      // Consume the body so the connection can be reused.
      await res.text().catch(() => '');
    } catch {
      // Count failed requests as the full timeout duration so they
      // surface clearly in percentile calculations.
    }
    latencies.push(elapsedMs(start));
  }

  const sorted = latencies.sort((a, b) => a - b);

  return {
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
  };
}

/**
 * Wait for a domain to become healthy (with retries).
 * Used after deploy/failover to wait for services to come up.
 *
 * Polls `GET https://{domain}/api/health` at the given interval
 * until an HTTP 200 is received or the timeout expires.
 *
 * Returns `true` if the service became healthy, `false` on timeout.
 */
export async function waitForHealthy(
  domain: string,
  timeoutMs: number = 300_000,
  intervalMs: number = 10_000,
  path: string = '/api/health',
  /** 443 unless a test serves elsewhere. */
  port: number = 443,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  // Adaptive interval: probe at 1s, 2s, 4s, 8s, then settle at intervalMs.
  // Most services come up within a few seconds of the first failed probe,
  // and the old fixed 10s sleep made waitForHealthy add up to 10s of pure
  // wall-clock per scenario beyond when the service was actually ready.
  // Worst-case timeout is unchanged — we never sleep longer than intervalMs.
  let attempt = 0;
  const sleepFor = () => {
    const ramped = Math.min(intervalMs, 1000 * 2 ** attempt);
    const remaining = deadline - Date.now();
    return Math.max(0, Math.min(ramped, remaining));
  };

  while (Date.now() < deadline) {
    try {
      // Resolve DNS via Cloudflare/Google instead of system resolver to bypass
      // stale negative cache entries from prior test runs that destroyed/recreated domains.
      const ip = await resolveCheckIp(domain);
      if (!ip) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, sleepFor()));
        attempt++;
        continue;
      }

      // Use https.get with explicit servername to bypass system DNS and handle
      // TLS SNI correctly when connecting directly to the IP.
      const ok = await new Promise<boolean>((resolve) => {
        const req = https.get(
          {
            hostname: ip,
            port,
            path,
            headers: { Host: domain },
            servername: domain,
            // Verified, against the same trust store as dnsSafeFetch and
            // ssl_valid. The verify step waits here only once ssl_valid has
            // passed, so a certificate that is not trusted yet never spends
            // this wait's budget.
            rejectUnauthorized: true,
            timeout: REQUEST_TIMEOUT_MS,
          },
          (res) => {
            res.resume(); // drain body
            resolve(res.statusCode === 200);
          },
        );
        req.on('timeout', () => {
          req.destroy();
          resolve(false);
        });
        req.on('error', () => resolve(false));
      });

      if (ok) return true;
    } catch {
      // Service not yet reachable -- will retry.
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, sleepFor()));
    attempt++;
  }

  return false;
}
