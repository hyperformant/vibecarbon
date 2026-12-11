import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { totpCode } from '../_helpers/totp';
import { CookieJar, connectTestDb, dbTestsEnabled } from './_helpers';

/**
 * The auth API on an https SITE_URL, against a real database: every cookie
 * it sets is `__Host-` (Secure, Path=/, no Domain), so a sibling host under
 * a shared parent domain cannot plant a session; the old `__Secure-` name
 * is not a session. Runs before the imports below read SITE_URL.
 */
const ORIGIN = vi.hoisted(() => {
  process.env.SITE_URL = 'https://app.test';
  return 'https://app.test';
});

vi.mock('@server/auth/email', () => ({
  sendAuthEmail: async () => undefined,
  magicLinkAvailable: () => false,
}));

const { auth } = await import('@server/auth');
const { csrfProtection } = await import('@server/middleware/csrf');
const { sessionMiddleware } = await import('@server/middleware/session');
const { sessionCookieName } = await import('../../src/shared/session-cookie');

const PASSWORD = 'correct-horse-battery';
const SESSION = sessionCookieName(ORIGIN);

function buildApp() {
  const app = new Hono<{ Variables: import('@server/types').HonoVariables }>();
  app.use('/api/*', csrfProtection());
  app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw));
  app.use('/api/*', sessionMiddleware);
  app.get('/api/v1/whoami', (c) => {
    const user = c.get('user');
    return user ? c.json({ email: user.email }) : c.json({ error: 'Unauthorized' }, 401);
  });
  return app;
}

/** Fails unless a browser would store `line` as a __Host- cookie. */
function expectHostCookie(line: string) {
  const [pair, ...attrs] = line.split(';').map((s) => s.trim());
  const names = attrs.map((a) => a.split('=')[0].toLowerCase());
  expect(pair, line).toMatch(/^__Host-better-auth\./);
  expect(names, line).toContain('secure');
  expect(attrs, line).toContain('Path=/');
  expect(names, line).not.toContain('domain');
  expect(names, line).toContain('httponly');
}

describe.skipIf(!dbTestsEnabled)('auth cookies on https (real database)', () => {
  let db: pg.Client;
  const app = buildApp();
  const email = `host-cookie-${randomUUID()}@example.test`;
  const seen: string[] = [];

  const call = async (path: string, jar?: CookieJar, body?: unknown, cookie?: string) => {
    const res = await app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        origin: ORIGIN,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...((cookie ?? jar?.header) ? { cookie: cookie ?? jar?.header } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    seen.push(...res.headers.getSetCookie());
    return jar ? jar.take(res) : res;
  };

  beforeAll(async () => {
    db = await connectTestDb();
  });

  afterAll(async () => {
    await db.query('delete from public."user" where email = $1', [email]);
    await db.end();
  });

  it('sign-up and sign-in set __Host- cookies, and that cookie alone is the session', async () => {
    const jar = new CookieJar();
    expect((await call('/api/auth/sign-up/email', jar, { email, password: PASSWORD, name: 'H' })).status).toBe(200);
    const signIn = await call('/api/auth/sign-in/email', new CookieJar(), { email, password: PASSWORD });
    const lines = signIn.headers.getSetCookie();
    expect(lines.some((l) => l.startsWith(`${SESSION}=`))).toBe(true);
    for (const line of lines) expectHostCookie(line);

    const token = new CookieJar();
    token.take(signIn);
    const only = token.only(SESSION);
    const session = await call('/api/auth/get-session', undefined, undefined, only);
    expect(((await session.json()) as { user?: { email: string } }).user?.email).toBe(email);
    expect((await call('/api/v1/whoami', undefined, undefined, only)).status).toBe(200);

    // The pre-change name with a valid signed token is not a session.
    const old = only.replace(`${SESSION}=`, '__Secure-better-auth.session_token=');
    expect(await (await call('/api/auth/get-session', undefined, undefined, old)).json()).toBeNull();
    expect((await call('/api/v1/whoami', undefined, undefined, old)).status).toBe(401);

    const out = await call('/api/auth/sign-out', undefined, {}, only);
    expect(out.status).toBe(200);
    const cleared = out.headers.getSetCookie();
    expect(cleared.some((l) => l.startsWith(`${SESSION}=;`) && /Max-Age=0/.test(l))).toBe(true);
    for (const line of cleared) expectHostCookie(line);
    expect((await call('/api/v1/whoami', undefined, undefined, only)).status).toBe(401);
  });

  it('the two-factor challenge and trusted-device cookies are __Host- too', async () => {
    const jar = new CookieJar();
    await call('/api/auth/sign-in/email', jar, { email, password: PASSWORD });
    const enable = await call('/api/auth/two-factor/enable', jar, { password: PASSWORD });
    const { totpURI } = (await enable.json()) as { totpURI: string };
    expect((await call('/api/auth/two-factor/verify-totp', jar, { code: totpCode(totpURI) })).status).toBe(200);

    const challenged = new CookieJar();
    const signIn = await call('/api/auth/sign-in/email', challenged, { email, password: PASSWORD });
    expect(signIn.headers.getSetCookie().some((l) => l.startsWith('__Host-better-auth.two_factor='))).toBe(true);
    // The code from the step before may be the same one; the next period's is accepted too.
    const verify = await call('/api/auth/two-factor/verify-totp', challenged, {
      code: totpCode(totpURI, Date.now() + 30_000),
      trustDevice: true,
    });
    expect(verify.status).toBe(200);
    expect(verify.headers.getSetCookie().some((l) => l.startsWith('__Host-better-auth.trust_device='))).toBe(true);
    expect((await call('/api/v1/whoami', challenged)).status).toBe(200);
  });

  it('every Set-Cookie the flows above produced is one a browser keeps as __Host-', () => {
    expect(seen.length).toBeGreaterThan(5);
    for (const line of seen) expectHostCookie(line);
  });
});
