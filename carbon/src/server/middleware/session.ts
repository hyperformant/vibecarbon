import { createMiddleware } from 'hono/factory';
import { auth } from '../auth';
import type { HonoVariables } from '../types';

/**
 * Resolve the caller's session from the auth cookie into `user` and
 * `session` (assurance: `session.twoFactorVerified`, see requireAal2.ts).
 * Routes return 401 when `c.get('user')` is null. Every lookup reads the
 * database, never the session-cache cookie, which would keep a revoked
 * session, banned user, demoted admin or stale aal valid until it expires;
 * the cost is one indexed read per API request. Health probes skip it.
 */
/** A banned user (ban not expired) is signed out; defence in depth. */
function isBanned(user: { banned?: boolean | null; banExpires?: Date | null }): boolean {
  if (!user.banned) return false;
  return !user.banExpires || new Date(user.banExpires).getTime() > Date.now();
}

export const sessionMiddleware = createMiddleware<{ Variables: HonoVariables }>(async (c, next) => {
  if (c.req.path === '/api/health' || c.req.path === '/api/health/ready') {
    c.set('user', null);
    c.set('session', null);
    await next();
    return;
  }

  const data = await auth.api.getSession({
    headers: c.req.raw.headers,
    query: { disableCookieCache: true },
  });
  if (data && !isBanned(data.user)) {
    c.set('user', data.user);
    c.set('session', data.session);
  } else {
    c.set('user', null);
    c.set('session', null);
  }
  await next();
});
