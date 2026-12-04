# 2026-11-16: `vibecarbon update` installs system updates and restarts servers (#491)

It shows a plan with the expected downtime per role, then restarts servers one
at a time. `status` and the admin dashboard say when a restart is due.

**Rejected:** automatic reboots. The operator chooses the moment.

**Do not undo:** no server reboots on its own. When the app cannot tell
whether a restart is due, it says so; it never reports "none due".
