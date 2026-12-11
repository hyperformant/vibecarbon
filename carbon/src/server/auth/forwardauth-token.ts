import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, inArray, like, lte, sql } from 'drizzle-orm';
import { adminDb } from '../db/client';
import { session as sessionTable, user as userTable, verification } from '../db/schema';

/**
 * The ForwardAuth credential (`__Host-vc-admin-token` on https): a
 * dedicated, short-lived token, never the session token.
 *
 * The cookie is host-only, so the browser sends it with every request to the
 * app's origin, the admin paths included. Traefik passes the whole Cookie
 * header on to the panel behind a path, so a panel receives this token AND
 * the app's session cookie: a panel must be trusted as much as the app
 * (docs/decisions/2026-12-10-every-mode-serves-the-admin-panels-at-the-same-paths.md).
 * The token alone is worth little: 32 random bytes that only verify-role
 * accepts, live 1 hour, and die with the session they were minted from
 * (sign-out, revocation, ban). It is useless against the app's own API.
 *
 * Storage: a row in Better Auth's `verification` table, identifier
 * `forwardauth:<sha256 of the token>`, value = the bound session id,
 * expires_at = mint + 1 h. Only the hash is stored, so a database read
 * does not yield a usable token. That table is already server-only (RLS on,
 * no request-role privileges), has exactly the shape needed (identifier,
 * value, expiry), and Better Auth only ever looks rows up by its own
 * identifiers, so the `forwardauth:` prefix cannot collide. A new table
 * would add a migration and a policy for the same three columns.
 */

export const FORWARDAUTH_TTL_SECONDS = 3600;
const PREFIX = 'forwardauth:';

function identifierFor(rawToken: string): string {
  return `${PREFIX}${createHash('sha256').update(rawToken).digest('hex')}`;
}

/** How many live tokens a session keeps (see mintForwardAuthToken). */
const KEEP_PER_SESSION = 2;

/**
 * Mint a token bound to `sessionId` and return it raw (for the cookie only;
 * never log it). The session keeps its newest two tokens and loses older
 * ones; expired ForwardAuth rows are swept.
 *
 * Why two, not one: two mints can overlap (a page load and a sign-in step
 * both refresh the cookie), and their responses can arrive in either order.
 * If each mint deleted every sibling, the cookie could end up holding the
 * token the later commit deleted. With the newest two kept, whichever
 * response lands last still names a live token; a third mint drops the
 * oldest. Two concurrent mints never delete each other: each one's cleanup
 * only sees rows already committed plus its own. Three at once can: the
 * last to commit may carry the oldest created_at (it is the transaction's
 * start time) and delete its own row, so its cookie names a dead token.
 * verify-role then bounces once, and the next mint heals it.
 */
export async function mintForwardAuthToken(sessionId: string): Promise<string> {
  const raw = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + FORWARDAUTH_TTL_SECONDS * 1000);
  await adminDb.transaction(async (tx) => {
    await tx
      .delete(verification)
      .where(
        and(like(verification.identifier, `${PREFIX}%`), lte(verification.expiresAt, new Date()))
      );
    await tx
      .insert(verification)
      .values({ identifier: identifierFor(raw), value: sessionId, expiresAt });
    await tx.execute(sql`
      delete from ${verification}
       where identifier like ${`${PREFIX}%`}
         and value = ${sessionId}
         and id not in (
           select id from ${verification}
            where identifier like ${`${PREFIX}%`} and value = ${sessionId}
            order by created_at desc, expires_at desc
            limit ${KEEP_PER_SESSION})`);
  });
  return raw;
}

/**
 * Forget every ForwardAuth token of a session (DELETE
 * /api/v1/admin/forwardauth-cookie, which every sign-out calls first). A
 * session can hold two live tokens (see mintForwardAuthToken), so removing
 * only the cookie's own would leave its sibling valid for up to an hour.
 * The session is the one the cookie's token is bound to (expired or not),
 * and/or the caller's own session, so either is enough.
 */
export async function revokeForwardAuthTokens({
  rawToken,
  sessionId,
}: {
  rawToken?: string | null;
  sessionId?: string | null;
}): Promise<void> {
  const sessionIds = new Set<string>();
  if (sessionId) sessionIds.add(sessionId);
  await adminDb.transaction(async (tx) => {
    if (rawToken) {
      const [row] = await tx
        .select({ value: verification.value })
        .from(verification)
        .where(eq(verification.identifier, identifierFor(rawToken)))
        .limit(1);
      if (row) sessionIds.add(row.value);
      // The cookie's own row goes even if it names no known session.
      await tx.delete(verification).where(eq(verification.identifier, identifierFor(rawToken)));
    }
    if (sessionIds.size === 0) return;
    await tx
      .delete(verification)
      .where(
        and(
          like(verification.identifier, `${PREFIX}%`),
          inArray(verification.value, [...sessionIds])
        )
      );
  });
}

export type ForwardAuthIdentity = {
  user: {
    id: string;
    email: string;
    role: string | null;
    banned: boolean | null;
    banExpires: Date | null;
  };
  session: { id: string; twoFactorVerified: boolean };
};

/**
 * The identity behind a token, read from the database every time: the token
 * row must exist and be unexpired, and its session must still exist and be
 * unexpired. Null otherwise. Role, ban and assurance checks are the
 * caller's (verify-role).
 */
export async function resolveForwardAuthToken(
  rawToken: string
): Promise<ForwardAuthIdentity | null> {
  const now = new Date();
  const [row] = await adminDb
    .select({
      sessionId: sessionTable.id,
      twoFactorVerified: sessionTable.twoFactorVerified,
      userId: userTable.id,
      email: userTable.email,
      role: userTable.role,
      banned: userTable.banned,
      banExpires: userTable.banExpires,
    })
    .from(verification)
    // value is text (the table is shared with Better Auth); session.id is uuid.
    .innerJoin(sessionTable, sql`${sessionTable.id}::text = ${verification.value}`)
    .innerJoin(userTable, eq(userTable.id, sessionTable.userId))
    .where(
      and(
        eq(verification.identifier, identifierFor(rawToken)),
        gt(verification.expiresAt, now),
        gt(sessionTable.expiresAt, now)
      )
    )
    .limit(1);
  if (!row) return null;
  return {
    user: {
      id: row.userId,
      email: row.email,
      role: row.role,
      banned: row.banned,
      banExpires: row.banExpires,
    },
    session: { id: row.sessionId, twoFactorVerified: row.twoFactorVerified },
  };
}
