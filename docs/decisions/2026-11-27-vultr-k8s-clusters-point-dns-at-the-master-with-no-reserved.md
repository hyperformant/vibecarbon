# 2026-11-27: Vultr k8s clusters point DNS at the master, with no reserved IP

A Vultr k8s cluster makes no reserved IP, as on DigitalOcean
(`VultrProvider.K8S_FLOATING_IP = false`): its domain points at the master's
own public IPv4, the program exports no `floatingIp`, and the master is
replaced create-first. The reserved-IP release, label and sweep code that only
Vultr k8s used is gone. No release made the reserved IP, so nothing migrates.

**Why:** every Vultr k8s destroy failed on it. It was the master's main IP, and
Vultr refuses to detach a main IP until its server is gone (400 "The server
must be closed to detach this IP because it is being used as the main IP").
The provider's instance delete returns before the server is gone, so
`pulumi destroy` deleted the instances in 7 s and then failed on the IP, on
both k8s and both k8s-ha stacks (e2e run 45922250720). It also bought nothing:
failover flips DNS between the clusters, and a resize keeps the master's
address.

**Do not undo:** a Vultr reserved IP given at create as an instance's main IP
can never be deleted in the same `pulumi destroy` as that instance. Bringing
one back needs its own assignment step and a delete that waits for the
instance to be gone, a reaping pass in the e2e sweep, and an entry in
`BILLING_EXTRAS`.

**Guard:** `tests/unit/iac/vultr-k8s.test.ts`,
`tests/unit/iac/floating-ip-backstop-census.test.ts` (a k8s program makes an IP
exactly when `K8S_FLOATING_IP` says) and
`tests/unit/e2e/sweep-reserved-ip-coverage.test.ts` (Vultr's sweep may skip
reserved IPs only while both of its flags are false).
