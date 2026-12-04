import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware, isAPIError } from 'better-auth/api';

/**
 * Keep the session token out of every /api/auth JSON body. Better Auth
 * returns it (sign-in, get-session, list-sessions and more) for bearer
 * clients; this app has none, so the HttpOnly cookie is the only carrier and
 * page script (XSS included) never sees a replayable token. Server-side
 * `auth.api` calls are untouched. Registered LAST so its after hook sees
 * every plugin's body; Set-Cookie headers stay. Trade-off: the browser
 * cannot `/revoke-session` by token (sign-out and the revoke-all paths work).
 */

/** A copy of `value` with every `token` key removed, at any depth. */
export function withoutTokens(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTokens);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (key === 'token') continue;
      out[key] = withoutTokens(v);
    }
    return out;
  }
  return value;
}

function hasToken(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasToken);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.entries(value).some(([key, v]) => key === 'token' || hasToken(v));
  }
  return false;
}

export const stripSessionToken = () =>
  ({
    id: 'strip-session-token',
    hooks: {
      after: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            // Only HTTP responses. Server-side auth.api calls (the session
            // middleware, bootstrap) keep the full objects.
            if (!ctx.request) return;
            const returned = ctx.context.returned;
            if (
              returned === null ||
              typeof returned !== 'object' ||
              returned instanceof Response ||
              isAPIError(returned) ||
              !hasToken(returned)
            ) {
              return;
            }
            return ctx.json(withoutTokens(returned) as Record<string, unknown>);
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
