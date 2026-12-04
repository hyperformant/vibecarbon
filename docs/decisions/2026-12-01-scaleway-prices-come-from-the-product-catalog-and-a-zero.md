# 2026-12-01: Scaleway prices come from the product catalog, and a zero price is never a price (#638)

Scaleway's server prices now come from its public product catalog
(`GET /product-catalog/v2alpha1/public-catalog/products`, Instances, per
zone, every page), joined to each type by the billing `sku` the Instance API
gives it: the hourly retail price (by the minute for GPU types) x 730
(`ScalewayProvider.productMonthlyPrice`). The Instance API still gives the
specs, arch and availability. Every catalog price parse, for every provider,
and `priceFor` itself read through `catalogPrice` (`src/lib/sizing.js`): a
missing, zero, negative or non-finite price is unknown, so it sorts after
the known ones, and a catalog with none known picks in declared order with
no monthly price, as the offline catalog does. A failed product catalog page
fails the whole fetch, as a failed Instance page does, and the fallback
catalog stands. The README's cost grid is refreshed, and its Scaleway root
and db volumes are priced as the product catalog's Volume Low Latency 5K
(€0.000129999 per GB-hour), the SKU of the SBS volume at the default 5,000
IOPS that both are. The grid used €0.000118, read from the pricing page on
2026-10-22, and no block storage product in the catalog carries that rate
today. That moves Scaleway's row from €21.84 / €58.27 / €94.71 to
€22.19 / €59.42 / €96.65.

**Why:** on 2026-12-01 the Instance API answered `monthly_price: 0` and
`hourly_price: 0` for every type, with or without a token (Scaleway's Go SDK
marks both deprecated), and the parse stored any number. Every Scaleway
type ranked as free: a new project's defaults came from a tie
(BASIC3-X2C-4G, €28.80, for compose and the master, where DEV1-M is €14.74),
and `scripts/cost-grid.js` priced Scaleway compose at €7.10, the IPv4 and
root volume alone. The product catalog's hourly prices x 730 are exactly
what the Instance API used to say (DEV1-M 14.74308 = €0.020196 x 730), and
730 is the basis of the grid's IPv4 and volume figures too. v2alpha1 is the
only version there is: the Go SDK has no other, and v1, v2 and v2beta1
answer 404.

**Do not undo:** do not read the Instance API's `monthly_price` or
`hourly_price` again, even as a fallback: they are deprecated and 0. Do not
take 0 as a price anywhere: a server the provider will not price must rank
as unknown, never as free. A declared `IPV4_MONTHLY` of 0 (DigitalOcean,
Linode and Vultr include the address in the plan) is a stated fact, not a
catalog read, and stays (since 2026-12-03 an `included` record in each
provider's DOC_PRICES). Do not join on the product name or `offer_id`: the
API docs' own example names a product "POP2-HC-2C-4G Instance", and retired
types' `offer_id` drops the dash (VC1L); the sku is the billing system's key
on both sides. Do not end the product walk on a `total_count` that is not a
positive number: fr-par-1's DEV1-M, DEV1-S and PLAY2 types are on its
second page, so a walk that stopped after a full first page beside a null
or 0 count would price BASIC3-X2C-4G alone, and every role would take it.

**Guard:** `tests/unit/providers/zero-price-census.test.ts` (each registered
provider's own parse fed a type priced 0, negative and missing beside a
priced one, a registry check so a new provider needs a row, the Hetzner
pricing, cost-grid and e2e cost snapshot parses, and every provider's
seeded catalog with every price 0 picking in declared order with no
monthly; mutation-checked against DigitalOcean's old parse and the old
`priceFor`), the Scaleway fetch tests in
`tests/unit/providers/price-for.test.ts` (against
`tests/unit/fixtures/catalogs/scaleway-product-catalog.json`, hand-written
from the 2026-12-01 answers: two zones, a second page, a GPU type priced by
the minute, the fr-par-1 defaults DEV1-M and DEV1-S, a catalog that prices
nothing, a failed first or later page, a `total_count` that is null, 0 or
missing beside a full page, the 20-page bound, and pages that run out short
of the count), the `catalogPrice` row in
`tests/unit/lib/shared-helper-consumers.test.ts`, and in
`tests/unit/scripts/cost-grid.test.ts` a check that no Scaleway root volume
and no StorageClass parameter asks for an IOPS class, so a move to 15K
has to move the grid's volume price with it.
