/**
 * The prefix of every cookie the auth API sets (Better Auth's `cookiePrefix`).
 * On https it starts with `__Host-`: browsers take such a cookie only with
 * Secure, Path=/ and no Domain, so a sibling host under a shared parent
 * domain (`<project>.carbon8.run`) cannot plant one, and SameSite does not
 * help against a sibling, which is same-site. Plain http (local dev, a
 * deploy without a domain) cannot use the prefix, so the name is bare there.
 * The scheme is SITE_URL's, never the request's.
 */
export function authCookiePrefix(siteUrl: string): string {
  return siteUrl.startsWith('https:') ? '__Host-better-auth' : 'better-auth';
}

/** The session cookie's name: the one place it is spelled. */
export function sessionCookieName(siteUrl: string): string {
  return `${authCookiePrefix(siteUrl)}.session_token`;
}
