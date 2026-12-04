# 2026-08-11: Post-failover checks dial the promoted address

Decided before the first public commit (2026-08-22), widened to k8s-ha on
2026-11-15. After a step that moves the environment's A records (failover and
failback on both HA modes, compose scale, restore), the e2e HTTP checks run
under a resolution pin (`tests/e2e/utils/dns-pin.ts`): they connect to the
address the record now carries and keep the domain as Host header and TLS SNI.
A separate check, `dns_failover_flip` (`tests/e2e/checks/dns-flip.ts`), asks
the zone's authoritative nameservers whether the flip published.
`waitForDnsToPoint` (`tests/e2e/checks/health.ts`) stays unpinned on purpose.

**Why:** a DNS failover leaves each client on the old address until its cached
record expires, which docs/rto-rpo.md counts in the published RTO, not as a
deployment fault. The verifier inherited that tail. On 2026-08-11
(hetzner/compose-ha) the operator's resolvers held the retired address for
about 5 to 10 minutes, and the battery split: auth_health, auth_signup and
rest_api reached the promoted node and passed, while spa_auth_callback (404),
auth_signin and auth_admin_login (timeouts), db_schema and storage_upload (503
"name resolution failed") reached the demoted node, whose app tier is stopped
by design. The promoted node's access log had none of those request ids. k8s-ha
was left out of the pin on the belief that its failover moves a floating IP; it
rewrites the record to the promoted cluster's ingress IP. On 2026-11-15
(linode/k8s-ha, run 43757126064, inside Linode's 300 s TTL floor)
auth_protected and file_upload_roundtrip got the retired cluster's "404 page
not found" in 14 to 16 ms.

**Do not undo:** do not pin verify-deploy: it is the customer's cold path, and
a pin would hide an unpublished record. Do not let `dns_failover_flip` or
`waitForDnsToPoint` use the OS resolver or the pin: the first would measure the
operator's cache, the second would return the pinned IP at once and pass
without seeing a real answer. Keep the pin in an AsyncLocalStorage so it
cannot outlive its step.
