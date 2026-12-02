#!/bin/bash
set -euo pipefail

# @include _boot-preamble.sh

# @include _linode-metadata.sh

# @include _host-firewall-off.sh
# @include _container-signals.sh
# @include _stable-flowlabel.sh

# The node-local registry runs on the master, at its private IP. The program
# fixes that VPC address (10.0.1.2), so it is known at render time and this
# node is created in parallel with the master, not after it. It is a template
# var (${master_ip}).
REGISTRY_IP="${master_ip}"
# @include _k3s-registries.sh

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
# slot that ends the flags with its labels and taint (AGENT_ROLES in
# src/lib/iac/cloud-init.js).
_m k
# @include _k3s-install.sh
K3S_URL="https://${master_ip}:6443" K3S_TOKEN="${k3s_token}" k3s_install agent \
  --disable-default-registry-endpoint \
  --node-ip "$PRIVATE_IP" \
  --node-external-ip "$PUBLIC_IP" \
  --flannel-iface "eth1" \
  --kubelet-arg="provider-id=linode://$NODE_ID"@{role_flags}

# The database node's user data leaves this include out: the deploy
# installs the reporter there over SSH (AGENT_ROLES, cloud-init.js).
# @include _host-reporter.sh

echo "k3s @{role_name} installation complete!"
_m e
