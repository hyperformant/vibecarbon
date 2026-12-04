# 2026-11-01: Cloud-init changes never replace a data-holding server (#281)

DNS, builds and pulls now overlap, and add-ons start off the critical path.

**Do not undo:** every server that holds data ignores user-data changes, so an
edit to a boot script can never replace a server and wipe its database.
