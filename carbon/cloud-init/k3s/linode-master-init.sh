#!/bin/bash
set -euo pipefail

# @include _boot-preamble.sh

# @include _linode-metadata.sh

# @include _host-firewall-off.sh
# @include _container-signals.sh
# @include _stable-flowlabel.sh

# Configure containerd to mirror pulls for the local registry running on
# THIS master, to this master's OWN private IP. Cluster-autoscaler-spawned
# workers pull the app image from here on-demand (sideload only reaches
# workers that exist at sideload time). k3s only reads
# /etc/rancher/k3s/registries.yaml on agent start, so this MUST land
# before the k3s install step below. The private IP comes from the
# metadata fetch above, so it is a shell variable, not a template var.
#
# Plain http://$PRIVATE_IP:5000 -- the registry runs HTTP on the private
# network. Do NOT add `insecure_skip_verify: true` here: that flag only
# affects HTTPS endpoints, and recent k3s versions place it incorrectly
# when present (k3s-io/k3s#13215), which can break containerd config
# generation.
mkdir -p /etc/rancher/k3s
cat > /etc/rancher/k3s/registries.yaml << REGEOF
mirrors:
  "$PRIVATE_IP:5000":
    endpoint:
      - "http://$PRIVATE_IP:5000"
# @include _k3s-system-image-mirror.yaml
REGEOF

# Install the k3s master.
# The k3s token joins agents only: --agent-token, and no --token. It sits in
# every node's user data and in the stack's state, so it must not be the
# server token, which lets a machine join as another server and read the
# datastore, CA keys included. k3s makes that one itself, at random, on this
# box, and no second server ever joins
# (tests/integration/docker/k3s-agent-token.test.ts).
# --node-ip is this node's PRIVATE (VPC) IP and --node-external-ip its
# PUBLIC IP. --kubelet-arg=provider-id=linode://<id> is what the Linode CSI
# driver and k3s's embedded cloud controller read to identify the node. There
# is no Linode CCM here and no external cloud-provider mode: k3s's own embedded
# cloud controller keeps the preset providerID and clears the uninitialized
# taint. --flannel-iface=eth1 pins pod-to-pod (VXLAN) traffic to the VPC
# interface; no --flannel-backend flag (vxlan default).
# --advertise-address is the PRIVATE IP: it's what every pod's 10.43.0.1
# Endpoints DNATs to, and what agents dial for the apiserver<->kubelet
# reverse tunnel. --tls-san covers the public and private IPs only: the
# stable ingress address terminates at traefik on 80/443, never at the k8s
# API port.
# --disable=servicelb: ingress is routed by us, and we never create a
# `type: LoadBalancer` Service, so k3s's bundled klipper servicelb is dead
# weight -- disabling it avoids klipper racing on hostPorts.
# --system-default-registry: k3s system images come only from our ghcr mirror
# (registries.yaml above; K3S_SYSTEM_IMAGE_MIRRORS). Agents inherit it.
_m k
K3S_INSTALL_OK=false
for attempt in 1 2 3 4 5; do
  if curl -sfL --max-time 120 --retry 3 --retry-delay 10 https://get.k3s.io | INSTALL_K3S_VERSION="${k3s_version}" sh -s - server \
      --disable-default-registry-endpoint \
      --cluster-init \
      --agent-token "${k3s_token}" \
      --tls-san "$PUBLIC_IP" \
      --tls-san "$PRIVATE_IP" \
      --node-ip "$PRIVATE_IP" \
      --node-external-ip "$PUBLIC_IP" \
      --advertise-address "$PRIVATE_IP" \
      --flannel-iface "eth1" \
      --disable traefik \
      --disable=servicelb \
      --disable gateway-api-crd \
      --system-default-registry "vibecarbon-system.invalid" \
      --kubelet-arg="provider-id=linode://$NODE_ID" \
      --write-kubeconfig-mode=600; then
    K3S_INSTALL_OK=true
    break
  fi
  echo "k3s install attempt $attempt failed (likely transient GitHub/CDN issue), retrying in 20s..."
  sleep 20
done
if [ "$K3S_INSTALL_OK" != "true" ]; then
  echo "k3s install failed after 5 attempts -- check GitHub CDN status" >&2
  exit 1
fi

# Wait for k3s to be ready (max 3 minutes -- if it hasn't started by then, something is wrong)
# @include _k3s-ready-wait.sh

_m x

# The ready marker (end of script) is written AFTER the CSI driver and the
# StorageClass are in place. The CSI controller reads the Linode API token
# from Secret kube-system/linode (key `token`), which deployK3s applies from
# the operator's machine once the apiserver serves (applyCloudSecrets),
# before the app install, so the token never rides in this user data and no
# volume is asked for before the driver can make one.

# @include _csi-image-mirror.sh

# Install the Linode Block Storage CSI driver from its pinned release asset
# (v1.1.5; its images are pinned inside the asset), on our mirrors
# (csi_fetch_mirrored). Its node plugin tolerates
# every taint, so the tainted dedicated=db node needs no patch. Retry --
# the download or kubectl apply can fail if GitHub or the API server is
# briefly unavailable.
CSI_INSTALL_OK=false
for i in 1 2 3; do
  if csi_fetch_mirrored https://github.com/linode/linode-blockstorage-csi-driver/releases/download/v1.1.5/linode-blockstorage-csi-driver-v1.1.5.yaml /root/csi-driver.yaml \
    && kubectl apply -f /root/csi-driver.yaml; then
    CSI_INSTALL_OK=true
    break
  fi
  echo "CSI driver install attempt $i failed, retrying in 10s..."
  sleep 10
done
if [ "$CSI_INSTALL_OK" != "true" ]; then
  echo "FATAL: could not install the Linode CSI driver after 3 attempts -- no volume could be provisioned" >&2
  exit 1
fi

# Our own StorageClass: the shipped ones are untagged and default to Retain.
# volumeTags carries the project tag, rendered by the provider's encodeLabel
# (the encoding the destroy sweep matches, within Linode's 50-character tag
# cap), so every volume the driver creates can be found and removed with its
# project.
SC_APPLIED=false
for i in 1 2 3; do
  if kubectl apply -f - << SCEOF
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: linode-block-storage-vibecarbon
provisioner: linodebs.csi.linode.com
reclaimPolicy: Delete
allowVolumeExpansion: true
volumeBindingMode: WaitForFirstConsumer
parameters:
  linodebs.csi.linode.com/volumeTags: "${project_tag}"
SCEOF
  then
    SC_APPLIED=true
    break
  fi
  echo "StorageClass apply attempt $i failed, retrying in 10s..."
  sleep 10
done
if [ "$SC_APPLIED" != "true" ]; then
  echo "FATAL: could not apply the linode-block-storage-vibecarbon StorageClass after 3 attempts" >&2
  exit 1
fi

echo "k3s master installation complete!"

# Final marker: vibecarbon's deployK3s waiter polls for /tmp/k3s-ready
# before fetching kubeconfig + applying app manifests.
_m e
touch /tmp/k3s-ready
