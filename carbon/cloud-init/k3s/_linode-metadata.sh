# Node identity via Linode's Metadata Service (169.254.169.254). Two calls
# to get a token (PUT, 1 h expiry) and then plain-text reads of /v1/instance
# and /v1/network (`key: value` lines, no jq needed). The VPC address is on
# eth1 from the initrd and in the metadata from bootcmd, so it is there by
# the time this script runs; the retry only covers a slow metadata answer.
# The token is fetched once and reused: the service rate-limits requests.
# Still bound the retry and FATAL on empty metadata: never install k3s with
# an empty --node-ip.
METADATA_TOKEN=""
for i in $(seq 1 15); do
  METADATA_TOKEN=$(curl -sf --max-time 5 -X PUT -H "Metadata-Token-Expiry-Seconds: 3600" http://169.254.169.254/v1/token || true)
  if [ -n "$METADATA_TOKEN" ]; then
    break
  fi
  sleep 2
done

fetch_metadata() {
  local path="$1"
  local val=""
  for i in $(seq 1 15); do
    val=$(curl -sf --max-time 5 -H "Metadata-Token: $METADATA_TOKEN" "http://169.254.169.254/v1/$path" || true)
    if [ -n "$val" ]; then
      break
    fi
    sleep 2
  done
  echo "$val"
}

# Value of one `key: value` line, with any /32 suffix dropped.
metadata_value() {
  echo "$1" | sed -n "s/^$2: *//p" | head -n 1 | sed 's|/.*$||'
}

INSTANCE_META=$(fetch_metadata "instance")
NETWORK_META=$(fetch_metadata "network")

PUBLIC_IP=$(metadata_value "$NETWORK_META" "ipv4.public")
if ! echo "$PUBLIC_IP" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "FATAL: could not determine public IPv4 from Linode metadata; refusing to install k3s with an empty node-external-ip"
  exit 1
fi
echo "Public IP: $PUBLIC_IP"

PRIVATE_IP=$(metadata_value "$NETWORK_META" "ipv4.vpc")
if ! echo "$PRIVATE_IP" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "FATAL: could not determine private VPC IPv4 from Linode metadata; refusing to install k3s with an empty node-ip"
  exit 1
fi
echo "Private IP: $PRIVATE_IP"

NODE_ID=$(metadata_value "$INSTANCE_META" "id")
if ! echo "$NODE_ID" | grep -qE '^[0-9]+$'; then
  echo "FATAL: could not determine Linode id from Linode metadata; refusing to install k3s without a provider-id"
  exit 1
fi
echo "Linode ID: $NODE_ID"

# Linode boots every image as "localhost", and k3s names the node after the
# hostname, so every node would register as the same node (live 2026-11-08:
# the master read the worker's address off that one node and crash-looped).
# Name the host after its Linode label, which is unique in the account.
# A reboot keeps it.
NODE_NAME=$(metadata_value "$INSTANCE_META" "label")
if ! echo "$NODE_NAME" | grep -qE '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'; then
  echo "FATAL: Linode label \"$NODE_NAME\" is not a valid Kubernetes node name (lowercase letters, digits and hyphens, at most 63 characters)"
  exit 1
fi
hostnamectl set-hostname "$NODE_NAME"
echo "Node name: $NODE_NAME"
