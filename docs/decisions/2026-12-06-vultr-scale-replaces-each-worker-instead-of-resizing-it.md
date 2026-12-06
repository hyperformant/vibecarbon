# 2026-12-06: A Vultr k8s scale replaces each worker instead of resizing it (#753)

On Vultr (`VultrProvider.SCALE_REPLACES_WORKERS`), `vibecarbon scale` on
k8s or k8s-ha changes a static worker's type by deleting the worker and
making a new one on the new plan. For a scale's up alone
(`replaceWorkersOnSizeChange`, set by `convergeClusterInfra` when it is given
`retireWorkers`), the k8s program builds each worker with
`replaceOnChanges: ['plan']` and `deleteBeforeReplace: true`
(`workerResourceOptions`, `replaceOnSizeChange`). Before the up, the scale
reads from its preview which workers the up replaces and takes each out of
the cluster through the master: cordon every one, drain each, stop its
`k3s-agent` over SSH, forget its old address's host key, delete its Node.
After the up it records the new addresses and waits for every worker to
register and be Ready (`waitForWorkersReady`, with the provider's view and
the probe from the k3s server), then runs the waits a resize already had.
Each step is safe to repeat: a Node already gone is skipped, a NotReady one
is only deleted, and a rerun after the up waits for the join again. The
master and the database server are still resized in place, and every other
provider resizes every role in place. On k8s-ha only the primary has static
workers: the standby's scale keeps none.

The new server registers under the old worker's node name, and k3s refuses a
name whose Node still exists (its node password Secret goes with the Node).
A running agent registers a deleted Node again, so the agent stops first,
and the old server is deleted before the new one is made.

**Why:** Vultr support answered our ticket on 2026-12-06: an in-place plan
change fails when the server's host has no room for the bigger plan, and the
server is left unmodified. The API reports no failure: the server sits
powered off, or running and not answering, on its old plan (seen 3 times,
57 minutes and more; `src/lib/iac/resize-stall.js` stops the scale after 20
minutes). Even a healthy Vultr resize keeps a server off for 9 to 14
minutes. Their remedy is a new instance on the bigger plan, which lands on
a host with room. A worker holds no data (the database is on the db node,
volumes are CSI block volumes), and a fresh Vultr k8s deploy makes and joins
all three servers in under 4 minutes. Brandon approved "scale by
replacement, starting with workers" on 2026-12-06.

**Do not undo:** do not let a scale resize a Vultr worker in place again, and do not
retry a stalled resize instead. Do not make the new worker before the old
one is gone, or skip the Node delete or the agent stop: the new server
cannot join under a name a Node holds. Do not replace the master or the
database server this way: neither is designed (the master holds etcd, the
database server the data). Do not let any other up build the program with
`replaceWorkersOnSizeChange`: a deploy retires no worker, so a deploy that
finds a worker on another plan than the record (a scale stopped during its
up, then a deploy instead of the rerun) must resize it in place, as it
always has, never delete it under a Node that still holds its name.

**Guard:** `tests/unit/iac/server-create-timeouts-census.test.ts` (only
Vultr's k8s workers are replaced on a size change, the old one first; Vultr
is the one provider that opts in), `tests/unit/iac/converge-cluster.test.ts`
("(b4) retireWorkers"), `tests/unit/scale/vultr-worker-replace.test.ts` (the
step order, a rerun after each failure point, the join wait after the up,
k8s-ha's primary only), `tests/unit/deploy/node-join-census.test.ts` (the
join wait is a registered check that probes).
