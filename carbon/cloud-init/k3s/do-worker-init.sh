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

# The node-local registry runs on the master, at its private IP. It IS known
# at render time here (workers are rendered with the master already created --
# see digitalocean-k8s.js, M3 Task 5), so it is a template var (${master_ip}),
# NOT a metadata-derived runtime var like do-master-init.sh's (which has no
# master_ip to be given -- it IS the master).
REGISTRY_IP="${master_ip}"
# @include _k3s-registries.sh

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
# slot that ends the flags with its labels and taint (AGENT_ROLES in
# src/lib/iac/cloud-init.js).
_m k
# @include _k3s-install.sh
K3S_URL="https://${master_ip}:6443" K3S_TOKEN="${k3s_token}" k3s_install agent \
  --disable-default-registry-endpoint \
  --node-ip "$PRIVATE_IP" \
  --node-external-ip "$PUBLIC_IP" \
  --flannel-iface "eth1" \
  --kubelet-arg="cloud-provider=external" \
  --kubelet-arg="provider-id=digitalocean://$DROPLET_ID"@{role_flags}

# The database node's user data leaves this include out: the deploy
# installs the reporter there over SSH (AGENT_ROLES, cloud-init.js).
# @include _host-reporter.sh

echo "k3s @{role_name} installation complete!"
_m e
