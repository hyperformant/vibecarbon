#!/bin/bash
set -euo pipefail

# @include _boot-preamble.sh

# Node identity via DigitalOcean's metadata service -- see do-master-init.sh
# for the full comment on why this needs no interface-name discovery and
# no post-boot-attach race (M3 dossier SS3/SS4). Still bound the retry and
# FATAL on empty metadata: never install k3s with an empty --node-ip.
# @include _do-metadata.sh

# @include _host-firewall-off.sh
# @include _container-signals.sh
# @include _stable-flowlabel.sh

# Configure containerd to mirror pulls for the local registry running on
# the master, to the master's private IP. The master's private IP IS
# known at render time here (workers are rendered with the master already
# created -- see digitalocean-k8s.js, M3 Task 5), so this is a template
# var (${master_ip}) exactly like worker-init.sh's own registry mirror,
# NOT a metadata-derived runtime var like do-master-init.sh's mirror block
# (which has no master_ip to be given -- it IS the master).
#
# Plain http://${master_ip}:5000 -- the registry runs HTTP on the private
# network. Do NOT add `insecure_skip_verify: true` (see do-master-init.sh).
mkdir -p /etc/rancher/k3s
cat > /etc/rancher/k3s/registries.yaml << REGEOF
mirrors:
  "${master_ip}:5000":
    endpoint:
      - "http://${master_ip}:5000"
# @include _k3s-system-image-mirror.yaml
REGEOF

_m w
# Wait for master k3s API to be ready before joining (private IP -- see
# do-master-init.sh's install comment for why --node-ip there is the
# private IP; the API is reachable over the VPC with no public-vs-private
# firewall tension to route around).
# @include _master-api-wait.sh

# Install k3s agent with pre-shared token.
# --node-ip is this node's PRIVATE (VPC) IP -- see do-master-init.sh's
# k3s-install comment for why this provider's --node-ip carries none of
# worker-init.sh's public-vs-firewall tension. --kubelet-arg=provider-id
# pre-seeds the CCM's node<->droplet match (same rationale as the
# master). --flannel-iface pins pod-to-pod traffic to the VPC interface;
# no --flannel-backend flag (vxlan default -- see do-master-init.sh).
# The database node runs this same install: loadCloudInit fills the role
# slots on the lines below with its labels and taint and its name in the
# log lines (AGENT_ROLES in src/lib/iac/cloud-init.js).
_m k
K3S_INSTALL_OK=false
for attempt in 1 2 3 4 5; do
  if curl -sfL --max-time 120 --retry 3 --retry-delay 10 https://get.k3s.io | INSTALL_K3S_VERSION="${k3s_version}" K3S_URL="https://${master_ip}:6443" K3S_TOKEN="${k3s_token}" sh -s - agent \
      --disable-default-registry-endpoint \
      --node-ip "$PRIVATE_IP" \
      --node-external-ip "$PUBLIC_IP" \
      --flannel-iface "eth1" \
      --kubelet-arg="cloud-provider=external" \
      --kubelet-arg="provider-id=digitalocean://$DROPLET_ID"@{role_flags}; then
    K3S_INSTALL_OK=true
    break
  fi
  echo "k3s @{role_label} install attempt $attempt failed (likely transient GitHub/CDN issue), retrying in 20s..."
  sleep 20
done
if [ "$K3S_INSTALL_OK" != "true" ]; then
  echo "k3s @{role_label} install failed after 5 attempts -- check GitHub CDN status" >&2
  exit 1
fi

# The database node's user data leaves this include out: the deploy
# installs the reporter there over SSH (AGENT_ROLES, cloud-init.js).
# @include _host-reporter.sh

echo "k3s @{role_name} installation complete!"
_m e
