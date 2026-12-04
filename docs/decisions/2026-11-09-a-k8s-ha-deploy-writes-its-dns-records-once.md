# 2026-11-09: A k8s-ha deploy writes its DNS records once (#414)

A k8s-ha deploy writes its domain's records through the provider's `setupHA`
only. The single-cluster post-deploy writer (`k8s/dns-record.js`) is built for
single k8s alone.

**Why:** the records were written twice: the fan-out's `setupHA`, then the
single-cluster writer, whose `k8s-dns-update` gate never saw the HA write, so
it ran `setupSimple` again on every first deploy, every rerun whose IP moved
and every redeploy after a failover (hetzner/k8s-ha CI run 42426102569, while
the first certificate could still be issuing). Harmless on Hetzner's atomic
set_records, but `setupSimple` is not `setupHA`: Cloudflare's adds a
`<domain>-health` check, and any backend whose two writes differ would have its
HA records replaced.

**Do not undo:** do not let a single-cluster writer run for an HA tier.

**Guard:** `tests/unit/deploy/k8s-ha-dns-single-writer.test.ts` drives the real
`executeDeployment` through its plan's DNS steps, with every plan step
classified real or stubbed.
