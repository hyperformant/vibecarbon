# 2026-12-04: cloud-init reads a Hetzner k8s node's network settings once (#737)

A Hetzner k8s node writes
`/etc/cloud/cloud.cfg.d/99-vibecarbon-network-once.cfg` at first boot
(`carbon/cloud-init/k3s/_hetzner-network-once.sh`, included by `master-init.sh`
and `worker-init.sh`): cloud-init applies network settings when the server is
new and when a NIC is attached, and no longer at every boot.

**Why:** measured on a kept Hetzner k8s rig on 2026-12-04. The Hetzner
datasource re-reads the network settings at every boot, over DHCP on the
public NIC, in cloud-init's first stage. The Ubuntu 26.04 image names that NIC
`enp1s0` in its initrd and `eth0` after it, and cloud-init starts the DHCP
client in between. The client lost the NIC ("interface departed") and waited
its full 30 s in 4 of 11 master restarts, with k3s ordered after it: 73 to
76 s of downtime against 43 to 46 s. In the other restarts it either won the
race or failed at once ("interface not found", "failed stage init-local").
With the file, 14 of 14 restarts ran no DHCP in that stage, logged no failed
stage, started k3s 7 s after the kernel, and kept the public, Floating and
private addresses.

**Do not undo:** do not list `boot` in the file again to "refresh" a server's
network: nothing changes it between boots, and the refresh is the race. The
other four providers and Hetzner compose servers were not measured, so they
do not carry the file; measure before copying it. Linode's image boots with
`net.ifnames=0`, so its NIC is never renamed.

**Guard:** `tests/unit/deploy/hetzner-network-once.test.ts`,
`tests/unit/iac/cloud-init-include.test.ts`.
