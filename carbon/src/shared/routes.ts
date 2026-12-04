/**
 * Which client routes search engines may index. The server answers every
 * page with the SPA shell and picks the status per path: SEO manifest pages
 * (scripts/generate-seo.ts) get 200; PRIVATE_ROUTES get 200 with
 * `X-Robots-Tag: noindex`; anything else 404s. A new page in
 * src/client/App.tsx needs one or the other, or
 * tests/structural/route-indexing.test.ts fails. Patterns are exact paths,
 * or a prefix ending in `/*` matching itself and everything below.
 */
export const PRIVATE_ROUTES: readonly string[] = [
  // Auth flows (login and signup themselves are indexable landing pages)
  '/forgot-password',
  '/reset-password',
  '/mfa-verify',
  '/auth/callback',
  // Signed-in app
  '/onboarding',
  '/dashboard',
  '/ui-components',
  '/charts',
  '/settings/*',
  '/organizations/*',
  '/admin/*',
  // API reference viewer (robots.txt already disallows /api/)
  '/api/docs',
  // Work-in-progress homepage preview
  '/home-preview',
];

/** True when `path` matches any pattern in `patterns`. */
export function matchesRoute(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    if (!pattern.endsWith('/*')) return path === pattern;
    const base = pattern.slice(0, -2);
    return path === base || path.startsWith(`${base}/`);
  });
}
