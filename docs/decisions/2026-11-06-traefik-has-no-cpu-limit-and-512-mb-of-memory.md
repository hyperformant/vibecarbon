# 2026-11-06: Traefik has no CPU limit, and 512 MB of memory (#364, #372)

**Why:** at half a CPU, about 220 new TLS connections a second from one client
stalled all HTTPS. Measured on a real server, 512 MB with a Go memory limit
holds 11,900 connections; 256 MB held 4,600.

**Rejected:** a higher fixed CPU limit. Docker refuses a limit above the
host's CPU count, which would stop compose on a one-CPU server.

**Do not undo:** do not add a CPU limit to the TLS terminator.
