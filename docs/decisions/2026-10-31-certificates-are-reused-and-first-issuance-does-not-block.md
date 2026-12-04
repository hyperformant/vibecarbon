# 2026-10-31: Certificates are reused, and first issuance does not block (#239)

Issued certificates are saved to the backups bucket and restored on deploy,
failover and scale. A first deploy finishes with TLS pending and retries on a
timer.

**Why:** a slow certificate authority should not fail a deploy, and reissuing
spends rate limit.

**Do not undo:** a restore never overwrites a better live certificate. A
standby never writes a snapshot. On k8s the restored Secret needs
cert-manager's label, or cert-manager reissues at once (#305). Do not patch
cert-manager after applying it (#306).

**Guard:** `tests/unit/deploy/cert-manager-no-post-apply-patch-census.test.ts`.
