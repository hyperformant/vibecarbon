import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The env.ts behavior (defaults, envBool, required vars) is tested against the
// real module in carbon/tests/unit/server/env-{auth,bool,db}.test.ts.
describe('Environment variable validation', () => {
  // ==========================================================================
  // DRIFT GUARDS — pin the real carbon/ source this mirror models.
  // ==========================================================================
  describe('drift guards (carbon/src/server/lib/env.ts)', () => {
    const src = readFileSync(join(process.cwd(), 'carbon/src/server/lib/env.ts'), 'utf-8');

    it('strips empty strings into a cleaned object before validating', () => {
      // Must filter empties into a cleaned object and parse THAT, not raw process.env.
      expect(src).toMatch(/filter\(\(\[, value\]\) => value !== ''\)/);
      expect(src).toMatch(/safeParse\(cleanedEnv\)/);
    });

    it('defines envBool with the literal-"true" contract, not z.coerce.boolean()', () => {
      expect(src).toMatch(/const envBool =/);
      expect(src).toMatch(/v === 'true'/);
      // Boolean flags must go through envBool...
      expect(src).toMatch(/MAGIC_LINK_ENABLED: envBool\(true\)/);
      expect(src).toMatch(/GOOGLE_ENABLED: envBool\(false\)/);
      // ...and no ENABLED field may use z.coerce.boolean() (the old 'false' bug).
      // (A bare z.coerce.boolean() reference survives only in the explanatory
      // comment, so match the field-assignment form specifically.)
      expect(src).not.toMatch(/_ENABLED: z\.coerce\.boolean/);
    });

    it('declares the DB_* vars exactly as this mirror does', () => {
      expect(src).toContain('DB_HOST: z.string().min(1),');
      expect(src).toContain('DB_PORT: z.coerce.number().int().positive().default(5432),');
      expect(src).toContain("DB_USER: z.string().min(1).default('app_service'),");
      expect(src).toContain('DB_PASSWORD: z.string().min(1),');
      expect(src).toContain("DB_NAME: z.string().min(1).default('postgres'),");
      // Never a connection URL: a password would need URL-encoding.
      expect(src).not.toMatch(/DATABASE_URL/);
    });

    it('declares the required auth and origin vars exactly as this mirror does', () => {
      expect(src).toContain('BETTER_AUTH_SECRET: z.string().min(32),');
      expect(src).toContain('SITE_URL: z.string().url(),');
    });

    it('has no yearly Stripe price env vars', () => {
      expect(src).not.toMatch(/STRIPE_PRICE_STARTER_YEARLY/);
      expect(src).not.toMatch(/STRIPE_PRICE_PRO_YEARLY/);
    });
  });
});
