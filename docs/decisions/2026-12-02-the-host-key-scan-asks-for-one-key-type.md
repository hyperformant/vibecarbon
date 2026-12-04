# 2026-12-02: The host key scan asks for one key type (#668)

`seedKnownHosts` runs `ssh-keyscan -t ed25519`, one connection a scan, and the
pinned file holds the server's ed25519 key alone.

**Why:** with no `-t`, ssh-keyscan opens one connection per key type and
authenticates on none, and sshd's `PerSourcePenalties` (OpenSSH 9.8 and later)
counts each against the address. Measured against the sshd of Ubuntu 26.04
(OpenSSH 10.2p1, its default `noauth:1 min:15`) with the ssh-keyscan of
OpenSSH 9.6: one scan was 5 connections and three were 15; by 35 sshd had
logged `activating ipv4 penalty of 16 seconds` and reset the next real ssh
from that address. With `-t ed25519` a scan is 1 connection.

**Do not undo:** do not scan every type to pin more keys. One pinned key is as
strict: ssh refused a server at the pinned address that offered only new rsa
and ecdsa keys (`REMOTE HOST IDENTIFICATION HAS CHANGED`). Do not add a scan
cache for the deploy either. The pin needs every server to have an ed25519
host key: Ubuntu's sshd makes one at install, and no boot script here removes
it.

**Guard:** `tests/unit/lib/host-keys.test.ts` (the scan's arguments).
