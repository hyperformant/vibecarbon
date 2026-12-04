# 2026-12-02: A listing that was not read whole is an error, never "not found" (#668)

`createSSHKey` on Linode, Vultr and Scaleway throws when its key listing
failed or stopped at the page guard, where it created the key anyway. The key
lookups on Linode and DigitalOcean, and DigitalOcean's size lookup, say the
listing was incomplete where they said "not found". Hetzner DNS reads zones
and rrsets through `listHetznerPages`, at most 100 pages, and throws past that
or on a failed page.

**Why:** Linode, Vultr and Scaleway take the same key material twice, so a
create off a failed listing left a second key that destroy never derives, the
leak the material dedupe was written to stop. The two Hetzner DNS walks
followed `next_page` in a `while (true)` with no bound.

**Do not undo:** do not bring back "a failed listing degrades to
create-anyway". Hetzner's `createSSHKey` stays best effort because its API
refuses a second key with the same name or the same material.

**Guard:** `tests/unit/providers/listing-incomplete-is-an-error.test.ts`,
`tests/unit/dns/hetzner-listings-bounded.test.ts`, and the Hetzner row of
`tests/unit/dns/find-a-records-at.test.ts`.
