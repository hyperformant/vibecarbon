# 2026-12-02: The residue audit asks each Scaleway API for pages in that API's own dialect (#670)

The residue audit's Scaleway walk sends `page_size` to Block Storage, Load
Balancer, VPC, IAM and Domains, and `per_page` only to the Instance API. It
sent `per_page` to all six. A `total_count` now counts only when it is a
positive number, as in the product catalog walk.

**Why:** the walk ends a list on its count, or without one on a page shorter
than the 100 rows it asked for. An API sent the wrong parameter pages at its
own default size, so a full default page read as the last one whenever the
answer carried no usable count, and the audit called the listing complete.
Against a fake that pages the way those APIs are documented to, the old walk
read 20 of 101 volumes and reported a complete inventory; with a count in the
answer it read all 101, in six requests. Not proven against the real APIs:
whether they ignore `per_page`, and whether every answer carries a count. If
both hold, the audit already read everything and now only asks for fewer
pages.

**Do not undo:** the short-page rule is true only for the page size the API
was asked for in its own parameter. The sweeps and the preflight page these
APIs through the `scaleway-page-size` dialect of `walkProviderPages`; the
audit keeps its own walker, so it has to name the parameter per listing.

**Guard:** `tests/unit/e2e/residue-audit.test.ts` (every Scaleway listing
against a two-page fake that sends no count, and a count of 0 beside a full
page).
