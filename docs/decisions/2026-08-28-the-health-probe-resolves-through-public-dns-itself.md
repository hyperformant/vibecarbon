# 2026-08-28: The health probe resolves through public DNS itself

**Why:** the system resolver cached a "no such name" answer for the zone's
minimum (3,600 s on Hetzner DNS), and a healthy deploy failed 118 probes.
`dns.setServers` does not affect `fetch`.

**Do not undo:** do not go back to `dns.setServers`. Each public resolver is
asked separately (#317, #337), because one "no such name" in a shared list is
treated as final.
