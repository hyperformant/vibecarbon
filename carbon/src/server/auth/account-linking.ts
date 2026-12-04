import { APIError } from 'better-auth/api';
import { and, eq, like, lte } from 'drizzle-orm';
import { adminDb } from '../db/client';
import { dbErrorForLog } from '../db/errors';
import { account, session, twoFactor, user, verification } from '../db/schema';
import { logger } from '../lib/logger';

/**
 * Account pre-hijacking defence for social sign-in. Sign-up is open and
 * emails are unverified without SMTP, so an attacker can register the
 * victim's address with a password before the victim links Google or
 * Microsoft onto it by email.
 *
 * auth/index.ts links implicitly only on a provider-verified email
 * (`trustedProviders: []`). This `account.create.before` hook then, in ONE
 * transaction, removes the password of an unverified user being linked,
 * ends all their sessions and marks the email verified. Fail closed: on
 * error it rolls back and rethrows, so no link and no session. A linked
 * unverified password user loses the password too (reset sets a new one).
 * Returns true when it removed a credential.
 */
export async function secureSocialLink(linked: {
  userId: string;
  providerId: string;
}): Promise<boolean> {
  if (linked.providerId === 'credential') return false;
  try {
    return await adminDb.transaction(async (tx) => {
      const [owner] = await tx
        .select({ email: user.email, emailVerified: user.emailVerified })
        .from(user)
        .where(eq(user.id, linked.userId))
        .for('update');
      if (!owner || owner.emailVerified) return false;

      const credentialOf = and(
        eq(account.userId, linked.userId),
        eq(account.providerId, 'credential')
      );
      const removed = await tx.delete(account).where(credentialOf).returning({ id: account.id });
      // A brand-new social user has no password; nothing to take over.
      if (removed.length === 0) return false;

      await tx.delete(session).where(eq(session.userId, linked.userId));
      // The password's owner may have enrolled TOTP too; a pending or later
      // second-factor step must not keep their factor on the account.
      await tx.delete(twoFactor).where(eq(twoFactor.userId, linked.userId));
      await tx
        .update(user)
        .set({ emailVerified: true, twoFactorEnabled: false })
        .where(eq(user.id, linked.userId));
      logger.warn(
        { userId: linked.userId, email: owner.email, provider: linked.providerId },
        'Social sign-in claimed an unverified email: removed its password and ended its sessions'
      );
      return true;
    });
  } catch (err) {
    logger.error(
      { err: dbErrorForLog(err), userId: linked.userId, provider: linked.providerId },
      'Could not secure a social sign-in onto an existing account; refusing the link'
    );
    throw new Error('Social account link refused: pre-link cleanup failed');
  }
}

/**
 * Closes the race with the cleanup above: a session issued on the strength
 * of a password (or of a session the password created) may commit after the
 * cleanup deleted that password. After each such session, check its basis
 * still exists; if not, delete the session and fail the request.
 *
 * This relies on session.user_id being a foreign key to "user" (an insert
 * takes KEY SHARE on the user row) and the cleanup holding that row FOR
 * UPDATE: dropping either reopens the race. Better Auth does not record how
 * a session was authenticated, so this keys on the endpoint path;
 * tests/structural/auth-session-paths.test.ts fails on any new session path.
 * Runs as the `session.create.after` hook; the throw ends the request
 * before its cookie is set.
 */

/** Sessions issued because the password was just checked: the password must survive. */
export const PASSWORD_SESSION_PATHS: ReadonlySet<string> = new Set([
  '/sign-in/email', // password sign-in
  '/sign-up/email', // sign-up with a password, auto sign-in
  '/change-password', // re-issues the session (revokeOtherSessions)
]);

/**
 * Sessions the second-factor endpoints issue. With a current session
 * (confirming an enrollment, enabling or disabling 2FA) the new session
 * replaces it, so that session must still exist: the cleanup deletes every
 * session of the user. Without one (finishing a password sign-in that owed
 * a second factor) the session rests on the password, which must survive.
 * Keying the first case on the session, not the password, is what lets a
 * social-only account (no password; `allowPasswordless`) manage 2FA.
 */
export const SECOND_FACTOR_SESSION_PATHS: ReadonlySet<string> = new Set([
  '/two-factor/verify-totp',
  '/two-factor/verify-otp',
  '/two-factor/verify-backup-code',
  '/two-factor/enable',
  '/two-factor/disable',
]);

/**
 * Sessions a mailed link issues because it proved the address. Before it
 * creates one, Better Auth's magic-link verify runs its unproven-account
 * cleanup (dist/db/revoke-unproven-account-access.mjs): every account link
 * and session of a never-verified account goes, then the email is marked
 * verified. So by the time this session exists the account must be
 * verified. One that is not means the cleanup was skipped, which Better
 * Auth does when another request holds its cleanup lock for more than 2 s
 * (a process killed mid-cleanup leaves the lock behind; see
 * clearExpiredCleanupLock). The attacker's password would then survive
 * beside the owner's new session, so the session goes and the owner is
 * asked for a new link, which runs the cleanup.
 */
export const EMAIL_PROOF_SESSION_PATHS: ReadonlySet<string> = new Set(['/magic-link/verify']);

async function hasPassword(userId: string): Promise<boolean> {
  const [credential] = await adminDb
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, 'credential')));
  return Boolean(credential);
}

async function sessionExists(sessionId: string, userId: string): Promise<boolean> {
  const [row] = await adminDb
    .select({ id: session.id })
    .from(session)
    .where(and(eq(session.id, sessionId), eq(session.userId, userId)));
  return Boolean(row);
}

async function emailVerified(userId: string): Promise<boolean> {
  const [row] = await adminDb
    .select({ emailVerified: user.emailVerified })
    .from(user)
    .where(eq(user.id, userId));
  return row?.emailVerified === true;
}

export async function rejectOrphanedPasswordSession(
  created: { id: string; userId: string },
  path: string | undefined,
  sourceSessionId?: string | null
): Promise<void> {
  if (!path) return;
  if (EMAIL_PROOF_SESSION_PATHS.has(path)) {
    if (await emailVerified(created.userId)) return;
    await adminDb.delete(session).where(eq(session.id, created.id));
    logger.warn(
      { userId: created.userId, path },
      'Magic-link session on an address still unverified (the unproven-account cleanup was skipped): session deleted'
    );
    // Only the mailbox's owner holds the link, so the answer can say what
    // to do: a new link runs the cleanup.
    throw new APIError('UNAUTHORIZED', {
      code: 'MAGIC_LINK_RETRY',
      message: 'Sign-in could not be completed. Please request a new sign-in link.',
    });
  }
  let stands: boolean;
  if (PASSWORD_SESSION_PATHS.has(path)) {
    stands = await hasPassword(created.userId);
  } else if (SECOND_FACTOR_SESSION_PATHS.has(path)) {
    stands = sourceSessionId
      ? await sessionExists(sourceSessionId, created.userId)
      : await hasPassword(created.userId);
  } else {
    return;
  }
  if (stands) return;
  await adminDb.delete(session).where(eq(session.id, created.id));
  logger.warn(
    { userId: created.userId, path },
    'Session issued after the password or session it rested on was removed: session deleted'
  );
  // The same answer as a wrong password, so the race reveals nothing.
  throw new APIError('UNAUTHORIZED', {
    code: 'INVALID_EMAIL_OR_PASSWORD',
    message: 'Invalid email or password',
  });
}

/**
 * The password (credential account) cannot be unlinked: the database-level
 * half of that rule, as the `account.delete.before` hook. The endpoint
 * guard in auth/assurance.ts refuses it first; this one holds even if a
 * Better Auth upgrade changes how /unlink-account picks the account.
 *
 * Keyed on the endpoint path, so only unlinking is refused. Other deletes
 * are untouched: Better Auth's magic-link cleanup of an unverified account
 * (/magic-link/verify), user removal (its own paths), and our own cleanups
 * (secureSocialLink, bootstrap), which delete through adminDb directly and
 * never run Better Auth's hooks.
 */
export function refuseCredentialUnlinkRow(
  deleting: { providerId?: string | null },
  path: string | undefined
): void {
  if (path === '/unlink-account' && deleting.providerId === 'credential') {
    throw new APIError('FORBIDDEN', {
      code: 'PASSWORD_UNLINK_NOT_ALLOWED',
      message: 'Your password cannot be removed. Change or reset it instead.',
    });
  }
}

/**
 * The magic-link side of the pre-hijacking defence. Better Auth's
 * magic-link verify removes an unverified account's links and sessions but
 * leaves its second factor, so an attacker's pre-enrolled authenticator
 * would lock the owner out of aal2. This removes the factor and its
 * trusted devices and turns 2FA off, after clearing an expired cleanup lock
 * (clearExpiredCleanupLock) so Better Auth never skips its own cleanup.
 *
 * Fail closed and retryable: it runs from a before hook on
 * /magic-link/verify (auth/assurance.ts), before the link is used up or the
 * email verified, so a failure refuses the link and the retry redoes it.
 * auth/index.ts's `user.update.after` runs it again, best effort, for a
 * factor enrolled in between. It and secureSocialLink only delete rows.
 */
export async function dropUnprovenSecondFactor(email: string): Promise<void> {
  const [owner] = await adminDb
    .select({ id: user.id, emailVerified: user.emailVerified })
    .from(user)
    .where(eq(user.email, email.toLowerCase()));
  if (!owner || owner.emailVerified) return;
  await clearExpiredCleanupLock(owner.id);
  await removeSecondFactor(owner.id, 'Magic link for an unverified address');
}

/**
 * The verification row Better Auth's magic-link cleanup locks an account
 * with (dist/db/revoke-unproven-account-access.mjs, cleanupLockIdentifier;
 * tests/structural/auth-session-paths.test.ts holds the installed copy to
 * this name).
 */
function cleanupLockIdentifier(userId: string): string {
  return `revoke-unproven-account-access:${userId}`;
}

/**
 * Delete the cleanup lock of an unverified account when it has expired, as
 * the magic link is about to be used.
 *
 * Better Auth takes the lock for 5 s before its unproven-account cleanup and
 * removes it when done. A process killed in between leaves it, and from
 * 1.7.28 expired rows are swept at most once a minute, so for up to a
 * minute the next magic link finds the lock taken, waits 2 s and signs the
 * owner in WITHOUT the cleanup: the attacker's password stays. With the
 * expired lock gone first, that link takes the lock and cleans up. A lock
 * still inside its 5 s is left alone (a cleanup may be running); if it was
 * a dead process's, rejectOrphanedPasswordSession refuses the session that
 * skipped the cleanup and the owner's next link runs it.
 */
async function clearExpiredCleanupLock(userId: string): Promise<void> {
  const removed = await adminDb
    .delete(verification)
    .where(
      and(
        eq(verification.identifier, cleanupLockIdentifier(userId)),
        lte(verification.expiresAt, new Date())
      )
    )
    .returning({ id: verification.id });
  if (removed.length) {
    logger.warn({ userId }, 'Magic link found an expired cleanup lock: removed it');
  }
}

/** The after-update sweep (see dropUnprovenSecondFactor). */
export async function sweepUnprovenSecondFactor(
  updated: { id: string; emailVerified?: boolean | null },
  path: string | undefined
): Promise<void> {
  if (path !== '/magic-link/verify' || !updated.emailVerified) return;
  await removeSecondFactor(updated.id, 'Magic link proved an unverified address');
}

async function removeSecondFactor(userId: string, why: string): Promise<void> {
  try {
    await adminDb.transaction(async (tx) => {
      const removed = await tx
        .delete(twoFactor)
        .where(eq(twoFactor.userId, userId))
        .returning({ id: twoFactor.id });
      // Trusted-device records: Better Auth stores them in verification
      // with identifier `trust-device-<random>` and the user id as value.
      await tx
        .delete(verification)
        .where(
          and(like(verification.identifier, 'trust-device-%'), eq(verification.value, userId))
        );
      await tx.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, userId));
      if (removed.length) {
        logger.warn({ userId }, `${why}: removed a second factor nobody had proved`);
      }
    });
  } catch (err) {
    logger.error(
      { err: dbErrorForLog(err), userId },
      'Could not remove an unproven second factor; refusing the magic link'
    );
    throw new Error('Magic link refused: second-factor cleanup failed');
  }
}
