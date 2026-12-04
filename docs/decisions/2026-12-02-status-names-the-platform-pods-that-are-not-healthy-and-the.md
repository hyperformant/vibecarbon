# 2026-12-02: Status names the platform pods that are not healthy, and the e2e failure dump covers them (#648)

`vibecarbon status` rolls each platform namespace up as `healthy` and `total` and now also lists the pods that are not healthy, in the JSON as `unhealthy: [{name, reason, detail, health}]` and in the Servers block as one `namespace/workload` row per pod with the reason `classifyPod` gives (pending, CrashLoopBackOff, starting). A pod is named by its workload, as the app rows are. The e2e `status-health` failure line carries the same names (`standby: kube-system 6/7 (csi-vultr-controller-1 pending 0/2 nodes are available ...)`). The failure dump for `verify-status` now takes the cluster-wide bundle, and that bundle describes and logs (current and `--previous`) every not-Ready pod in the namespaces outside `kube-system` and `vibecarbon` too, with the same caps.

**Why:** Vultr k8s-ha run 46783862586 failed `verify-status` on "standby: kube-system 6/7" and neither the status output nor the dump could say which pod. The dump was cluster-wide only for deploy, scale, restore and failover steps, and in the other steps it listed the `vibecarbon` namespace alone.

**Do not undo:** do not turn the pod list back into a count. A rollup that cannot name its shortfall costs a rerun to diagnose.

**Guard:** `tests/unit/status/remote-containers.test.ts`, `tests/unit/status/render-environment.test.ts`, `tests/unit/e2e/status-health-check.test.ts`, `tests/unit/e2e/cluster-scoped-diagnostics.test.ts`.
