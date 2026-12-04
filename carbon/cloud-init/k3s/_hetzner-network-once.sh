# Hetzner network settings, read once - SHARED SNIPPET (loadCloudInit's
# `# @include`). cloud-init re-reads them at every boot over DHCP on the
# public NIC, while udev is still renaming that NIC. The DHCP client loses
# the NIC, and on some boots waits 30 s with k3s queued behind it. A server's
# settings do not change between its boots, so they are read when the server
# is new; a NIC attached later is still configured (hotplug).
printf 'updates:\n  network:\n    when: [boot-new-instance, hotplug]\n' > /etc/cloud/cloud.cfg.d/99-vibecarbon-network-once.cfg
