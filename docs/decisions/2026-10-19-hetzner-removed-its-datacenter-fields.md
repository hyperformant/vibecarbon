# 2026-10-19: Hetzner removed its datacenter fields (#225)

**Why:** the fields went away upstream on 2026-07-01 and 2026-10-01. Region
lookups had returned nothing since July, which silently dropped other
projects' servers from destroy's safety check.

**Do not undo:** the foreign-server scan fails closed when it cannot read a
region.
