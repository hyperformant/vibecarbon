# 2026-12-10: An environment has one DNS record, with no wildcard below it

Every mode and every DNS backend writes exactly one A record for an
environment: its hostname. Deploy writes it (`setupSimple`, `setupHA`), the
failover flip and scale's cutover repoint it (`upsertDomainRecord`), and
destroy deletes it (`deleteDomainRecord`). No mode writes `*.<hostname>` any
more, and the manual-DNS hints name the one record.

**Why:** every environment is served on one hostname. Admin panels are paths
on it in every mode (k8s already did this; compose moved on 2026-12-10), so
nothing lives below the hostname and the wildcard pointed every name under it
at the servers for no consumer. The owner's rule: modes stay consistent unless
they must diverge. One record also halves every DNS write a flip waits for and
every record destroy has to clean up.

**Do not undo:** do not write a record below the hostname to serve something
new: serve it as a path on the hostname. The safety rules stay as they were:
the flip is judged by the write's answer, the list only finds other records,
the record is written at `RECORD_TTL`, destroy deletes it ownership-filtered,
and no name is looked up before its record exists.

**Guard:** `tests/unit/dns/write-response-shape.test.ts` and
`tests/unit/dns/delete-failed-census.test.ts` (each backend writes and
deletes the one name), `tests/unit/lib/dns-backend.test.ts`,
`tests/unit/lib/delete-domain-record.test.ts`,
`tests/unit/lib/dns-failover-ttl-census.test.ts`.
