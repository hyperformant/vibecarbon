import { and, eq } from 'drizzle-orm';
import { adminDb, pool } from '../db/client';
import { account, user } from '../db/schema';
import { isSuperAdmin } from '../lib/auth';
import { env } from '../lib/env';
import { logger } from '../lib/logger';
import type { BootstrapResult } from './admin-status';
import { auth } from './index';

export type { BootstrapResult } from './admin-status';

/**
 * Ensure the operator's super admin exists from ADMIN_EMAIL and
 * ADMIN_PASSWORD. Idempotent, runs at every startup:
 * - no account: create it as a verified super admin past onboarding;
 * - already super_admin: leave it (a changed ADMIN_PASSWORD resets
 *   nothing), unless it has no password (a create killed midway), then set
 *   ADMIN_PASSWORD;
 * - exists but not super_admin: promote ONLY if its password verifies
 *   against ADMIN_PASSWORD (open, unverified sign-up lets anyone register
 *   the address first); otherwise refuse, change nothing, log the fix.
 * Replicas serialize on a Postgres advisory lock (withAdminBootstrapLock)
 * because createUser is not one transaction; the unique-email fallback
 * below is a backstop.
 */
export async function bootstrapAdmin(
  opts: { email?: string; password?: string } = {
    email: env.ADMIN_EMAIL,
    password: env.ADMIN_PASSWORD,
  }
): Promise<BootstrapResult> {
  const email = opts.email?.trim().toLowerCase();
  const password = opts.password;
  if (!email || !password) return 'skipped';
  return withAdminBootstrapLock(() => bootstrapUnderLock(email, password));
}

/**
 * Stable key for the bootstrap's advisory lock (any bigint; this one is
 * unique to the admin bootstrap in this database).
 */
export const ADMIN_BOOTSTRAP_LOCK_KEY = '7264519330021875';

/**
 * Run `fn` holding a session advisory lock on a dedicated pool client, so
 * only one process bootstraps the admin at a time. The lock is released in
 * `finally`; if releasing fails, the client is discarded, which ends the
 * session and so drops the lock with it.
 */
export async function withAdminBootstrapLock<T>(fn: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('select pg_advisory_lock($1::bigint)', [ADMIN_BOOTSTRAP_LOCK_KEY]);
    try {
      return await fn();
    } finally {
      await client
        .query('select pg_advisory_unlock($1::bigint)', [ADMIN_BOOTSTRAP_LOCK_KEY])
        .catch((err: Error) => {
          broken = err;
        });
    }
  } catch (err) {
    broken ??= err instanceof Error ? err : new Error(String(err));
    throw err;
  } finally {
    client.release(broken);
  }
}

async function bootstrapUnderLock(email: string, password: string): Promise<BootstrapResult> {
  const findUser = async () => {
    const [found] = await adminDb
      .select({ id: user.id, role: user.role })
      .from(user)
      .where(eq(user.email, email));
    return found;
  };

  const ensureExisting = async (existing: {
    id: string;
    role: string | null;
  }): Promise<BootstrapResult> => {
    if (isSuperAdmin(existing)) {
      if (await hasPassword(existing.id)) return 'unchanged';
      // Under the bootstrap lock no other replica can be mid-create, so this
      // is a leftover: finish it rather than lock the operator out.
      await setPassword(existing.id, password);
      logger.warn(
        { email },
        `The super admin ${email} had no password (a bootstrap interrupted before the ` +
          'password was saved, or an account that only used social sign-in), so its ' +
          'password is now ADMIN_PASSWORD.'
      );
      return 'created';
    }
    if (!(await passwordMatches(existing.id, password))) {
      logger.error(
        { email },
        `An account with ADMIN_EMAIL (${email}) already exists, is not a super admin, and its ` +
          'password does not match ADMIN_PASSWORD, so it was NOT promoted. If that account is ' +
          "yours, sign in and set its password to ADMIN_PASSWORD, then restart. If it isn't, " +
          'delete it (or set ADMIN_EMAIL to an address you control) and restart.'
      );
      return 'refused';
    }
    await adminDb.update(user).set({ role: 'super_admin' }).where(eq(user.id, existing.id));
    return 'promoted';
  };

  const existing = await findUser();
  if (existing) return ensureExisting(existing);

  try {
    // Called without request headers, so the admin plugin allows it as a
    // server-side call. It hashes the password and writes the credential
    // account; no session is created and no email is sent.
    await auth.api.createUser({
      body: {
        email,
        password,
        name: 'Admin',
        role: 'super_admin',
        data: { emailVerified: true, onboardingCompleted: true },
      },
    });
    return 'created';
  } catch (err) {
    const raced = await findUser();
    if (raced) return ensureExisting(raced);
    throw err;
  }
}

async function credentialHash(userId: string): Promise<string | null> {
  const [credential] = await adminDb
    .select({ hash: account.password })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, 'credential')));
  return credential?.hash ?? null;
}

async function hasPassword(userId: string): Promise<boolean> {
  return (await credentialHash(userId)) !== null;
}

/**
 * Give a user a password the way Better Auth's own set-password route does:
 * fill in an existing credential account that has none, or link a new one.
 */
async function setPassword(userId: string, password: string): Promise<void> {
  const ctx = await auth.$context;
  const hash = await ctx.password.hash(password);
  const credential = await ctx.internalAdapter.findCredentialAccount(userId);
  if (credential) {
    await ctx.internalAdapter.updateAccount(credential.id, { password: hash });
    return;
  }
  await ctx.internalAdapter.linkAccount({
    userId,
    providerId: 'credential',
    accountId: userId,
    password: hash,
  });
}

/**
 * Whether the user's email + password credential verifies against
 * `password`, with Better Auth's own hasher (never a hand comparison).
 * False when the account has no password (OAuth or magic-link only).
 */
async function passwordMatches(userId: string, password: string): Promise<boolean> {
  const hash = await credentialHash(userId);
  if (!hash) return false;
  const ctx = await auth.$context;
  return ctx.password.verify({ hash, password });
}
