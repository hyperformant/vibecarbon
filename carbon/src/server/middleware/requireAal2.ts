import type { Context, Next } from 'hono';
import { isMfaGloballyEnabled } from '../lib/mfa-settings';
import type { HonoVariables } from '../types';

type Ctx = Context<{ Variables: HonoVariables }>;

/**
 * Shared aal2 decision: a Response to short-circuit with, or null to
 * proceed. aal2 means THIS session passed a second factor
 * (`session.twoFactorVerified`, written only by auth/assurance.ts; read
 * from the database per request). Order: no user 401; impersonation 403
 * impersonation_not_allowed; verified allow; MFA known off allow (unreadable
 * counts as on); else 403 mfa_required with `mfa_enrolled`: true means
 * step up from this session (POST /api/auth/two-factor/verify-totp or
 * /verify-backup-code), false means enroll (/two-factor/enable, then verify
 * its first code); then retry.
 */
export async function checkAal2(c: Ctx): Promise<Response | null> {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const session = c.get('session');
  if (session?.impersonatedBy) {
    return c.json(
      {
        error: 'impersonation_not_allowed',
        message: 'This is not available while impersonating a user.',
      },
      403
    );
  }

  if (session?.twoFactorVerified === true) {
    return null;
  }

  // false is the only "off": null (unreadable) is treated as on.
  if ((await isMfaGloballyEnabled()) === false) {
    return null;
  }

  const enrolled = user.twoFactorEnabled === true;
  return c.json(
    {
      error: 'mfa_required',
      current_aal: 'aal1',
      aal_required: 'aal2',
      mfa_enrolled: enrolled,
      message: enrolled
        ? 'Confirm a code from your authenticator app to continue.'
        : 'Set up two-factor authentication to continue.',
    },
    403
  );
}

/**
 * Hono middleware: gate a route behind aal2.
 *   v1Routes.delete('/me', requireAal2, handler)
 */
export async function requireAal2(c: Ctx, next: Next): Promise<Response | undefined> {
  const blocked = await checkAal2(c);
  if (blocked) return blocked;
  await next();
}

/**
 * Inline guard for conditional gating inside a handler (returns a Response to
 * return early with, or null to proceed):
 *   if (body.role === 'OWNER') { const b = await assertAal2(c); if (b) return b; }
 */
export function assertAal2(c: Ctx): Promise<Response | null> {
  return checkAal2(c);
}
