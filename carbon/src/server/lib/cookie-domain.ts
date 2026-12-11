import { isIP } from 'node:net';

/**
 * Scope of the ForwardAuth cookie, derived from SITE_URL: the app's own host
 * and the names below it, which is where compose mode serves the admin tools
 * (grafana.<host>).
 *
 * SECURITY: never a parent of the host. A parent can be a suffix that other
 * people's sites share (example.co.uk, or a hosted name such as
 * my-app.carbon8.run), and a cookie scoped there is sent to all of them.
 * Nothing here guesses where a registrable domain starts.
 *
 * localhost, an IP address and an unparseable URL are host-only: a browser
 * refuses a Domain attribute for them.
 */
export function adminCookieDomain(siteUrl: string): string | undefined {
  try {
    const { hostname } = new URL(siteUrl);
    if (hostname === 'localhost' || hostname.endsWith('.localhost')) return undefined;
    if (!hostname.includes('.') || isIP(hostname.replace(/^\[|\]$/g, ''))) return undefined;
    return `.${hostname}`;
  } catch {
    return undefined;
  }
}
