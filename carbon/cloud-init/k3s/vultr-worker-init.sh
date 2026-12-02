#!/bin/bash
set -euo pipefail

# @include _boot-preamble.sh

# Node identity from Vultr's metadata service: the public and VPC addresses,
# the instance id and the hostname, and the kernel interface that holds the
# VPC address (cloud-init configured it from the same metadata before this
# script runs). It refuses to go on without any of them: never install k3s
# with an empty --node-ip.
# @include _vultr-metadata.sh
echo "Public IP: $PUBLIC_IP"
echo "Private IP: $PRIVATE_IP on $PRIVATE_IFACE"
echo "Instance ID: $NODE_ID"

# k3s names the node after the hostname, so it must be a valid node name.
# Its creator (the program, or the autoscaler) sets each instance's hostname,
# unique in the cluster; apply it here so a reboot keeps it.
if ! echo "$NODE_NAME" | grep -qE '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'; then
  echo "FATAL: Vultr hostname \"$NODE_NAME\" is not a valid Kubernetes node name (lowercase letters, digits and hyphens, at most 63 characters)" >&2
  exit 1
fi
hostnamectl set-hostname "$NODE_NAME"
echo "Node name: $NODE_NAME"

# @include _host-firewall-off.sh
# @include _container-signals.sh
# @include _stable-flowlabel.sh

# The node-local registry runs on the master, at its private IP. Vultr assigns
# VPC addresses, so this node is rendered with the master already created and
# its VPC address read back; it is a template var (${master_ip}).
REGISTRY_IP="${master_ip}"
# @include _k3s-registries.sh

_m w
# Wait for the master k3s API (private IP, over the VPC) before joining.
# @include _master-api-wait.sh

# --node-ip is this node's PRIVATE (VPC) IP and --node-external-ip its
# PUBLIC IP. --kubelet-arg=provider-id=vultr://<instance-v2-id> is what the
# Vultr CSI driver and k3s's embedded cloud controller read to identify the
# node. There is no Vultr CCM here and no external cloud-provider mode: k3s's
# own embedded cloud controller keeps the preset providerID and clears the
# uninitialized taint. --flannel-iface pins pod-to-pod (VXLAN) traffic to the
# VPC interface found above; flannel keeps its default backend, vxlan.
# The database node runs this same install: loadCloudInit fills the role
# slot that ends the flags with its labels and taint (AGENT_ROLES in
# src/lib/iac/cloud-init.js).
_m k
# @include _k3s-install.sh
K3S_URL="https://${master_ip}:6443" K3S_TOKEN="${k3s_token}" k3s_install agent \
  --disable-default-registry-endpoint \
  --node-ip "$PRIVATE_IP" \
  --node-external-ip "$PUBLIC_IP" \
  --flannel-iface "$PRIVATE_IFACE" \
  --kubelet-arg="provider-id=vultr://$NODE_ID"@{role_flags}

# The database node's user data leaves this include out: the deploy
# installs the reporter there over SSH (AGENT_ROLES, cloud-init.js).
# @include _host-reporter.sh

echo "k3s @{role_name} installation complete!"
_m e
