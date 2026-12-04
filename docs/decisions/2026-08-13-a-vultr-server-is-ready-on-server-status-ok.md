# 2026-08-13: A Vultr server is ready on `server_status` ok, never `status` active

`VultrProvider.waitForServer` waits for `server_status === 'ok'` and a real
public IPv4 (Vultr's `0.0.0.0` placeholder counts as none). Vultr has three
status fields, and only `server_status` (none, locked, installingbooting, ok)
describes the operating system; `status` (pending, active, suspended,
resizing) is the subscription, and `power_status` reads `running` from the
moment of create. This predates the first public commit (2026-08-22).

**Why:** the gate once read `status === 'active'`, copied from DigitalOcean,
where `active` is the droplet's running state. On Vultr `status` turns active
once the subscription is provisioned and an IP assigned, minutes before the OS
is up. In CI run 31663154544 the gate returned after 22 s while the instance
was still `installingbooting`; scale handed the address to waitForSSH, which
spent 273 s on timeouts and refusals and nearly exhausted its 40 probes. The
other providers all gate on an OS-level field (Hetzner and Linode `status
running`, Scaleway `state running`).

**Do not undo:** do not gate a Vultr wait on `status` or `power_status`.
