#!/bin/bash
set -euo pipefail

# @include _boot-preamble.sh

# @include _host-firewall-off.sh
# @include _container-signals.sh
# @include _stable-flowlabel.sh

# The node-local registry runs on the master at 10.0.1.1, the private address
# the Pulumi program pins for it.
REGISTRY_IP=10.0.1.1
# @include _k3s-registries.sh

# Configure Floating IP on the OS so the kernel accepts packets destined for it.
# Hetzner routes the Floating IP to this server at the network level, but without
# a local address binding the kernel drops the packets.
# Use `ip addr add` instead of netplan - a separate netplan file that redefines
# ethernets.eth0 can override Hetzner's cloud-init config and drop the primary IP.
ip addr add ${floating_ip}/32 dev eth0 2>/dev/null || true

# Persist across reboots via a long-running systemd service (netplan-safe).
# Must be Type=simple (not oneshot) so it survives DHCP renewals - when networkd
# re-applies the cloud-init netplan config it can flush manually-added addresses.
# The loop re-adds the floating IP within 30 seconds if that happens.
cat > /etc/systemd/system/floating-ip.service << FIPEOF
[Unit]
Description=Maintain Hetzner Floating IP
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/bin/bash -c 'while true; do if ! ip addr show eth0 | grep -q "${floating_ip}"; then ip addr add ${floating_ip}/32 dev eth0 && echo "Floating IP re-added"; fi; sleep 30; done'
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
FIPEOF
systemctl daemon-reload
# `--now`, not a bare `enable`: enable only arms the unit for the NEXT boot, and
# these masters are not rebooted. Without it the `ip addr add` above is the only
# thing holding the address for the node's entire life, and the 30s re-add loop
# this block exists to install never runs - a netplan re-apply or a networkd
# DHCP-renewal flush then drops the Floating IP for good, taking public ingress
# down while every node stays Ready and kubectl looks clean.
# Same shape as _private-net-guard.sh, which enables THEN starts its watchdog.
systemctl enable --now floating-ip.service || true

# Node addresses: the public IP k3s installs with, and the private NIC.
# @include _hetzner-node-ips.sh

# The wait above only guards BOOT. Install the lifetime guard now that we have
# a working private NIC to record. Shared with worker-init.sh (and so the
# database node) via loadCloudInit's @include, so the copies cannot drift.
# @include _private-net-guard.sh

# Install the k3s master.
# The k3s token joins agents only: --agent-token, and no --token. It sits in
# every node's user data and in the stack's state, so it must not be the
# server token, which lets a machine join as another server and read the
# datastore, CA keys included. k3s makes that one itself, at random, on this
# box, and no second server ever joins
# (tests/integration/docker/k3s-agent-token.test.ts).
# --node-ip must be the PUBLIC IP so Hetzner CCM can match it against the Hetzner API
# and remove the node.cloudprovider.kubernetes.io/uninitialized taint.
# --flannel-iface routes pod-to-pod traffic over the private network.
# --advertise-address must be the PRIVATE IP (statically 10.0.1.1 - assigned by
# the Pulumi program's master ServerNetwork, same constant the database
# node and worker-init.sh join through). It steers BOTH (a) the in-cluster `kubernetes`
# Endpoints every pod's 10.43.0.1 DNATs to, and (b) the supervisor endpoint
# k3s agents dial for the apiserver→kubelet reverse tunnel (remotedialer).
# With the public IP here, both paths dial master-public:6443 - which the
# Hetzner firewall admits from OPERATOR CIDRs only since the H-2 closeout
# (c99f571) - so agent tunnels retry forever ("Failed to connect to proxy...
# connection timed out") and every kubectl exec/logs to a non-master node
# 502s, and any apiserver-dependent pod scheduled off-master is locked out.
# RCA 2026-07-17 e4 rig - the first real k8s deploy after the H-2 closeout
# (the Actions billing outage had suppressed e2e coverage of it).
# Private-sourced 6443 is admitted by the firewall's private-range rule, and
# CA-spawned workers get the tunnel for free (no public allowlisting).
# --system-default-registry: k3s system images come only from our ghcr mirror
# (registries.yaml above; K3S_SYSTEM_IMAGE_MIRRORS). Agents inherit it.
# --disable gateway-api-crd: nothing here uses the Gateway API, and its chart
# needs klipper-helm, which the mirror does not carry.
_m k
# @include _k3s-install.sh
k3s_install server \
  --disable-default-registry-endpoint \
  --cluster-init \
  --agent-token "${k3s_token}" \
  --tls-san "$PUBLIC_IP" \
  --tls-san "${floating_ip}" \
  --tls-san "10.0.1.1" \
  --node-ip "$PUBLIC_IP" \
  --node-external-ip "$PUBLIC_IP" \
  --advertise-address "10.0.1.1" \
  --flannel-iface "$PRIVATE_IFACE" \
  --disable traefik \
  --disable servicelb \
  --disable gateway-api-crd \
  --disable-cloud-controller \
  --system-default-registry "vibecarbon-system.invalid" \
  --flannel-backend=wireguard-native \
  --kubelet-arg="cloud-provider=external" \
  --write-kubeconfig-mode=600

# Wait for k3s to be ready (max 3 minutes - if it hasn't started by then, something is wrong)
# @include _k3s-ready-wait.sh

_m x

# Marker for vibecarbon's deployK3s waiter - set AFTER the CCM/CSI install
# below completes (see end of script). Keeps the early-readiness signal
# distinct from "fully provisioned and ready for app install."
#
# No Secret here: the CCM and the CSI controller read the Hetzner API token
# from kube-system/hcloud, which deployK3s applies from the operator's machine
# once the apiserver serves (applyCloudSecrets), so the token never rides in
# this user data. Their pods wait for it.

# @include _csi-image-mirror.sh

# Install Hetzner Cloud Controller Manager, its image on our mirror (Docker
# Hub rate-limits a fresh server's address) by the CSI install's rewrite.
# Use ccm.yaml (not ccm-networks.yaml) since k3s manages pod networking via flannel
# Retry up to 3 times - the download or the apply can fail if the API server is briefly unavailable
CCM_IMAGE_REWRITES="${ccm_image_rewrites}"
for i in 1 2 3; do
  csi_fetch_mirrored https://github.com/hetznercloud/hcloud-cloud-controller-manager/releases/download/v1.39.2/ccm.yaml /root/ccm.yaml "$CCM_IMAGE_REWRITES" \
    && kubectl apply -f /root/ccm.yaml && break
  echo "CCM install attempt $i failed, retrying in 10s..."
  sleep 10
done

# Install Hetzner CSI Driver, on our mirrors (csi_fetch_mirrored).
#
# The driver supports the latest three k8s minors, so it moves with
# INSTALL_K3S_VERSION. The FLOOR is v2.15.0, below which the volume label
# below does nothing. Both are asserted by
# tests/unit/deploy/k8s-image-mirrors.test.ts, which also re-derives the
# sig-storage sidecar tags src/lib/images.js mirrors - bump this URL and that
# fixture fails until the tags are re-derived too.
#
# Label every CSI-created volume with this project. Hetzner volumes are named
# pvc-<uuid> with no owner information; anything enumerating the (shared)
# Hetzner project - e2e sweeps especially - cannot otherwise attribute them.
# RCA 2026-07-18: a concurrent CI matrix's sweep deleted another live rig's
# volumes while they were legitimately DETACHED mid-reseed (db scaled to zero
# during the pilot-light reconverge), because "unattached pvc-*" was the only
# available heuristic. HCLOUD_VOLUME_EXTRA_LABELS makes the CSI controller
# stamp `project=<name>` on creation; sweeps filter on it (server parity -
# servers already carry the same label from the Pulumi program, which is also
# why the value is already known-valid to Hetzner's label validator).
#
# Volume labelling landed upstream in v2.14.0. The controller parses this into
# extra labels and stamps them on every CreateVolume (cmd/main.go ->
# internal/driver/controller.go), alongside the driver's own managed-by /
# pvc-name / pvc-namespace / pv-name defaults. Deleting the patch re-opens the
# attribution gap. It is built into the manifest before the one apply
# (csi_patch), so the controller never starts without it; it was a
# `kubectl set env` after the apply, which only warned when it failed.
CSI_PATCHES='- patch: |
    apiVersion: apps/v1
    kind: Deployment
    metadata: {name: hcloud-csi-controller, namespace: kube-system}
    spec: {template: {spec: {containers: [{name: hcloud-csi-driver, env: [{name: HCLOUD_VOLUME_EXTRA_LABELS, value: "project=${project_name}"}]}]}}}'
for i in 1 2 3; do
  csi_fetch_mirrored https://raw.githubusercontent.com/hetznercloud/csi-driver/v2.24.1/deploy/kubernetes/hcloud-csi.yml /root/csi-driver.yaml \
    && csi_patch /root/csi-driver.yaml "$CSI_PATCHES" \
    && kubectl apply -f /root/csi-driver.yaml && break
  echo "CSI install attempt $i failed, retrying in 10s..."
  sleep 10
done

echo "k3s master installation complete!"

# Final marker: vibecarbon's deployK3s polls for /tmp/k3s-ready before fetching
# kubeconfig + applying app manifests. Written here so the marker only fires
# after k3s + CCM + CSI are all in place - i.e., the cluster is ready for the
# token and real workloads, not just "k3s daemon is up."
_m e
touch /tmp/k3s-ready
