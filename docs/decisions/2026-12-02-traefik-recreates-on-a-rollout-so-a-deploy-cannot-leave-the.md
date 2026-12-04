# 2026-12-02: Traefik recreates on a rollout, so a deploy cannot leave the old one serving (#665)

The k8s Traefik Deployment has `strategy: Recreate`, like the registry and the
replication gateway. A project gets it through its own
`k8s/base/traefik/deployment.yaml`: a new project at create, an existing one
from `vibecarbon upgrade`.

**Why:** Traefik holds hostPort 80 and 443, which fit one pod. Under the
default rolling update a changed pod template (a new image from the version
channel, new flags) made a second ReplicaSet whose pod waited Pending behind
the old one. The deploy's Traefik restart then deleted both pods, each
ReplicaSet made a new one, and the scheduler gave the ports to whichever came
first. In 2 of 3 rehearsed redeploys for #651 the old pod won:
`rollout status` timed out into a warning and the deploy passed with the old
Traefik still serving, so a cluster could miss a security patch it had just
been deployed. A local k3s v1.37.2 rehearsal of the deploy's own steps (apply
v3.7.19, apply v3.8.0, recycle the pods, wait for the rollout): main's
manifest kept v3.7.19 in 3 of 3; a cluster on main's manifest taking the fixed
one served v3.8.0 in 3 of 3, the client-side apply switching the strategy type
with no error; fixed to fixed, 3 of 3.

**Do not undo:** do not give a Deployment that binds a host port a rolling
update, with or without a surge setting. A project that has not run
`vibecarbon upgrade` since this change still has the old file and the old
behavior: the deploy applies the project's copy and does not rewrite it.

**Guard:** `tests/unit/template/host-port-recreate-census.test.ts` (every
Deployment in `carbon/k8s` and the add-ons' k8s folders that binds a host port
recreates).
