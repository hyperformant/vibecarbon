/**
 * The per-environment client settings reach the page at request time.
 *
 * One app image serves every environment; the server fills the public origin
 * in from its own SITE_URL when it serves a page or a file that names it
 * (carbon/src/server/lib/client-settings.ts, docs/history.md 2026-12-02).
 * This reads what a crawler reads on the deployed domain: `/` names the
 * environment's own origin in og:url, the sitemap and robots.txt name it,
 * and none of the three serves a token the build left. The same in every
 * mode and provider.
 *
 * Never throws.
 */

import type { VerificationResult } from '../scenarios/types.js';
import { dnsSafeFetch } from './health.js';

export const CLIENT_SETTINGS_CHECK_NAME = 'client_settings_origin';

const TOKENS = ['%SITE_URL%', '%ANALYTICS%'];
const TIMEOUT_MS = 10_000;
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 5_000;

export interface ClientSettingsPages {
  home: string;
  sitemap: string;
  robots: string;
}

/** What the served pages get wrong for `origin`; empty when nothing. Pure. */
export function clientSettingsProblems(origin: string, pages: ClientSettingsPages): string[] {
  const problems: string[] = [];
  const ogUrl = /<meta property="og:url" content="([^"]*)"/.exec(pages.home)?.[1];
  if (ogUrl !== origin) {
    problems.push(`/ has og:url ${ogUrl === undefined ? 'missing' : `"${ogUrl}"`}, not ${origin}`);
  }
  const locs = [...pages.sitemap.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
  if (locs.length === 0) problems.push('/sitemap.xml has no <loc>');
  const foreign = locs.find((loc) => loc !== origin && !loc.startsWith(`${origin}/`));
  if (foreign !== undefined) problems.push(`/sitemap.xml names ${foreign}, not ${origin}`);
  if (!pages.robots.includes(`Sitemap: ${origin}/sitemap.xml`)) {
    problems.push(`/robots.txt does not name ${origin}/sitemap.xml`);
  }
  for (const [path, body] of Object.entries({
    '/': pages.home,
    '/sitemap.xml': pages.sitemap,
    '/robots.txt': pages.robots,
  })) {
    for (const token of TOKENS) {
      if (body.includes(token)) problems.push(`${path} serves ${token} unfilled`);
    }
  }
  return problems;
}

/**
 * GET `/`, `/sitemap.xml` and `/robots.txt` on `domain` and judge them with
 * clientSettingsProblems. A path that never answers 200 fails the check: its
 * content is what the verdict rests on. Every scenario deploys on a domain
 * (ScenarioConfig.domain); without one there is no origin to check, which
 * is reported as a skip, never a pass.
 */
export async function checkClientSettings(
  domain: string,
  deps: {
    fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<VerificationResult> {
  const checkName = CLIENT_SETTINGS_CHECK_NAME;
  const fetcher = deps.fetcher ?? dnsSafeFetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = Date.now();
  if (!domain) {
    return {
      checkName,
      status: 'skip',
      errorMessage: 'no domain, so no public origin to check',
    };
  }
  const origin = `https://${domain}`;

  // The body, or why there is none. 404, 502 and 503 can be transient while
  // the app boots behind the proxy, as in app-api.ts.
  const read = async (path: string): Promise<{ body: string } | { error: string }> => {
    let error = '';
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const res = await fetcher(`${origin}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
        const text = await res.text();
        if (res.status === 200) return { body: text };
        error = `GET ${path} answered HTTP ${res.status}`;
        if (![404, 502, 503].includes(res.status)) break;
      } catch (err) {
        error = `GET ${path} failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (attempt < MAX_RETRIES) await sleep(RETRY_DELAY_MS);
    }
    return { error };
  };

  const [home, sitemap, robots] = await Promise.all(['/', '/sitemap.xml', '/robots.txt'].map(read));
  const unread = [home, sitemap, robots].flatMap((r) => ('error' in r ? [r.error] : []));
  const problems =
    unread.length > 0
      ? unread
      : clientSettingsProblems(origin, {
          home: (home as { body: string }).body,
          sitemap: (sitemap as { body: string }).body,
          robots: (robots as { body: string }).body,
        });
  return {
    checkName,
    status: problems.length === 0 ? 'pass' : 'fail',
    responseTimeMs: Date.now() - start,
    ...(problems.length > 0 ? { errorMessage: problems.join('; ') } : {}),
    details: { origin },
  };
}
