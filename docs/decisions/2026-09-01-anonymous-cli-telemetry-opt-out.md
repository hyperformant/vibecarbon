# 2026-09-01: Anonymous CLI telemetry, opt-out (#41)

Every command sends an anonymous event, prints a cached update notice, and
sends a sanitized crash report on failure. `vibecarbon telemetry on|off|status`
controls it.

**Do not undo:** a telemetry failure must be unobservable: no throw, no changed
exit code, no extra output. Never send raw arguments, environment values,
hostnames or project names. `DO_NOT_TRACK`, `VIBECARBON_TELEMETRY_DISABLED=1`
and `CI` all switch it off.
