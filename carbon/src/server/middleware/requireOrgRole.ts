import { and, eq } from 'drizzle-orm';
import type { Context, Next } from 'hono';
import { withUserDb } from '../db/client';
import { memberships } from '../db/schema';
import { isUuid } from '../db/values';
import type { HonoVariables } from '../types';

/**
 * Middleware factory: gate an org-scoped billing route behind membership.
 * The target comes from `type` ('user' | 'organization') and
 * `organizationId`, in the query on GET and the JSON body on POST (Hono
 * caches the body, so handlers can re-parse it). The lookup runs under RLS
 * as the caller (`withUserDb`), never `adminDb`, so it cannot probe other
 * orgs. Fails closed: any `type` but exactly 'user' or 'organization' is a
 * 400, since handlers branching on `type === 'user'` would treat it as the
 * org path and skip this check. Route middleware, so no handler can skip it.
 */
export type BillingTargetType = 'user' | 'organization';

export function isBillingTargetType(value: unknown): value is BillingTargetType {
  return value === 'user' || value === 'organization';
}

export function requireOrgRole(roles: string[]) {
  return async (
    c: Context<{ Variables: HonoVariables }>,
    next: Next
  ): Promise<Response | undefined> => {
    const user = c.get('user');
    if (!user) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    let type: string | undefined;
    let organizationId: string | undefined;

    if (c.req.method === 'GET') {
      type = c.req.query('type') || 'user';
      organizationId = c.req.query('organizationId');
    } else {
      try {
        const body = (await c.req.json()) as {
          type?: string;
          organizationId?: string;
        };
        type = body?.type;
        organizationId = body?.organizationId;
      } catch {
        // Malformed JSON: let the handler's own validation return the 400 so
        // error handling stays in one place. No data is accessed here.
        await next();
        return;
      }
    }

    if (!isBillingTargetType(type)) {
      return c.json({ error: 'Invalid type' }, 400);
    }

    if (type === 'user') {
      await next();
      return;
    }

    if (!organizationId) {
      return c.json({ error: 'Organization ID is required for organization billing' }, 400);
    }

    // A malformed id can match no membership: deny without asking the db.
    const membership = isUuid(organizationId)
      ? await withUserDb(user.id, async (tx) => {
          const [row] = await tx
            .select({ role: memberships.role })
            .from(memberships)
            .where(
              and(eq(memberships.userId, user.id), eq(memberships.organizationId, organizationId))
            )
            .limit(1);
          return row ?? null;
        })
      : null;

    if (!membership?.role || !roles.includes(membership.role)) {
      return c.json({ error: 'You must be an admin to manage organization billing' }, 403);
    }

    await next();
  };
}
