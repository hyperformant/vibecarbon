# 2026-12-01: An add-on's k8s workloads pass a project's security test only through the add-on's own declaration (#639)

A project's security test (`carbon/tests/structural/security-invariants.test.ts`)
allowed an exact list of k8s workloads, the stack's six, so a project that
took an add-on with k8s manifests failed it. Each such add-on now declares
its workloads in `services/<add-on>/k8s/addon-workloads.json`, which `add`
copies to `k8s/base/<add-on>/`, and the test allows the stack's own plus
exactly what each add-on `.vibecarbon.json` records as installed declares.
The list counts every kind that runs pods (bare Pods, Jobs, CronJobs and
ReplicaSets too), so the stack's own is eight: the six, the HA registry
relay Pod and the backup CronJob.
A declared workload must sit in its add-on's directory and have no way in
from outside the cluster (a Traefik route, straight or through a
TraefikService, or an Ingress to a Service that selects its pods, a
LoadBalancer or NodePort Service, a Service's externalIPs, a host port or
the node's network) unless the add-on declares it public and says why, and
then every way in carries `admin-auth`. A HelmRelease, whose pods the
manifests do not show, is declared public or not at all. Every `admin-auth`
asks the app's own super_admin check, at that one address. The stack's own
workloads keep exactly the ways in they are built with (the edge's host
ports, the relays' and the autoscaler's node network, the registry's port
on the master's private IP), so an add-on's route to the db fails too.
Grafana, Metabase and n8n are declared public behind `admin-auth`;
Prometheus, Loki and Redis are not public. Each declaration names the same
workloads as its manifest's `standby.k8s`. The test now parses the
manifests with the `yaml` package, placeholders read as plain words,
instead of matching lines. The Template Tests job runs the
project's pre-push hook with each add-on `add` offers that ships k8s files
installed, then removes it.

**Why:** a project with the observability add-on failed its own test
(`grafana`, `loki` and `prometheus` beside the six; seen at v0.54.1), which
refused its pre-push hook and the build workflow's `npm run test:security`,
so its CI/CD built no image. The Template Tests job (#632) never installed
an add-on, so nothing here was red.

`vibecarbon upgrade` brings an existing project all three. The test and
`tests/_helpers/k8s-workloads.ts` are the only template tests upgrade
ships (SAFE_PATTERNS, `src/lib/upgrade-policy.js`), since they move in
lockstep with the declaration it ships as the add-on's file: an old test
beside a new declaration, or the reverse, fails the hook and the build.
`create` recorded no checksum for the test before, so a copy from then is
known by its bytes (`SHIPPED_UNRECORDED_TESTS`,
`src/lib/shipped-workflows.js`, closed at 37bce2b8): an untouched one is
replaced, and one the user changed keeps their edit with the new version
beside it as `.upgrade-new`.

**Do not undo:** do not add an add-on's workloads to the stack's list, or
allow whatever sits under `k8s/base/<add-on>/`: a declaration counts only
while `.vibecarbon.json` records its add-on, and the routing check is what
keeps an admin console like Grafana behind `admin-auth`. Keep the
declaration inside the add-on's `k8s/` directory: `add` and `upgrade` copy
that directory from the manifest's files map, and `remove` deletes it with
the add-on.
Do not widen the safe patterns to `tests/structural/**` or `tests/**`: the
other structural tests check the project's own code (db access, i18n
parity, route indexing), and upgrade adds a missing safe file back without
a prompt, which would undo a test the user deleted on purpose.

**Guard:** the test itself, with `tests/unit/template/addon-workloads.test.ts`
(each add-on's declaration against its manifests and its `standby.k8s`,
parked add-ons included, through the same helper and parser),
`tests/unit/template/k8s-workloads-helper.test.ts` (one synthetic failing
case for each way in, each kind and each rule of the helper) and the add-on
step in
`tests/unit/lib/template-ci-job.test.ts` (the job's list against every
offered add-on that ships k8s files). For upgrade:
`tests/unit/lib/upgrade-test-lockstep-census.test.ts` (a template test
that reads `addon-workloads.json` ships, and so does every file a shipped
test imports), `tests/unit/lib/shipped-workflows.test.ts` (the listed
versions are exactly those git history holds up to 37bce2b8), and the
upgrade suite's two runs of a project from before this
(`tests/integration/cli/upgrade/upgrade.test.ts`), untouched and edited.

Removed on 2026-12-02 (#677): `SHIPPED_UNRECORDED_TESTS`. `create` records
the test's checksum, so a copy with no record is the user's and keeps its
place with the new version beside it as `.upgrade-new`.
`shipped-workflows.test.ts` holds the 37bce2b8 copy to not listed, and the
upgrade suite keeps the edited run.
