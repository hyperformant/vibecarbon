# 2026-12-02: compose-ha gets the replication rule, restore exit code, standby view and e2e checks k8s-ha has (#694)

Four places where compose-ha did less than k8s-ha now do the same:

- Every compose program but Vultr's declares the replication rule (UDP
  51821) from the peer stack's recorded server, through the one
  `replicationPeerIpFor` k8s-ha's programs use (#594), and builds it with the
  provider's one rule builder both tiers call (`hetznerReplicationRules`,
  `digitaloceanReplicationRules`, `linodeReplicationRules`, and Scaleway's
  `scalewayInboundRules`, in the REST writers' order). The compose-ha REST
  opener stays the bootstrap writer and Vultr's only writer.
- A compose-ha restore whose standby re-seed fails throws
  `RestoredDatabaseError` and exits 1, as k8s-ha does. k8s-ha now throws it
  for a re-seed failure alone too, so both tiers record the restored lineage
  and never print "Restore failed".
- `status` reads the standby's own view (`buildStandbyReplayQuery`) on
  compose-ha over SSH, through the same psql runner as the primary, started
  beside the primary's queries.
- The e2e firewall read runs on compose-ha at verify-scale, verify-failover
  and reconverge-deploy, and verify-scale checks replication there.

**Why:** an up resets an inline firewall to what its program declares. No
compose program declared the rule the deploy wrote over REST, so any up
after the first (a CLI upgrade, an operator CIDR change, a reconverge)
removed it, and on Hetzner (`replaceOnChanges: ['*']`) replaced the whole
firewall. A restore that left the standby on the old timeline exited 0, and
`status` could not show a standby that had dropped off the primary.

**Do not undo:** do not drop `replicationPeerIp` from a compose program
build, or the rule disappears on the next up. Do not let a failed standby
re-seed return normally from either restore runner. `reseed_in_place` and
the db_created_once checks stay k8s-ha only: they read the CSI volume attach
state, which a compose db on local disk does not have.

**Guard:** `tests/unit/iac/k8s-firewall-round-trip-census.test.ts` (both
tiers' programs, and both compose-ha build sites),
`tests/unit/iac/replication-peer-input.test.ts`,
`tests/unit/deploy/compose-ha-infra-skip.test.ts`,
`tests/unit/restore/compose-ha-reseed.test.ts`,
`tests/unit/status/replication-lag.test.ts`,
`tests/unit/e2e/scale-ha-checks.test.ts`.
