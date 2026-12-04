# 2026-04-29: k8s scale waits for the primary's pods, never bounces them, and skips the standby's

After a resize, `scale` (`scaleVerifyK8sReady` in `src/scale.js`) waits for
every pod in the `vibecarbon` namespace to be Ready, after the CSI node
DaemonSet has rolled out. It never deletes pods to hurry them. On k8s-ha it
skips the pod wait on the standby cluster, chosen by the cluster's role
(`isStandby` from `resolveHaClusterRoles`), never by its stack name.

**Why:** an in-place resize reboots each node, and the provider answers once
the VM is up, while the db's Postgres still needs its own start and WAL
replay. On 2026-04-28 every e2e backup step that followed a scale failed with
"connection refused", across three reruns: the scale had returned before the
database accepted connections. The db pod's readiness probe is pg_isready on
5432, so a pod-Ready wait closes that window.

Bouncing pods to break a CrashLoopBackOff left the CSI VolumeAttachment stuck
with its deletion timestamp set and the attacher's finalizer held, and the db
pod then sat in Init for 10+ minutes (live debug, 2026-04-28). A pod that
backed off before CSI registered leaves the backoff on kubelet's next retry,
and waiting for the CSI rollout first prevents the race.

The standby's app pods cannot pass readiness against a read-only replica, so
`wait --all` there used its whole 10-minute budget and failed the scale
(k8s-ha run 674f03c3-8b7a, 2026-04-29). The failover step proves the standby's
pods end to end. After a failover the acting standby's stack can be named
`<env>-primary`, so a name check would gate the wrong cluster.

**Do not undo:** do not return from a k8s scale before the primary's pods are
Ready, do not bounce pods to recover them, and do not wait on the standby's
app pods or pick the standby by stack name.

History before the first public commit (2026-08-22) is not in this repository.
