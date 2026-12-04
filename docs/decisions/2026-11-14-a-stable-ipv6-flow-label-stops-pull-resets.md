# 2026-11-14: A stable IPv6 flow label stops pull resets (#442, #459)

Every server sets `net.core.txrehash = 0` before any download.

**Why:** image pulls on fresh servers failed with connection resets. Linux
changes a socket's IPv6 flow label when it sees duplicate data, and something
on the path to the registry's CDN picks a server by that label, so replies
reach a server that does not hold the connection. With the setting: 0 resets
in 636 pulls. Without: 2 in 732, each right after a label change.

**Do not undo:** this is the root fix for a failure that killed deploys. It
has no removal date.
