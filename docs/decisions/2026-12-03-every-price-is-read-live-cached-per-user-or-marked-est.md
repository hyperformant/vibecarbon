# 2026-12-03: Every price is read live, cached per user, or marked est

Each provider has two price members: `fetchPrices`, every price its APIs
state as price records (`{item, amount, currency, unit, location, source,
url, checked}`), and `DOC_PRICES`, the few no API states. One resolver,
`priceOf` (src/lib/sizing.js), answers live record, then the per-user cache
of the last live read (`~/.vibecarbon/prices/<provider>.json`,
src/lib/price-cache.js), then the documented price. The wizard and
`scripts/cost-grid.js` print `est` after any total with a price that is not
from this run's live read. `IPV4_MONTHLY`, the Hetzner floating IP and
volume fallbacks and the cost grid's `BILLING_EXTRAS` table are gone.

**Why:** a hard-coded price goes stale with nobody seeing it, and a
fallback that silently stood in for a failed read printed an old price as
if it were today's. The documented
prices are exactly the ones no API states (2026-12-03): Scaleway's flexible
IPv4 (not in its product catalog), Hetzner object storage (not in
/v1/pricing), DigitalOcean volumes and Spaces, and Vultr block storage. IPv4
on DigitalOcean, Vultr and Linode is in the server price: an `included`
record, a billing fact, never an estimate.

**Do not undo:** do not add a price constant for something an API states,
even as a fallback: a failed read falls back to the cache and says `est`.
Do not use a record in another currency than the account's (a Hetzner EUR
account must never see a USD price). Do not let a cached price decide which
type is picked: offline the picks keep declared order, for stock
reliability, and the cache only labels them.

**Guard:** `tests/unit/providers/provider-contract.test.ts` (each
provider's DOC_PRICES is exactly its documented set),
`tests/unit/lib/sizing.test.ts` (priceOf),
`tests/unit/lib/price-cache.test.ts`,
`tests/unit/providers/fetch-prices.test.ts`.
