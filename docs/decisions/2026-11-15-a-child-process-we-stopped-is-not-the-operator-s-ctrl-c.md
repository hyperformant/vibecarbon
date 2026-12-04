# 2026-11-15: A child process we stopped is not the operator's Ctrl-C (#452)

**Why:** Docker exits 130 when terminated. The CLI read its own abort of a
build as Ctrl-C and exited mid-deploy, leaving the standby half created.
