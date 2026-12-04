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
# The program sets each instance's hostname, unique in the cluster; apply it
# here so a reboot keeps it.
if ! echo "$NODE_NAME" | grep -qE '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'; then
  echo "FATAL: Vultr hostname \"$NODE_NAME\" is not a valid Kubernetes node name (lowercase letters, digits and hyphens, at most 63 characters)" >&2
  exit 1
fi
hostnamectl set-hostname "$NODE_NAME"
echo "Node name: $NODE_NAME"

# @include _host-firewall-off.sh
# @include _container-signals.sh
# @include _stable-flowlabel.sh

# The node-local registry runs on THIS master, at its OWN private IP. It comes
# from the metadata read above, so it is a shell variable, not a template var.
REGISTRY_IP="$PRIVATE_IP"
# @include _k3s-registries.sh

# Install the k3s master.
# The k3s token joins agents only: --agent-token, and no --token. It sits in
# every node's user data and in the stack's state, so it must not be the
# server token, which lets a machine join as another server and read the
# datastore, CA keys included. k3s makes that one itself, at random, on this
# box, and no second server ever joins
# (tests/integration/docker/k3s-agent-token.test.ts).
# --node-ip is this node's PRIVATE (VPC) IP and --node-external-ip its
# PUBLIC IP. --kubelet-arg=provider-id=vultr://<instance-v2-id> is what the
# Vultr CSI driver and k3s's embedded cloud controller read to identify the
# node. There is no Vultr CCM here and no external cloud-provider mode: k3s's
# own embedded cloud controller keeps the preset providerID and clears the
# uninitialized taint. --flannel-iface pins pod-to-pod (VXLAN) traffic to the
# VPC interface found above; flannel keeps its default backend, vxlan.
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
# @include _k3s-install.sh
k3s_install server \
  --disable-default-registry-endpoint \
  --cluster-init \
  --agent-token "${k3s_token}" \
  --tls-san "$PUBLIC_IP" \
  --tls-san "$PRIVATE_IP" \
  --node-ip "$PRIVATE_IP" \
  --node-external-ip "$PUBLIC_IP" \
  --advertise-address "$PRIVATE_IP" \
  --flannel-iface "$PRIVATE_IFACE" \
  --disable traefik \
  --disable=servicelb \
  --disable gateway-api-crd \
  --system-default-registry "vibecarbon-system.invalid" \
  --kubelet-arg="provider-id=vultr://$NODE_ID" \
  --write-kubeconfig-mode=600

# Wait for k3s to be ready (max 3 minutes -- if it hasn't started by then, something is wrong)
# @include _k3s-ready-wait.sh

_m x

# The ready marker (end of script) is written AFTER the CSI driver and the
# StorageClass are in place. The CSI controller reads the Vultr API key from
# Secret kube-system/vultr-csi (key `api-key`), which deployK3s applies from
# the operator's machine once the apiserver serves (applyCloudSecrets), before
# the app install, so the key never rides in this user data and no volume is
# asked for before the driver can make one. Each step below retries (GitHub
# or the API server can be briefly unavailable) and stops the boot when its
# tries run out: a cluster that cannot provision or mount a volume must never
# report ready.

# @include _csi-image-mirror.sh

# The driver's manifest holds two VolumeSnapshotClasses, and k3s ships no
# snapshot CRDs, so without these its apply fails every time. They are the
# ones upstream's install docs name, at the snapshotter sidecar's version. No
# snapshot controller: nothing here takes a VolumeSnapshot. CRDs run no pod,
# so they name no image to mirror.
# These CRDs follow the snapshotter sidecar's version and do not hold k3s.
CSI_CRDS_OK=false
for i in 1 2 3; do
  if kubectl apply -f https://raw.githubusercontent.com/kubernetes-csi/external-snapshotter/v8.4.0/client/config/crd/snapshot.storage.k8s.io_volumesnapshotclasses.yaml \
    && kubectl apply -f https://raw.githubusercontent.com/kubernetes-csi/external-snapshotter/v8.4.0/client/config/crd/snapshot.storage.k8s.io_volumesnapshotcontents.yaml \
    && kubectl apply -f https://raw.githubusercontent.com/kubernetes-csi/external-snapshotter/v8.4.0/client/config/crd/snapshot.storage.k8s.io_volumesnapshots.yaml \
    && kubectl wait --for=condition=established --timeout=60s \
      crd/volumesnapshotclasses.snapshot.storage.k8s.io \
      crd/volumesnapshotcontents.snapshot.storage.k8s.io \
      crd/volumesnapshots.snapshot.storage.k8s.io; then
    CSI_CRDS_OK=true
    break
  fi
  echo "Snapshot CRD install attempt $i failed, retrying in 10s..."
  sleep 10
done
if [ "$CSI_CRDS_OK" != "true" ]; then
  echo "FATAL: could not install the snapshot CRDs after 3 attempts -- the Vultr CSI driver's manifest cannot apply without them" >&2
  exit 1
fi

# Install the Vultr CSI driver (v0.19.1; its images are pinned inside the
# manifest, a file in the driver's repo at the tag), on our mirrors
# (csi_fetch_mirrored), with two changes to upstream's pod templates built
# into the manifest before the one apply (csi_patch), so a version bump still
# starts from upstream's file and no pod is ever made from its template.
#
# csi-vultr-node, the node plugin, ships with no tolerations, so it never
# runs on the db node (tainted dedicated=db:NoSchedule at join). That node's
# CSINode then never gets the driver's `region` topology key, and the db's
# volume, whose PV requires it, can never attach there: the db pod waits
# Pending for good. A single bare {operator: Exists} tolerates every taint.
#
# csi-vultr-controller, the controller StatefulSet, ships 2 replicas with
# REQUIRED pod anti-affinity on the hostname. A cluster with one schedulable
# node (a pilot-light standby: the master plus a db node tainted
# dedicated=db:NoSchedule, no workers; any primary scaled to 0 workers) can
# seat one replica, and the second waits Pending for good, so kube-system
# never reads fully up (run 46783862586: "kube-system 6/7"). The same term as
# PREFERRED still spreads the two replicas across nodes whenever there is room,
# which is the point of two: a StatefulSet pod on a dead node is not replaced
# until the node is gone, so the replica on another node keeps attach and
# detach working when a worker dies. We do not tolerate the db taint instead:
# the controller has no business on the db node. The null drops the required
# term. It was a kubectl patch after the apply until run 47266814350: pod 0
# already existed with the required term, the scheduler holds a newcomer to an
# EXISTING pod's required anti-affinity, and an OrderedReady StatefulSet never
# rolls pod 0 while pod 1 is not Ready, so the standby still read 6/7.
CSI_PATCHES='- patch: |
    apiVersion: apps/v1
    kind: DaemonSet
    metadata: {name: csi-vultr-node, namespace: kube-system}
    spec: {template: {spec: {tolerations: [{operator: Exists}]}}}
- patch: |
    apiVersion: apps/v1
    kind: StatefulSet
    metadata: {name: csi-vultr-controller, namespace: kube-system}
    spec: {template: {spec: {affinity: {podAntiAffinity: {requiredDuringSchedulingIgnoredDuringExecution: null, preferredDuringSchedulingIgnoredDuringExecution: [{weight: 100, podAffinityTerm: {labelSelector: {matchLabels: {app: csi-vultr-controller}}, topologyKey: kubernetes.io/hostname}}]}}}}}'
CSI_INSTALL_OK=false
for i in 1 2 3; do
  if csi_fetch_mirrored https://raw.githubusercontent.com/vultr/vultr-csi/v0.19.1/docs/releases/v0.19.1.yml /root/csi-driver.yaml \
    && csi_patch /root/csi-driver.yaml "$CSI_PATCHES" \
    && { ! grep -q requiredDuringSchedulingIgnoredDuringExecution /root/csi-driver.yaml || { echo "FATAL: the Vultr CSI manifest still requires its replicas on separate nodes after the patch -- the second would wait Pending for good on a cluster with one schedulable node" >&2; exit 1; }; } \
    && kubectl apply -f /root/csi-driver.yaml; then
    CSI_INSTALL_OK=true
    break
  fi
  echo "CSI driver install attempt $i failed, retrying in 10s..."
  sleep 10
done
if [ "$CSI_INSTALL_OK" != "true" ]; then
  echo "FATAL: could not install the Vultr CSI driver after 3 attempts -- no volume could be provisioned" >&2
  exit 1
fi

# Our own StorageClass: the driver's classes bind a volume before its pod is
# scheduled. NVMe block storage (sold in every region k8s runs in; HDD is
# not), Delete reclaim, expandable, bound in the region and on the node the
# pod lands on. Vultr block volumes take no tags.
SC_APPLIED=false
for i in 1 2 3; do
  if kubectl apply -f - << SCEOF
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: vultr-block-storage-vibecarbon
provisioner: block.csi.vultr.com
reclaimPolicy: Delete
allowVolumeExpansion: true
volumeBindingMode: WaitForFirstConsumer
parameters:
  storage_type: "block"
  disk_type: "nvme"
SCEOF
  then
    SC_APPLIED=true
    break
  fi
  echo "StorageClass apply attempt $i failed, retrying in 10s..."
  sleep 10
done
if [ "$SC_APPLIED" != "true" ]; then
  echo "FATAL: could not apply the vultr-block-storage-vibecarbon StorageClass after 3 attempts" >&2
  exit 1
fi

echo "k3s master installation complete!"

# Final marker: vibecarbon's deployK3s waiter polls for /tmp/k3s-ready
# before fetching kubeconfig + applying app manifests.
_m e
touch /tmp/k3s-ready
