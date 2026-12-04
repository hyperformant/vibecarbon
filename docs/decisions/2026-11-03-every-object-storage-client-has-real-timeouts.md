# 2026-11-03: Every object-storage client has real timeouts (#316)

**Why:** a restore hung nine minutes on one silent socket. The SDK's
`requestTimeout` only warns; `socketTimeout` is the bound.

**Do not undo:** prove a timeout against a silent server, never by checking
that an option is set.
