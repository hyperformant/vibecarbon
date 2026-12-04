# 2026-12-02: A Secret the CLI applies holds the keys of the last apply, no more (#679)

Every Secret the CLI renders has one manifest (`secretManifest`,
`src/lib/deploy/k8s/secret-apply.js`), with its values base64 under `data`
where they were plain text under `stringData`: the app and infra Secrets,
Grafana's, the cluster autoscaler's, each provider's cloud Secrets, the GHCR
pull Secret and Flux's deploy key. A key a deploy stops sending now leaves the
Secret, as compose's `app.env`, rewritten whole, always dropped it. The `''`
written over unset analytics keys (#667) is gone with the reason for it.

**Why:** the CLI applies its Secrets server-side under the field manager
`vibecarbon-cli`, and a server-side apply removes only fields its manager
owns. `stringData` is write-only: the apiserver folds it into `data` and
stores nothing under it, so the CLI owned `stringData.<KEY>` and nobody owned
the key it became. Every key ever sent stayed. After `vibecarbon remove redis`
the app Secret kept `REDIS_URL` and the app kept dialing a Redis that was
gone, a cleared OAuth or SMTP key stayed set, and k8s and compose gave two
answers for one project. Measured on k3s v1.37.2: `data` A and B, then A
alone, leaves A; the same two applies as `stringData` leave A and B. It also
cost one needless app roll after every `deploy -restore`: the next deploy
dropped the marker from the CLI's `stringData` fields, which moved the infra
Secret's resourceVersion with no value changed.

**Do not undo:**
- Do not write a Secret as `stringData` again, in the renderer or in a new
  one beside it. Nothing fails when you do. Keys just stop leaving.
- Do not switch to delete and create, or to `kubectl replace`, to get the
  same effect. A Secret that is gone for a moment fails every pod that starts
  in that moment, and a replace takes the restore marker with it:
  `vibecarbon restore` patches the marker into the infra Secret, and it
  survives a deploy only because its keys are the patch's fields and not the
  apply's.
- Every writer of one Secret sends every key each time (the cluster
  autoscaler's has two writers, deploy and `scale`). A writer that leaves a
  key out now removes it.
- An add-on's password follows the file: it is sent whenever `.env` holds
  it, never gated on the add-on's `*_ENABLED` flag (`INFRA_SECRET_KEYS`).
  `vibecarbon remove` only flips the flag, and the leftover workload of a
  removed add-on keeps running until it is deleted (Flux prunes it; a deploy
  the CLI applies does not), which this change leaves as it was. With
  `REDIS_PASSWORD` gated on the flag, that pod lost a key it requires: its
  next start failed, and `scale` and `update`, which wait for every pod,
  failed with it. Only the app's `REDIS_URL` follows the flag.
- Do not loosen the refusal of a plain deploy while the restore marker is
  set (`assertRestoreMarkerState`). Ownership of a marker key follows the
  last writer that changed its value, so after a `deploy -restore` that died
  before its clear and a `vibecarbon restore` over it, a plain apply would
  now take some marker keys and leave others, and the db's restore init
  stops on a half marker.

A Secret an older CLI wrote keeps the keys it had, since nobody owns them as
`data`. Clusters are created again, never deployed over.

**Guard:** `tests/integration/docker/k8s-secret-last-applied.test.ts` (on
the k3s the CLI installs: a `data` key the CLI stops applying leaves and a
`stringData` one never does; `REDIS_URL` and an autoscaler env key leave
when a deploy stops sending them, and `REDIS_PASSWORD` stays after `remove
redis`; the app Secret's
resourceVersion moves when a key only leaves and stays on an unchanged
deploy; the restore marker survives a deploy when a patch set it, when the
patch cleared it, and when `deploy -restore` applied it and the patch then
cleared it), `tests/unit/deploy/secret-writer-census.test.ts` (one renderer,
and no `stringData:` manifest line in `src/`),
`tests/unit/deploy/secret-manifest.test.ts` (the bytes),
`tests/integration/cli/remove/remove.test.ts` (`remove redis`, then the
render has no `REDIS_URL`).
