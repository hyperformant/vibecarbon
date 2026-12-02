# Configure containerd to mirror pulls for the local registry running on the
# master, at $REGISTRY_IP (the master's private address, which the including
# script sets first), and to pull k3s's own system images from our ghcr
# mirror. Cluster-autoscaler-spawned workers pull the app image from the
# master's registry on demand (sideload only reaches workers that exist at
# sideload time). k3s only reads /etc/rancher/k3s/registries.yaml on agent
# start, so this MUST land before the k3s install.
#
# Plain http://$REGISTRY_IP:5000 - the registry runs HTTP on the private
# network. Do NOT add `insecure_skip_verify: true` here: that flag only
# affects HTTPS endpoints, and recent k3s versions place it incorrectly when
# present (k3s-io/k3s#13215), which can break containerd config generation.
#
# The heredoc is unquoted so $REGISTRY_IP expands; nothing else in it may be
# shell-expandable (the census holds it to that).
mkdir -p /etc/rancher/k3s
cat > /etc/rancher/k3s/registries.yaml << REGEOF
mirrors:
  "$REGISTRY_IP:5000":
    endpoint:
      - "http://$REGISTRY_IP:5000"
  # k3s system images (--system-default-registry alias) from our ghcr mirror.
  # Never mirror docker.io here: namespace confusion. Why, and the rules for
  # this file (no shell-expandable characters): K3S_SYSTEM_IMAGE_MIRRORS in
  # src/lib/images.js.
  "vibecarbon-system.invalid":
    endpoint:
      - "https://ghcr.io"
    rewrite:
      "^rancher/mirrored-coredns-coredns$": "hyperformant/mirrored-coredns-coredns"
      "^rancher/local-path-provisioner$": "hyperformant/local-path-provisioner"
      "^rancher/mirrored-metrics-server$": "hyperformant/mirrored-metrics-server"
      "^rancher/mirrored-library-busybox$": "hyperformant/mirrored-library-busybox"
      "^rancher/mirrored-pause$": "hyperformant/mirrored-pause"
REGEOF
