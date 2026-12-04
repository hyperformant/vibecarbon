# 2026-11-03: Both sides of an HA pair run the same CPU class (#312)

The pair uses the best class both regions sell.

**Why:** a standby on a slower class took about twice as long to deploy.

**Do not undo:** do not hard-code a class for a region pair. The live catalog
decides.
