# 2026-10-31: Add-ons declare how they behave on a standby (#236)

**Do not undo:** the compose file list must never depend on role, because a
role-dependent list would recreate the database on every promotion.
