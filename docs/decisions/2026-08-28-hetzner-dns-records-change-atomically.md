# 2026-08-28: Hetzner DNS records change atomically

**Why:** delete then create left a gap that served an empty answer, which a
resolver cached for an hour.
