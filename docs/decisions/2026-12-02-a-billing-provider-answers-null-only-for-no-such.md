# 2026-12-02: A billing provider answers null only for "no such subscription" (#666)

Paddle's and Polar's `getSubscription` return null only when the provider answers 404, and throw on anything else (a 5xx, a refused or unreachable request, a 200 with no subscription in it), as Stripe's already did. Polar's `deleteCustomer` follows the same rule: a 404 means the customer is already gone, and any other failure throws.

**Why:** the checkout webhook stores the subscription it fetches, and relies on a failed fetch throwing, so that it answers 500 and the provider delivers the event again. Paddle and Polar caught every error and returned null, so an outage at either was acknowledged as "not found" and the subscription was never stored.

**Do not undo:** do not catch a provider error and return null, false or nothing. Null is an answer the provider gave, never a failure to ask.

**Guard:** `carbon/tests/unit/server/billing-get-subscription.test.ts` (both providers against a fetch stub) and `carbon/tests/integration/server/routes/billing-webhook-paddle-polar.test.ts` (the webhook answers 500 and stores nothing).
