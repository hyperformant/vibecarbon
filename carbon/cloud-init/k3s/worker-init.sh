#!/bin/bash
set -euo pipefail

# @include _boot-preamble.sh

# @include _host-firewall-off.sh
# @include _container-signals.sh
# @include _stable-flowlabel.sh
# @include _hetzner-network-once.sh

# The node-local registry runs on the master at 10.0.1.1, the private address
# the Pulumi program pins for it.
REGISTRY_IP=10.0.1.1
# @include _k3s-registries.sh

# Node addresses: the public IP k3s installs with, and the private NIC.
# The private NIC must be up BEFORE the master-readyz probe below, because
# that probe uses the master's private IP (10.0.1.1) - unreachable until our
# private NIC is up. Workers stuck in master-readyz with no private NIC was the
# failure mode in k8s-ha 2026-05-01 deploy run (yir52p, primary-worker-1): hung
# 600s in "Master not ready yet..." while enp7s0 sat in state DOWN with no IP.
# @include _hetzner-node-ips.sh

# The wait above only guards BOOT. Install the lifetime guard now that we have
# a working private NIC to record. This same file is the cluster-autoscaler's
# node template (renderCarbonAutoscalerConfig), so CA-spawned workers - the
# node class with no render-time IP - are covered by the same code path.
# @include _private-net-guard.sh

_m w
# Wait for master k3s API to be ready before joining (uses private IP - must
# come AFTER private-NIC bring-up above).
# @include _master-api-wait.sh

# Install k3s agent with pre-shared token.
# --node-ip must be the PUBLIC IP so Hetzner CCM can match it (see master-init.sh).
# The database node runs this same install: loadCloudInit fills the role
# slot that ends the flags with its labels and taint (AGENT_ROLES in
# src/lib/iac/cloud-init.js).
_m k
# @include _k3s-install.sh
K3S_URL="https://${master_ip}:6443" K3S_TOKEN="${k3s_token}" k3s_install agent \
  --disable-default-registry-endpoint \
  --node-ip "$PUBLIC_IP" \
  --node-external-ip "$PUBLIC_IP" \
  --flannel-iface "$PRIVATE_IFACE" \
  --kubelet-arg="cloud-provider=external"@{role_flags}

# The database node's user data leaves this include out: the deploy
# installs the reporter there over SSH (AGENT_ROLES, cloud-init.js).
# @include _host-reporter.sh

echo "k3s @{role_name} installation complete!"
_m e
