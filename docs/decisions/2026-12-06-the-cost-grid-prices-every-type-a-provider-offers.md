# 2026-12-06: The cost grid prices every type a provider offers, in stock or not (#751)

`scripts/cost-grid.js` picks its sizes and locations over
`Provider._offeredTypes`: `_locationTypes` with out-of-stock entries kept.
Hetzner's parse fills it (a location entry with `available: false` and no
`deprecation`); the other four leave it null and are priced on what they
list, because their APIs do not tell an offered type from one in stock. The
footnote says Hetzner's row is priced on cx23 whether or not it is in stock.

**Why:** the README is a published price, and it moved with an hour's
stock. On 2026-12-05 Hetzner's cx23 was sold in hel1 only, then nowhere,
within the hour, and k8s-ha read $44.14, $101.64, then $98.14. Brandon
(2026-12-06): price on the lowest practical tier even when it is not
available, because it is more consistent. The deploy wizard shows the live
price before anything is ordered, so the README does not set a bill.

**Do not undo:** do not read `_offeredTypes` from a deploy path: it would
offer a type that cannot be ordered. Do not price a deprecated type: a
deprecation does not reverse, a stock-out does.

**Guard:** `tests/unit/providers/hetzner-availability.test.ts` (the parse,
and no file under src/ reads `_offeredTypes`),
`tests/unit/scripts/cost-grid.test.ts` ("a stock-out moves the wizard, never
a Hetzner price").
