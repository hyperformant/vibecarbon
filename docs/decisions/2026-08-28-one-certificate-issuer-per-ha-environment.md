# 2026-08-28: One certificate issuer per HA environment

Only the side DNS points at orders certificates. The k8s standby uses a
self-signed issuer, and failover re-points it. The compose standby's ACME
client is disarmed.

**Why:** both sides ordered certificates for the same names and overwrote each
other's challenge records.

**Do not undo:** this outlived the move to HTTP-01. A standby that tries to
validate burns Let's Encrypt's five failed validations per hostname per hour.
