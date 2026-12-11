# 2026-11-04: Certificates validate over HTTP-01, with explicit names (#325)

All four modes and every DNS provider. No DNS-01, no wildcard certificates, no
DNS provider tokens on servers or in clusters.

**Why:** DNS-01 defeats itself on DigitalOcean. ACME clients look up the
challenge name before creating its record, and DigitalOcean's nameservers then
hide that record for 64 s to more than 420 s on the edges that took the
lookup. A record nobody looked up first is served everywhere in under 0.3 s.
Vultr's nameservers do the same.

**Rejected:** longer waits before validation. They only improved the odds.

**Accepted cost:** no wildcard, so each subdomain is listed by name.

**Do not undo:** do not bring back DNS-01 or wildcards to save listing a
subdomain. On failover, arm ACME only after DNS has moved. Never delete a DNS
record while a validation may still be running. Never look up a name before
its record exists; tests use names no earlier run used.

**Guard:** `tests/unit/deploy/compose-http01-only-census.test.ts`,
`tests/unit/deploy/k8s-http01-only-census.test.ts`.

Replaced in part on 2026-12-10: an environment now has one DNS record, its
hostname, and nothing below it, so there is no subdomain left to list
(`docs/decisions/2026-12-10-an-environment-has-one-dns-record.md`).
