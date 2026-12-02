import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// getSubscription has one contract on every provider: null only when the
// provider answers that it has no such subscription, a throw for anything
// else. The checkout webhook leans on the throw (it answers 500, so the
// provider delivers the event again); a failure read as "not found" is
// acknowledged and the subscription is never stored. Stripe's side of the
// contract is in tests/integration/server/routes/billing-webhook-stripe.test.ts.

vi.mock('@server/lib/env', () => ({
  env: {
    // `test_`-prefixed so the repo secret-scanner reads them as fixtures.
    PADDLE_API_KEY: 'test_pdl_api_key',
    PADDLE_ENVIRONMENT: 'sandbox',
    POLAR_ACCESS_TOKEN: 'test_polar_token',
  },
}));
vi.mock('@server/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const { PaddleProvider } = await import('@server/billing/providers/paddle');
const { PolarProvider } = await import('@server/billing/providers/polar');
const { logger } = await import('@server/lib/logger');

const fetchMock = vi.fn();

/** A JSON response the way the provider APIs answer. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(logger.error).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const PROVIDERS = [
  {
    name: 'Paddle',
    provider: new PaddleProvider(),
    url: 'https://sandbox-api.paddle.com/subscriptions/sub_1?include=next_transaction',
    found: {
      data: {
        id: 'sub_1',
        status: 'active',
        items: [
          {
            price: {
              id: 'pri_1',
              unit_price: { amount: '1900', currency_code: 'USD' },
              billing_cycle: { interval: 'month' },
              product: { id: 'pro_1', name: 'Pro' },
            },
          },
        ],
      },
    },
    // What a 200 carries when it holds no subscription.
    empty: { data: {} },
    notFound: { error: { type: 'request_error', code: 'not_found' } },
  },
  {
    name: 'Polar',
    provider: new PolarProvider(),
    url: 'https://api.polar.sh/v1/subscriptions/sub_1',
    found: {
      id: 'sub_1',
      status: 'active',
      price: { id: 'pri_1', price_amount: 1900, price_currency: 'usd', recurring_interval: 'month' },
      product: { id: 'pro_1', name: 'Pro' },
    },
    empty: {},
    notFound: { error: 'ResourceNotFound', detail: 'Not found' },
  },
];

describe.each(PROVIDERS)('$name getSubscription', ({ name, provider, url, found, empty, notFound }) => {
  const get = () => provider.getSubscription({ customerId: 'cus_1', subscriptionId: 'sub_1' });

  it('returns the subscription the provider holds', async () => {
    fetchMock.mockResolvedValueOnce(json(found));
    await expect(get()).resolves.toMatchObject({
      id: 'sub_1',
      status: 'active',
      priceId: 'pri_1',
      price: { unitAmount: 1900, interval: 'month' },
      product: { id: 'pro_1', name: 'Pro' },
    });
    expect(fetchMock.mock.calls[0][0]).toBe(url);
  });

  it('is null when the provider answers 404: it has no such subscription', async () => {
    fetchMock.mockResolvedValueOnce(json(notFound, 404));
    await expect(get()).resolves.toBeNull();
  });

  it.each([500, 502, 503, 429, 401, 403])('throws on a %i, and logs the subscription', async (status) => {
    fetchMock.mockResolvedValueOnce(new Response('upstream said no', { status }));
    await expect(get()).rejects.toThrow(new RegExp(`${name} API error \\(${status}\\)`));
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ subscriptionId: 'sub_1' }),
      `Failed to fetch ${name} subscription`
    );
  });

  it('throws when the request never reaches the provider', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(get()).rejects.toThrow('fetch failed');
  });

  it('throws on a 200 whose body is not JSON', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 200 }));
    await expect(get()).rejects.toThrow();
  });

  it('throws on a 200 that holds no subscription', async () => {
    fetchMock.mockResolvedValueOnce(json(empty));
    await expect(get()).rejects.toThrow(`${name} answered with no subscription`);
  });
});

describe('PolarProvider.deleteCustomer', () => {
  it('is done when Polar answers 404: the customer is already gone', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'ResourceNotFound' }, 404));
    await expect(new PolarProvider().deleteCustomer('cust-1')).resolves.toBeUndefined();
  });

  it('throws when Polar refuses the delete', async () => {
    fetchMock.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    await expect(new PolarProvider().deleteCustomer('cust-1')).rejects.toThrow(
      /Polar API error \(503\)/
    );
  });
});
