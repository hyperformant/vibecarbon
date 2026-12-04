# 2026-10-20: Server creation is bounded at 15 minutes (#230)

**Why:** a provider left a create at zero progress for more than 70 minutes
with no output. Healthy creates take 30 to 68 s.

**Guard:** `tests/unit/iac/server-create-timeouts-census.test.ts`.
