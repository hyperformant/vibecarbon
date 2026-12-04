# 2026-08-27: k8s-ha on DigitalOcean

The standby is the same k8s program in a second region, and failover is a DNS
change. k8s-ha became provider-generic: two k3s clusters, a WireGuard tunnel,
and a DNS flip.

**Why it needed new design:** DigitalOcean rejects a second VPC with a range
already used anywhere in the account, so each cluster's range is hashed from
its name. The database's first boot runs a temporary server that listens on
the Unix socket only, so a socket readiness check passed and the next query
failed.

**Do not undo:** do not give DigitalOcean a fixed VPC range. Database readiness
checks in the k8s path use TCP (`-h 127.0.0.1`), never the socket.

**Guard:** `tests/unit/deploy/k8s-readiness.test.ts`.
