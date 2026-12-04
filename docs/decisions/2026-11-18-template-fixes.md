# 2026-11-18: Template fixes

- Deleting an account cancels the user's active subscriptions with whichever
  billing provider the app uses. Before, only Stripe was cancelled, so a
  Paddle or Polar customer kept being billed. The Paddle and Polar calls were
  written from the providers' API references and not sent to a live API.
- The contact notification sends its subject as plain text on one line: an
  `&` no longer arrives as `&amp;`, and a line break cannot start a header.
- The admin theme route answers malformed JSON with 400, not 500. The admin
  organizations list pages in a stable order.
- Admin lists show a failed load, not the empty state. The Billing notice
  names the active provider's variables, sent by the server as `envVars`.
- Stripe: the billing period is read from the subscription item and a failed
  invoice's subscription from `parent.subscription_details`, where Stripe has
  reported them since API version 2025-03-31. Before, the period end was
  stored empty and a failed payment never marked the subscription past due.
  The older locations are still read, since a webhook endpoint keeps the API
  version it was created with. Proven against the SDK's types and signed test
  events, not a live Stripe account.
- An endpoint read by more than one component goes through one hook in
  `src/client/hooks/api/` (`useSubscription`, `useServicesStatus`,
  `useAdminStats`).
- "Save Changes" on the organization page saves the name, through the new
  `PATCH /api/v1/organizations/:orgId` (owner or admin; the name alone is
  written). Before, it only closed edit mode and the typed name was dropped.
  A member who is not an admin no longer gets the edit button.

**Do not undo:** a page-local `useQuery` for an endpoint that already has a
hook fetches twice. A provider-to-variable table in the client trips the
no-session-token invariant, which is unbounded on purpose.

**Guard:** `carbon/tests/integration/server/routes/` (`v1-me-delete-billing`,
`contact`, `theme-validation`, `admin-list-order`, `billing-status`,
`v1-routes`) and `carbon/tests/component/` (`billing-page`,
`organization-rename`).
