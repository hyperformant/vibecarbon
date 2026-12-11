# 2026-12-10: Every mode serves the admin panels at the same paths, on one certificate

Compose, compose-ha and local dev now serve each admin panel where k8s
always has: at `/admin/<name>` on the app's own origin (`/admin/traefik/dashboard/`,
`/admin/grafana`, and the parked add-ons' paths), behind the super admin
ForwardAuth, with the same middlewares in the same order and the same prefix
rules (Grafana serves its sub-path itself; Traefik serves its dashboard and API
under `--api.basePath=/admin/traefik`; the others are stripped). A compose
environment has one certificate, the apex's: the default-store certificate
for `traefik.<domain>` and the add-on hosts is gone. The ForwardAuth cookie is
host-only (`__Host-vc-admin-token` on https, `vc-admin-token` on plain-http
dev, picked by SITE_URL's scheme), and no cookie the server sets carries a
`Domain`. The services-status API no longer answers `adminRouting`; the client
links `/admin/<name>` on the current origin in every environment.

**Why:** the owner's rule: modes behave the same unless a difference is
unavoidable. Compose served each panel on its own subdomain and ordered a
second certificate for them, so the cookie had to reach the names below the
host, the client asked the server which layout it was in, and the Traefik
dashboard's `/api/*` routes on k8s sat beside the app's own `/api`.

**Accepted cost:** the panels share the app's origin. Traefik forwards the
whole Cookie header, so the app's session cookie reaches the panel's backend,
and a script in a panel's pages runs on the app's origin, so XSS in a bundled
tool counts as XSS in the app. Every panel stays behind the super admin
ForwardAuth, so only a super admin's browser ever loads one. At launch the only
panel is Traefik's own dashboard (`api@internal`), which is acceptable; the
three add-on panels are parked.

**Do not undo:**
- Do not give a mode its own panel layout again, or a `Domain` to any cookie.
- Do not route Traefik's API at `/api/*` on the apex: `--api.basePath` keeps
  every `/api` path the app's.
- On https, verify-role reads only the `__Host-` name, never the plain one.
- Do not offer a parked panel add-on again (its `status: 'parked'` in
  `src/add.js`) until all three hold: (a) the app's session cookie does not
  reach the panel; (b) ForwardAuth forwards `Origin` and `Sec-Fetch-Site`, and
  verify-role refuses every method but GET, HEAD and OPTIONS from any origin
  but SITE_URL; (c) `services/n8n/hooks/hooks.js` does not trust
  `X-User-Email` on the dev router, which has no ForwardAuth.

**Guard:** `tests/unit/template/admin-surface-auth.test.ts` (compose and k8s:
same paths, middlewares and strip rules; both Traefiks set the base path),
`tests/unit/deploy/compose-one-certificate-per-name-census.test.ts` (one
resolver, every HTTPS router on the apex, no default-store certificate),
`tests/unit/template/single-origin-routing.test.ts`,
`carbon/tests/structural/security-invariants.test.ts` (no `Domain` on any
server cookie; the `__Host-` name on https),
`carbon/tests/unit/server/verify-role.test.ts`,
`tests/unit/add/parked-features.test.ts` (fails when a panel add-on is
un-parked, so the change meets the three conditions above),
`tests/integration/docker/traefik-file-routes.test.ts` (a real Traefik on the
rendered routes: ForwardAuth on every panel, the strip rules, the dashboard
under `/admin/traefik`, `/api/*` always the app).
