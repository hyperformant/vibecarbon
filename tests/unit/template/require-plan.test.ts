import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * carbon/src/server/middleware/requirePlan.ts. The middleware's behaviour (no
 * billing, no user, the free gate, the tier order, the statuses that count) is
 * tested against the real module in
 * carbon/tests/integration/server/middleware/require-plan-gates.test.ts and
 * require-plan.test.ts. Price IDs come from getProviderPriceIds(), which
 * returns starter and pro only: yearly pricing was deferred from the product.
 */

const PRICE_ENV = Object.fromEntries(
  ['STRIPE', 'PADDLE', 'POLAR'].flatMap((p) =>
    ['STARTER', 'PRO', 'STARTER_YEARLY', 'PRO_YEARLY'].map((plan) => [
      `${p}_PRICE_${plan}`,
      `${p}-${plan}`.toLowerCase(),
    ]),
  ),
);
const ENV = {
  BETTER_AUTH_SECRET: 'test-auth-secret-at-least-32-characters-long',
  SITE_URL: 'http://app.test',
  DB_HOST: 'db.test',
  DB_PASSWORD: 'pw',
  NODE_ENV: 'test',
  ...PRICE_ENV,
};
const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('provider price IDs', () => {
  it.each(['stripe', 'paddle', 'polar'])(
    '%s maps starter and pro, never a yearly variant',
    async (provider) => {
      Object.assign(process.env, ENV);
      vi.resetModules();
      const { priceIdsFor } = await import('../../../carbon/src/server/billing/price-ids.js');
      expect(priceIdsFor(provider)).toEqual({
        starter: `${provider}-starter`,
        pro: `${provider}-pro`,
      });
    },
  );
});

describe('drift guards (carbon/ source)', () => {
  const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf-8');

  it('the active-plan query includes trialing subscriptions', () => {
    const src = read('carbon/src/server/middleware/requirePlan.ts');
    expect(src).toMatch(/inArray\(subscriptions\.status, \['active', 'trialing'\]\)/);
  });
});
