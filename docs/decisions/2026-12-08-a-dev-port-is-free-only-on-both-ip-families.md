# 2026-12-08: A dev port is free only when nothing holds it on IPv4 or IPv6

The two dev-port probes (`isPortInUse` in `src/up.js`, which decides the port
offset, and `carbon/scripts/lib/port-probe.js`, which `dev.js` runs before it
starts) bind `0.0.0.0` and `::` (IPv6 only), and a port is free when both
binds succeed. The template's Vite sets `strictPort: true`.

**Why:** both probes bound `0.0.0.0` alone. Another project's Vite 7 was
listening on `[::1]:5173` only, which an IPv4 bind does not collide with, so
`carbon8 up` applied no offset and `dev.js` passed its pre-flight. Vite then
found the port taken and moved to 5174 without a word, the banner printed
`http://localhost:5173`, and the browser's `localhost` resolved to `::1`: the
link opened the other project.

**Do not undo:** do not go back to one bind, on either family. A dual-stack
`::` bind is no substitute either: the two probes run together and would
collide with each other. Do not drop `strictPort`: `dev.js` prints the URLs
and the API trusts `SITE_URL`, so a Vite that picks its own port leaves both
wrong.

**Guard:** `tests/unit/template/port-probe.test.ts`.
