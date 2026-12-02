import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountRoute } from '../../../_helpers/app';

// POST /api/webhooks/billing with Paddle or Polar as the provider: the real
// route, the real provider and its own signature check, over payloads signed
// here. The checkout event carries no subscription, so the route fetches it
// from the provider's API (a fetch stub here). A fetch the provider could not
// answer must not be acknowledged: a 500 makes the provider deliver the event
// again. The Stripe side is billing-webhook-stripe.test.ts.

const records = vi.hoisted(() => ({
  findCustomerByProviderId: vi.fn(async () => ({ id: 'customer_123' })),
  upsertSubscriptionRow: vi.fn(async () => undefined),
}));
vi.mock('@server/billing/records', () => records);
vi.mock('@server/db/client', () => ({ adminDb: {} }));
vi.mock('@server/lib/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
const { sendEmail } = vi.hoisted(() => ({ sendEmail: vi.fn(async () => undefined) }));
vi.mock('@server/lib/email', () => ({ sendEmail }));

// `test_`-prefixed so the repo secret-scanner reads them as fixtures.
const PADDLE_SECRET = 'test_pdl_webhook_secret';
// Polar secrets are base64, prefixed with "whsec_".
const POLAR_SECRET_RAW = Buffer.from('test_polar_webhook_secret').toString('base64');

const now = () => Math.floor(Date.now() / 1000);

const PROVIDERS = [
  {
    name: 'paddle',
    env: {
      PADDLE_API_KEY: 'test_pdl_api_key',
      PADDLE_WEBHOOK_SECRET: PADDLE_SECRET,
    },
    checkout: JSON.stringify({
      event_type: 'transaction.completed',
      data: { id: 'txn_1', customer_id: 'ctm_1', subscription_id: 'sub_1' },
    }),
    headers(body: string): Record<string, string> {
      const ts = now();
      const h1 = createHmac('sha256', PADDLE_SECRET).update(`${ts}:${body}`).digest('hex');
      return { 'paddle-signature': `ts=${ts};h1=${h1}` };
    },
    found: {
      data: {
        id: 'sub_1',
        status: 'active',
        current_billing_period: { ends_at: '2026-12-31T00:00:00Z' },
        items: [{ price: { id: 'pri_1', product: { id: 'pro_1', name: 'Pro' } } }],
      },
    },
  },
  {
    name: 'polar',
    env: {
      POLAR_ACCESS_TOKEN: 'test_polar_token',
      POLAR_WEBHOOK_SECRET: `whsec_${POLAR_SECRET_RAW}`,
    },
    checkout: JSON.stringify({
      type: 'checkout.created',
      data: { id: 'co_1', customer_id: 'ctm_1', subscription_id: 'sub_1' },
    }),
    headers(body: string): Record<string, string> {
      const ts = now();
      const sig = createHmac('sha256', Buffer.from(POLAR_SECRET_RAW, 'base64'))
        .update(`msg_1.${ts}.${body}`)
        .digest('base64');
      return {
        'webhook-id': 'msg_1',
        'webhook-timestamp': String(ts),
        'webhook-signature': `v1,${sig}`,
      };
    },
    found: {
      id: 'sub_1',
      status: 'active',
      current_period_end: '2026-12-31T00:00:00Z',
      price: { id: 'pri_1' },
      product: { id: 'pro_1', name: 'Pro' },
    },
  },
];

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  records.findCustomerByProviderId.mockClear();
  records.upsertSubscriptionRow.mockClear();
  sendEmail.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each(PROVIDERS)('a $name checkout event', ({ name, env, checkout, headers, found }) => {
  /** The webhook route, loaded fresh with this provider active. */
  async function post() {
    vi.resetModules();
    vi.stubEnv('BILLING_PROVIDER', name);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const { billingWebhookRoutes } = await import('@server/routes/webhooks/billing');
    const app = mountRoute('/api/webhooks/billing', billingWebhookRoutes);
    return app.request('/api/webhooks/billing', {
      method: 'POST',
      headers: headers(checkout),
      body: checkout,
    });
  }

  it('fetches the subscription from the provider and stores it', async () => {
    fetchMock.mockResolvedValue(Response.json(found));
    const res = await post();
    expect(res.status).toBe(200);
    expect(records.findCustomerByProviderId).toHaveBeenCalledWith('ctm_1');
    expect(records.upsertSubscriptionRow).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        customerId: 'customer_123',
        stripeSubscriptionId: 'sub_1',
        stripePriceId: 'pri_1',
        status: 'active',
        currentPeriodEnd: '2026-12-31T00:00:00Z',
      })
    );
  });

  it.each([
    ['answers 500', () => new Response('unavailable', { status: 500 })],
    ['answers 503', () => new Response('unavailable', { status: 503 })],
    ['answers 200 with a body that is not JSON', () => new Response('<html>', { status: 200 })],
  ])('answers 500 when the provider %s, and stores nothing', async (_name, answer) => {
    fetchMock.mockImplementation(async () => answer());
    const res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Webhook handler failed' });
    expect(records.upsertSubscriptionRow).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('answers 500 when the provider cannot be reached, and stores nothing', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const res = await post();
    expect(res.status).toBe(500);
    expect(records.upsertSubscriptionRow).not.toHaveBeenCalled();
  });

  // Not found is an answer, not a failure: a redelivery would find nothing either.
  it('acknowledges a subscription the provider no longer has, and stores nothing', async () => {
    fetchMock.mockImplementation(async () => Response.json({ error: 'not_found' }, { status: 404 }));
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(records.upsertSubscriptionRow).not.toHaveBeenCalled();
  });
});
