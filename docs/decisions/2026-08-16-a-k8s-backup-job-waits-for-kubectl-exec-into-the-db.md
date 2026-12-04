# 2026-08-16: A k8s backup Job waits until kubectl exec into the db works

Before it triggers a one-off backup Job, the CLI runs `pg_isready` through a
`kubectl exec` into the db pod (awaitPostgresAccepting over the ssh kubectl
hop), which proves the exec path and Postgres at once.

**Why:** the Job's first act is a `kubectl exec` into the db pod. After a
scale-resize rebooted the nodes, Pod-Ready and the API's healthz held while
the apiserver-to-kubelet exec path (the k3s agent tunnels) was still
converging, and the Job crash-looped to `Failed` (run 31927810430). This
predates the first public commit (2026-08-22).

**Not gated:** restore (its k8s path is apiserver-only and confirms Postgres
after recovery) and failover (the primary may be dead by design).
