#!/bin/bash
set -euo pipefail

# @include _boot-preamble.sh

# @include _linode-metadata.sh

# @include _host-firewall-off.sh
# @include _container-signals.sh
# @include _stable-flowlabel.sh

# Configure containerd to mirror pulls for the local registry running on
# the master, at the master's private IP. The program fixes that VPC address
# (10.0.1.2), so it is known at render time and this node is created in
# parallel with the master, not after it. It is a template var (${master_ip}).
#
# Plain http://${master_ip}:5000 -- the registry runs HTTP on the private
# network. Do NOT add `insecure_skip_verify: true` (see linode-master-init.sh).
mkdir -p /etc/rancher/k3s
cat > /etc/rancher/k3s/registries.yaml << REGEOF
mirrors:
  "${master_ip}:5000":
    endpoint:
      - "http://${master_ip}:5000"
# @include _k3s-system-image-mirror.yaml
REGEOF

_m w
# Wait for the master k3s API (private IP, over the VPC) before joining.
# @include _master-api-wait.sh

# --node-ip is this node's PRIVATE (VPC) IP and --node-external-ip its
# PUBLIC IP. --kubelet-arg=provider-id=linode://<id> is what the Linode CSI
# driver and k3s's embedded cloud controller read to identify the node. There
# is no Linode CCM here and no external cloud-provider mode: k3s's own embedded
# cloud controller keeps the preset providerID and clears the uninitialized
# taint. --flannel-iface=eth1 pins pod-to-pod (VXLAN) traffic to the VPC
# interface; no --flannel-backend flag (vxlan default).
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
      --kubelet-arg="provider-id=linode://$NODE_ID"@{role_flags}; then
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
