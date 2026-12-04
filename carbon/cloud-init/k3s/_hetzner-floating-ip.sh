# Bind the Hetzner Floating IP, the address the cluster's domain points at.
# Hetzner routes it to this server, and the kernel drops its packets until a
# local address holds it.
#
# systemd-networkd owns that address, through a drop-in for the unit that
# configures eth0. networkd removes every address it did not configure from a
# link it manages each time it restarts, and unattended-upgrades restarts it
# after a libc or systemd update: a hand-added address (`ip addr add`) went
# with it, and public ingress was dead until something put it back
# (docs/decisions/2026-12-04-systemd-networkd-owns-the-hetzner-floating-ip.md). An address networkd configures it keeps
# through its own restarts, `netplan apply` and a reboot, with nothing left
# running to watch it. A drop-in, not a second netplan file: netplan and
# cloud-init rewrite the unit, never its drop-in directory, and a second
# netplan file that redefines ethernets.eth0 can drop the primary address.
#
# The unit is read from networkd, not assumed: netplan names it after its own
# id for the interface (10-netplan-eth0.network on Hetzner's Ubuntu image).
FIP_UNIT=$(networkctl status eth0 2>/dev/null | sed -n 's/^ *Network File: *//p' || true)
if [ ! -f "$FIP_UNIT" ]; then
  echo "FATAL: systemd-networkd configures eth0 from no .network unit (got '$FIP_UNIT', expected the one netplan generates, /run/systemd/network/10-netplan-eth0.network); the Floating IP ${floating_ip} cannot be bound"
  exit 1
fi
FIP_DROPIN="/etc/systemd/network/$(basename "$FIP_UNIT").d/10-floating-ip.conf"
mkdir -p "$(dirname "$FIP_DROPIN")"
printf '[Address]\nAddress=%s/32\n' "${floating_ip}" > "$FIP_DROPIN"
networkctl reload
# networkd applies a reload on its own time, so wait for the address itself
# (it took 40 ms on systemd 259), and refuse to install a cluster whose
# public address is not bound.
FIP_BOUND=""
for _ in $(seq 1 30); do
  FIP_BOUND=$(ip -4 -o addr show dev eth0 to "${floating_ip}/32" 2>/dev/null || true)
  if [ -n "$FIP_BOUND" ]; then break; fi
  sleep 1
done
if [ -z "$FIP_BOUND" ]; then
  echo "FATAL: Floating IP ${floating_ip} is not on eth0 30 s after networkctl reload (drop-in $FIP_DROPIN for $FIP_UNIT)"
  exit 1
fi
echo "Floating IP ${floating_ip} bound on eth0 by systemd-networkd ($FIP_DROPIN)"
