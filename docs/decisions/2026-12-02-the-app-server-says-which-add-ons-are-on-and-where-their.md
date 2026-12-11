# 2026-12-02: The app server says which add-ons are on and where their panels are, and the image carries neither (#674)

The admin pages learn three things from the app server at request time, in
one answer of the services-status API: which add-ons the environment runs
(`enabledAddons`, from the app's own `<NAME>_ENABLED` values), how it routes
the admin panels (`adminRouting`: `path` on k8s, `subdomain` on compose) and
what the operator calls it (`environment`, from `CARBON8_ENV`). A link
shows when the server names the add-on or its container runs, healthy or not,
and it goes where that environment routes the panel. The four
`VITE_*_ENABLED` build arguments, `VITE_ROUTING_MODE` and `VITE_ENVIRONMENT`
are gone from the Dockerfile, from what `add`, `create` and `dev-init` write,
and from `.env.example`. `carbon8 remove` now writes
`<NAME>_ENABLED=false`.

**Replaced in part by:** [every mode serves the admin panels at the same
paths](2026-12-10-every-mode-serves-the-admin-panels-at-the-same-paths.md).
`adminRouting` is gone: compose and local dev route the panels by path, as
k8s does, so the client links `/admin/<name>` on the current origin. The rest
of this entry (`enabledAddons`, `environment`, no build-time flags) stands.

**Why:** the same defect as the public origin and analytics (#667): one app
image serves every environment of a project, on compose and on k8s. A build
by the CLI (compose or k8s) passed every `VITE_*` line of `.env.local` as a
build argument and the GitOps build passes two named ones, so a GitOps image
never carried the flag a CLI-built image of the same project did, and one
GitOps image could not be right for two environments with different add-ons.
`remove` never touched either flag, so the Grafana link stayed after the
add-on was gone, in every mode.

`VITE_ROUTING_MODE` was a Dockerfile argument that nothing passed, so every
image built its links the compose way. On k8s the Grafana and Traefik links
went to `grafana.<domain>` and `traefik.<domain>`, which k8s does not route:
it routes `/admin/grafana` and `/admin/traefik`. `VITE_ENVIRONMENT` was never
an argument at all, so every deployed environment called itself `production`.

**Do not undo:**
- Do not give the client a build-time add-on flag again. The server already
  holds the answer in every mode: `add` writes the flag to `.env` and
  `.env.local`, and both `app.env` (compose) and the app Secret (k8s, GitOps
  included) are built from the one allowlist that carries it
  (`src/lib/deploy/app-runtime-env.js`).
- Do not make `remove` drop the line in place of writing `false`. A k8s Secret
  applied with `stringData` keeps a key its manifest leaves out, so a dropped
  line would leave `true` in the cluster and the link in the sidebar.
  (Replaced on 2026-12-02, "A Secret the CLI applies holds the keys of the
  last apply, no more": a key left out now leaves the Secret. The explicit
  `false` stays, as the one answer `.env`, `.env.local`, compose and k8s all
  give.)
- Enabled means shown. Do not hide the link of an enabled add-on that is
  unhealthy or still starting: that is when its operator goes looking for it.
- Do not derive the routing from the build or from the hostname. The two
  modes do differ: compose routes each panel by `Host`
  (`carbon/docker-compose.yml`, each add-on's `docker-compose.prod.yml`) and
  k8s by `PathPrefix` (`carbon/k8s/base/traefik/ingressroute.yaml`, each
  add-on's `k8s/ingressroute.yaml`). Only the server knows which it runs in
  (`isKubernetes` in `carbon/src/server/lib/runtime-env.ts`).
- A panel with no known URL is not shown. Off localhost that is every panel
  until the server answers. Do not link to a guess in the meantime.

**Guard:** `tests/unit/template/client-settings-runtime-census.test.ts` (no
file but this one names a build-time add-on flag; the client reads no `VITE_*`
value by a computed name, the form that hid the flags from the #667 census;
the Dockerfile, the GitOps workflow and the compose files take exactly the
listed project-wide `VITE_*` build arguments, so a per-environment or per-mode
one cannot come back); `tests/unit/deploy/app-runtime-env-census.test.ts`
(every add-on's flag reaches `app.env` and the app Secret, on or off);
`carbon/tests/component/enabled-services.test.tsx` and
`carbon/tests/integration/server/routes/services-status-core.test.ts` (an
enabled add-on shows on compose and k8s, unhealthy included, and one that is
not enabled does not; a k8s answer gives the paths k8s routes, a compose
answer the subdomains compose routes, and no link shows before the answer);
`tests/integration/cli/remove/remove.test.ts` (true after `add`, false after
`remove`).
