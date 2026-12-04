# 2026-11-07: Linode k8s and k8s-ha (#390)

Linode reaches all four modes. Vultr and Scaleway remain compose and
compose-ha.

**Design choices:** no Linode cloud controller (k3s's own is used). k8s is
refused in regions without private networks, before anything is created.

**Do not undo:** find servers and nodes by label or recorded id, never by a
substring of the name. Linode cuts labels at 50 characters, and a name match
missed the worker (#444).
