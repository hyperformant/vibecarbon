import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { sessionCookieName } from '../../src/shared/session-cookie';
import { mockEnv } from '../_helpers/env';

const ROOT = join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf-8');

describe('Session cookies: on https every auth cookie is __Host-', () => {
  // Projects share a parent domain (<project>.carbon8.run) that is not a
  // public suffix, so a sibling host can set cookies with Domain=<parent>
  // and is same-site. Browsers refuse a __Host- cookie that has a Domain or
  // a Path other than /, so a sibling cannot plant a session of its own.
  const DIST = join(ROOT, 'node_modules', 'better-auth', 'dist');

  async function configured(siteUrl: string) {
    vi.resetModules();
    const restore = mockEnv({
      SITE_URL: siteUrl,
      NODE_ENV: 'test',
      DEV_PORT_OFFSET: '0',
      DB_HOST: 'localhost',
      DB_PASSWORD: 'unused-no-connection-is-made',
      BETTER_AUTH_SECRET: 'structural-test-secret-at-least-32-characters',
    });
    try {
      const { auth } = await import('../../src/server/auth');
      return { ctx: await auth.$context, plugins: auth.options.plugins };
    } finally {
      restore();
    }
  }

  it('the session cookie and every cookie made through the getter is __Host-, Secure, Path=/, no Domain', async () => {
    const { ctx } = await configured('https://app.example.test');
    const made = [
      ...Object.values(ctx.authCookies),
      // A name no code uses yet: any plugin cookie made through the getter gets the prefix too.
      ctx.createAuthCookie('any_future_plugin_cookie'),
    ];
    expect(ctx.authCookies.sessionToken.name).toBe(sessionCookieName('https://app.example.test'));
    for (const { name, attributes } of made) {
      expect(name, name).toMatch(/^__Host-/);
      expect(attributes.secure, name).toBe(true);
      expect(attributes.path, name).toBe('/');
      expect(attributes.domain, name).toBeUndefined();
      expect(attributes.httpOnly, name).toBe(true);
    }
  });

  it('on plain http the names stay bare and the cookies are not Secure', async () => {
    const { ctx } = await configured('http://localhost:5173');
    expect(ctx.authCookies.sessionToken.name).toBe('better-auth.session_token');
    for (const { name, attributes } of Object.values(ctx.authCookies)) {
      expect(name).toMatch(/^better-auth\./);
      expect(attributes.secure, name).toBe(false);
      expect(attributes.domain, name).toBeUndefined();
    }
  });

  it('no enabled Better Auth code sets a cookie by a name that skips the getter', async () => {
    // A cookie set by a raw name (multi-session, last-login-method) would not
    // carry the prefix, so each enabled plugin is either Better Auth's, and
    // scanned, or ours under src/server/auth.
    const { plugins } = await configured('https://app.example.test');
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? dir === DIST && e.name === 'plugins'
            ? []
            : files(join(dir, e.name))
          : e.name.endsWith('.mjs')
            ? [join(dir, e.name)]
            : []
      );
    const scanned = files(DIST);
    const ours = readdirSync(join(ROOT, 'src/server/auth'))
      .map((f) => read(`src/server/auth/${f}`))
      .join('\n');
    for (const { id } of plugins ?? []) {
      const dir = join(DIST, 'plugins', id);
      if (existsSync(dir)) scanned.push(...files(dir));
      else expect(ours, `plugin ${id} is neither Better Auth's nor ours`).toContain(`id: '${id}'`);
    }
    expect(ours).not.toMatch(/\.set(Signed)?Cookie\(/);
    const raw = scanned.flatMap((file) =>
      [...readFileSync(file, 'utf-8').matchAll(/\.set(?:Signed)?Cookie\(\s*([^,]+),/g)]
        .filter((m) => !/\.name$/.test(m[1].trim()))
        .map((m) => `${file.slice(DIST.length + 1)}: ${m[0]}`)
    );
    expect(raw).toEqual([]);
    expect(scanned.length).toBeGreaterThan(50);
  });
});
