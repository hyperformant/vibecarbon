/**
 * The name of the ForwardAuth cookie, the one credential verify-role accepts.
 * On https it carries the `__Host-` prefix: browsers take it only with Secure,
 * Path=/ and no Domain, so a site sharing a parent domain cannot plant one.
 * Plain http (local dev) cannot use the prefix, so the name is bare there.
 * The scheme is SITE_URL's, never the request's.
 */
export function forwardAuthCookieName(siteUrl: string): string {
  return siteUrl.startsWith('https:') ? '__Host-vc-admin-token' : 'vc-admin-token';
}
