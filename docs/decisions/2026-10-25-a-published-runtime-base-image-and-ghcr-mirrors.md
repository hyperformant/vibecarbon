# 2026-10-25: A published runtime base image and GHCR mirrors (#240)

**Why:** Docker Hub rate-limits anonymous pulls per address, and a fresh cloud
server often inherits a spent quota.

**Do not undo:** a third-party image on a deploy path goes through the mirror
set. A new GHCR package starts private and must be made public before code
uses it.
