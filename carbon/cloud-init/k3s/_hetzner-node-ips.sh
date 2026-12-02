# A Hetzner node's addresses for k3s: PUBLIC_IP, and PRIVATE_IFACE and
# PRIVATE_IP once the private network is up. Shared by master-init.sh and
# worker-init.sh (and so the database node).
#
# Fetch the public IPv4 robustly: k3s installs with --node-ip "$PUBLIC_IP",
# and the Hetzner CCM matches the node against the API by this IP to clear the
# node.cloudprovider.kubernetes.io/uninitialized taint. The metadata service can
# be slow/empty on first boot - a single curl that returns "" silently installs
# k3s with `--node-ip ""`, leaving the node InternalIP=<none> and breaking
# control-plane<->kubelet comms (RCA 2026-06-23, ash/US: cert-manager-webhook
# never became Ready because its node was unreachable). Retry the metadata
# endpoint, fall back to the default-route source address, and FAIL the provision
# rather than install a node with an empty node-ip.
PUBLIC_IP=""
for i in $(seq 1 30); do
  PUBLIC_IP=$(curl -sf --max-time 5 http://169.254.169.254/hetzner/v1/metadata/public-ipv4 || true)
  if echo "$PUBLIC_IP" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then break; fi
  PUBLIC_IP=""
  sleep 2
done
if [ -z "$PUBLIC_IP" ]; then
  echo "Metadata public-ipv4 unavailable after retries - deriving from default route"
  PUBLIC_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | grep -oP 'src \K[\d.]+' || true)
fi
if ! echo "$PUBLIC_IP" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "FATAL: could not determine public IPv4 for --node-ip; refusing to install k3s with an empty node-ip"
  exit 1
fi
echo "Public IP: $PUBLIC_IP"

# Wait for the private network interface (10.0.x.x) to be assigned.
# Hetzner attaches the private network after the server boots, so the interface
# may not exist yet when cloud-init runs. grep exits 1 if no match, which kills
# the script under set -euo pipefail - so we retry with || true.
PRIVATE_IFACE=""
RETRY_COUNT=0
MAX_RETRIES=120
echo "Waiting for private network interface..."
while [ -z "$PRIVATE_IFACE" ] && [ $RETRY_COUNT -lt $MAX_RETRIES ]; do
  PRIVATE_IFACE=$(ip -4 addr show | grep 'inet 10\.0\.' | awk '{print $NF}' || true)
  if [ -z "$PRIVATE_IFACE" ]; then
    PASS_SLEEP=5
    # From the first miss (no 10.0.x.x address yet), actively ask dhcpcd for a
    # lease on any unmanaged enp* NIC. Hetzner ships dhcpcd-base + auto-starts
    # dhcpcd at boot, but it races with the post-boot Hetzner private-network
    # attachment. When dhcpcd loses the race the interface stays DOWN and no
    # IP is ever requested - `dhcpcd -1 <iface>` obtains the lease idempotently.
    # Ask on EVERY pass, not once: this starts ~5 s in, when the NIC can exist
    # while the attachment or DHCP is still settling, and one failed attempt
    # would leave nothing requesting a lease. -t 4 bounds each attempt and a pass
    # that asked sleeps 1 s, so the pass stays near the 5 s cadence (the worst
    # case near 600 s); MAX_RETRIES bounds the whole wait. -A skips dhcpcd's
    # ARP duplicate-address probe, which takes 6-7 s and outlasts -t 4 (every
    # attempt died mid-probe on real dhcpcd 10.0.6). Hetzner assigns these
    # addresses, so the probe adds nothing; -A also disables IPv4LL.
    # Skipped when dhcpcd is missing.
    if [ $RETRY_COUNT -ge 1 ] && command -v dhcpcd >/dev/null 2>&1; then
      CANDIDATE=$(ip -o link show 2>/dev/null | awk -F': ' '/^[0-9]+: en[a-z]+[0-9]+s[0-9]+/ {print $2}' | grep -v '^eth' | head -1 || true)
      if [ -n "$CANDIDATE" ]; then
        echo "Private NIC $CANDIDATE has no lease yet - asking dhcpcd (attempt $RETRY_COUNT)"
        ip link set "$CANDIDATE" up 2>&1 || true
        dhcpcd -1 -A -t 4 "$CANDIDATE" 2>&1 | sed 's/^/  dhcpcd: /' || true
        PASS_SLEEP=1
      fi
    fi
    if [ $((RETRY_COUNT % 12)) -eq 0 ]; then
      echo "Private interface not ready yet... ($RETRY_COUNT/$MAX_RETRIES)"
    fi
    RETRY_COUNT=$((RETRY_COUNT + 1))
    sleep "$PASS_SLEEP"
  fi
done
if [ -z "$PRIVATE_IFACE" ]; then
  echo "FATAL: Private network interface not found after $MAX_RETRIES retries"
  echo "Hetzner private network may not be attached to this server."
  exit 1
fi
echo "Private interface: $PRIVATE_IFACE"
PRIVATE_IP=$(ip -4 addr show "$PRIVATE_IFACE" 2>/dev/null | grep -oP 'inet \K[\d.]+' || echo "")
