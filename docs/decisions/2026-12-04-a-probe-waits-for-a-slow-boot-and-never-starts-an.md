# 2026-12-04: A probe waits for a slow boot and never starts an interpreter (#727)

Every Kubernetes workload boots behind a startup probe that waits at least
120 s (the app had 5 s), and every compose healthcheck counts no failure in
its first 120 s (300 s for Grafana, n8n and Metabase, which migrate before
they answer). The carbon-autoscaler's probes are `httpGet` on a loopback
health port its server now serves (`127.0.0.1:8087`, `/healthz` and
`/readyz`, image 0.1.8). `healthcheck.js`, the gRPC Health service and the
image's `HEALTHCHECK` are gone.

**Why:** scaleway/k8s-ha, run 47266814350. After a failover the promoted
master (3 shared vCPU) ran at load 5. The app needed 9 s and more to listen
against its 5 s budget, so the kubelet killed it 7 times in 8 minutes, each
kill another cold boot. The autoscaler's probes were `exec node
src/autoscaler/healthcheck.js`: a Node process per attempt, inside the
sidecar's 200m CPU limit, every 2 s during startup. The probe timed out 25
times at 15 s while the server was listening. The failover took 9m23s
against 2.5 to 3.7 minutes on the other providers, and `status` then found
the app in CrashLoopBackOff. The same exec probe had crash-looped a
DigitalOcean master before, and the fix then was a longer timeout.

**Do not undo:** do not shorten a startup budget to fail fast. A process
that crashes exits and restarts at once whatever the budget says; the budget
only bounds a boot that hangs. Do not probe by `exec` of node, a shell or
any other interpreter. Do not bind the autoscaler's ports beyond loopback to
use a `grpc` probe: its gRPC port has no authentication.

**Guard:** `tests/unit/k8s/startup-probe-census.test.ts` (every manifest,
compose file and Dockerfile), `tests/unit/template/addon-first-boot.test.ts`,
`tests/unit/autoscaler/manifest.test.ts` and
`tests/unit/autoscaler/service-roundtrip.test.ts` (the health port).
