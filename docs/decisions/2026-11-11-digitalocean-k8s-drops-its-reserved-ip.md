# 2026-11-11: DigitalOcean k8s drops its reserved IP (#418)

DNS points at the master's own address. Existing clusters migrate by editing
state, and the old address is released only after the zone's nameservers show
DNS has left it.

**Why:** the address never moved (failover changes DNS), and assigning it
could fail. A released address a record still names is a takeover risk.

**Do not undo:** do not add the reserved IP back, and never let the
infrastructure tool delete an address on its own schedule.

Removed on 2026-12-02 (#677): the migration is gone with the other bridges.
A DigitalOcean k8s cluster last deployed by 0.52.0 or earlier still lists the
address in its state, and the next up deletes it, so that project is created
again.
