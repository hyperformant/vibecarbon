import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Defaults, envBool and the required vars are tested against the real module
// in carbon/tests/unit/server/env-{auth,bool,db}.test.ts.

// env.ts validates process.env at import time and exits on failure, so every
// case supplies the required vars and varies only the ones it is about.
const REQUIRED = {
  BETTER_AUTH_SECRET: 'test-auth-secret-at-least-32-characters-long',
  SITE_URL: 'http://app.test',
  DB_HOST: 'db.test',
  DB_PASSWORD: 'pw',
  NODE_ENV: 'test',
};
const TOUCHED = [
  ...Object.keys(REQUIRED),
  'DB_PORT',
  'DATABASE_URL',
  'SMTP_ADMIN_EMAIL',
  'SMTP_PORT',
  'REDIS_URL',
  'GOOGLE_ENABLED',
  'MICROSOFT_ENABLED',
  'MAGIC_LINK_ENABLED',
];
const saved: Record<string, string | undefined> = {};

async function loadEnv(overrides: Record<string, string | undefined>) {
  for (const k of TOUCHED) saved[k] = process.env[k];
  vi.resetModules();
  for (const k of TOUCHED) delete process.env[k];
  for (const [k, v] of Object.entries({ ...REQUIRED, ...overrides })) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return (await import('../../../carbon/src/server/lib/env.js')).env;
}

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.restoreAllMocks();
});

describe('Environment variable validation', () => {
  // Regression: docker-compose `env_file: .env` surfaces an unset optional var
  // as "", and a blank SMTP_ADMIN_EMAIL crash-looped the app on .email().
  it('boots with blank optionals and reads them as unset', async () => {
    const env = await loadEnv({ SMTP_ADMIN_EMAIL: '', REDIS_URL: '', SMTP_PORT: '' });
    expect(env.SMTP_ADMIN_EMAIL).toBeUndefined();
    expect(env.REDIS_URL).toBeUndefined();
    expect(env.SMTP_PORT).toBeUndefined();
  });

  // z.coerce.boolean() would read "false" and "1" as true.
  it('turns a flag on only for the literal "true"', async () => {
    const env = await loadEnv({
      MAGIC_LINK_ENABLED: 'false',
      GOOGLE_ENABLED: '1',
      MICROSOFT_ENABLED: undefined,
    });
    expect([env.MAGIC_LINK_ENABLED, env.GOOGLE_ENABLED, env.MICROSOFT_ENABLED]).toEqual([
      false,
      false,
      false,
    ]);
    expect((await loadEnv({ MAGIC_LINK_ENABLED: undefined })).MAGIC_LINK_ENABLED).toBe(true);
  });

  // Discrete DB_* vars, never a URL: a password would need URL-encoding.
  it('refuses a DATABASE_URL in place of the DB_* vars', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      loadEnv({
        DATABASE_URL: 'postgres://postgres:pw@db.test:5432/postgres',
        DB_HOST: undefined,
        DB_PASSWORD: undefined,
      }),
    ).rejects.toThrow('exit 1');
    expect(exit).toHaveBeenCalledWith(1);
  });

  describe('drift guards (carbon/src/server/lib/env.ts)', () => {
    const src = readFileSync(join(process.cwd(), 'carbon/src/server/lib/env.ts'), 'utf-8');

    it('declares the required auth and origin vars', () => {
      expect(src).toContain('BETTER_AUTH_SECRET: z.string().min(32),');
      expect(src).toContain('SITE_URL: z.string().url(),');
    });

    it('has no yearly Stripe price env vars', () => {
      expect(src).not.toMatch(/STRIPE_PRICE_STARTER_YEARLY/);
      expect(src).not.toMatch(/STRIPE_PRICE_PRO_YEARLY/);
    });
  });
});
