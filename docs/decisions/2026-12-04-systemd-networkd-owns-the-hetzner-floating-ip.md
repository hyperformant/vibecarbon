# 2026-12-04: systemd-networkd owns the Hetzner Floating IP (#729)

A Hetzner k8s master binds its Floating IP, the address the domain points
at, through a networkd drop-in for the unit that configures eth0
(`/etc/systemd/network/10-netplan-eth0.network.d/10-floating-ip.conf`, then
`networkctl reload`), and fails its boot if the address is not on eth0
afterwards. The bare `ip addr add` and `floating-ip.service`, the loop that
re-added the address every 30 s, are gone
(`carbon/cloud-init/k3s/_hetzner-floating-ip.sh`).

**Why:** hetzner/k8s failed `update` in run 47266814350 with 30.008 s of
public downtime against a plan of 0 s, and no server had restarted.
systemd-networkd removes every address it did not configure from a link it
manages when it restarts, and a restart is routine: after
`unattended-upgrade` installs a libc or systemd update, needrestart
re-executes systemd and restarts its services. On a kept rig (2026-12-04)
networkd restarted at 14:20:03.6, the kernel logged
`Deleted 2: eth0 inet <floating ip>/32` at 14:20:04.4, a 1 s outside probe
timed out from 14:20:05 to 14:20:11, and the loop re-added the address at
14:20:14; in CI the same event cost 30 s. Every node stayed Ready. An address
from the drop-in stayed through two networkd restarts, a `netplan apply` and
a reboot with no probe lost.

**Do not undo:** do not bind a public address with `ip addr add` on a link
networkd manages, and do not bring back a loop that re-adds one: the loop
only turns an outage into a shorter one. Do
not move the address into a second netplan file: one that redefines
`ethernets.eth0` can drop the primary address, and netplan and cloud-init
never rewrite a networkd drop-in. The private-NIC guard
(`_private-net-guard.sh`) is a different case and stays: that address has an
owner, hc-utils' DHCP client, a networkd restart did not remove it on the
same rig, and the guard covers that client losing its lease.

**Guard:** `tests/unit/deploy/hand-added-address-census.test.ts` (every
hand-added address or route in the boot scripts and `src/` is listed with
its owner; no master binds one by hand),
`tests/integration/docker/floating-ip-networkd.test.ts` (on a real
systemd-networkd 259: a hand-added address goes at a restart, the boot
block's address stays, and the block fails the boot when eth0 has no unit or
the address never appears).
