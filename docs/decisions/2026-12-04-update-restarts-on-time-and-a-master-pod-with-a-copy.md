# 2026-12-04: `update` restarts on time, and a master pod with a copy elsewhere leaves first (#737)

Two changes to how `vibecarbon update` restarts a server
(`src/lib/update/execute.js`). The reboot timer carries
`--timer-property=AccuracySec=100ms`. And before the master or the db node
restarts, `update` deletes the pods on it whose ReplicaSet has a pod Ready on
another node, and waits until they are gone (`podsWithACopyElsewhere`). The
pods only that node can run (Traefik, the registry, the db) still restart in
place, and a worker is still drained.

**Why:** both measured on a kept Hetzner k8s rig on 2026-12-04. A systemd
timer's default accuracy is one minute, so the reboot `update` asked for
"in 2 s" started 2.0, 3.2, 14.6 and 30.3 s after the call in four tries, and
2.1 s in four of four with the flag. A CI run had shown the same as 29 s of
"shutdown" on a drained worker. The second: for 8 to 18 s after a master was
back, Traefik sent every other request to the address the app pod on the
master had before the reboot, and each one waited up to 3 s and returned 502
(5 of them in one restart) while the pod on the worker answered. The API
keeps a pod Ready at its old address until the kubelet reports again, and
both sit on the node that restarted. Four restarts without the delete had 2
to 5 such failures each; five with it had none. The delete waits because a
pod still in its preStop sleep held one shutdown for 7 s, which is downtime;
the wait is 6 s with the other pod serving.

**Do not undo:** do not drop the wait for speed, and do not widen the delete
to pods with no copy elsewhere: they restart faster in place than a
replacement can be scheduled, and with the node cordoned a replacement has
nowhere to go. It is a delete, not an eviction, on purpose: an eviction
blocks on the app's PodDisruptionBudget when the replacement cannot become
Ready, and the reboot would end the pod anyway.

**Guard:** `tests/unit/update/execute.test.ts` (the reboot command, the
delete between cordon and reboot, a failed delete stops before the reboot,
and `podsWithACopyElsewhere` case by case).
