# 2026-12-02: Per-environment client settings are runtime values (#667)

The app server fills in the values that differ between a project's
environments when it serves them, from its own environment: the public origin
(`SITE_URL`) in index.html's link-preview tags, the canonical links and JSON-LD
of the SEO shell, the sitemap, robots.txt, RSS and llms.txt, and the Plausible
tag (`PLAUSIBLE_DOMAIN`, `PLAUSIBLE_SCRIPT_URL`) with its CSP origin. The
build leaves a token for them (`carbon/src/server/lib/client-settings.ts`, one
function for the server and for `vite` dev). `VITE_PUBLIC_URL` and the
`VITE_PLAUSIBLE_*` pair are gone: nothing seeds them as GitHub variables or
passes them as build args, and the k8s build gate no longer keys on the
domain.

**Why:** a GitOps build makes one app image per push, and every k8s
environment of the project runs it. With the values baked in at build time
from repo-wide variables, a project with staging and production on two domains
showed the last-configured domain in both environments' link previews,
sitemap and canonical links. A compose build baked the domain per deploy, so
one image could not serve two environments either.

**Do not undo:** do not add a build-time `VITE_*` value, or a build arg, that
differs between environments: Vite bakes it into the one image every
environment runs. Put it in `client-settings.ts` and the app's runtime env.

**Guard:** `tests/unit/template/client-settings-runtime-census.test.ts` (the
retired names appear nowhere in the template or the CLI, and every `VITE_*`
value the client reads is listed as project-wide);
`carbon/tests/unit/server/seo.test.ts` (one built index.html served under two
environments differs); `tests/integration/template/lint-build.test.ts` (every
built file that names the origin carries the token, and the server fills each
one).
