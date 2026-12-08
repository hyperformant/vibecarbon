# 2026-11-26: The k8s-ha replication rule survives scale and failover (#594)

Every k8s program that declares its firewall rules inline (Hetzner,
DigitalOcean, Linode, Scaleway) also declares the k8s-ha replication rule: UDP
51821 from the other side's database node. The address comes from
`replicationPeerIpFor(envConfig, stackName)` in `src/lib/iac/program-inputs.js`,
which both program-config builders call. Vultr's program declares none of 22,
6443 or 51821, because its operator and HA rules are written over REST after
the up.

**Why:** those programs declared their inbound rules without 51821, and every
up resets the live firewall to the declared list. So `carbon8 scale` dropped
the rule on both sides and `carbon8 failover` dropped it on the standby, and
nothing opened it again. An established tunnel kept working, but a database
node reboot or a rebuilt wg0 would have had to form the tunnel again with no
allow rule. Hetzner also replaced both firewalls on every k8s-ha up.

What the fix settled:

- The peer is keyed by stack, never by role. A failover swaps `ha.primary` and
  `ha.standby`; the stacks keep their names (`haStacksFrom`). A record without
  `ha.*.stack` falls back to `<env>-primary` and `<env>-standby`.
- No recorded peer (a first deploy, a non-HA environment, or before the other
  side's first up) declares no rule. The REST step
  (`openReplicationFirewallForPeers`) stays as the bootstrap.
- A recorded address that is not an IPv4 address is refused before any up, and
  a k8s-ha scale reads both sides' recorded peers before it changes anything.
- The declared rule equals the provider's own REST rule field for field and
  sits where the REST writers leave it: last on Hetzner, DigitalOcean and
  Linode; after 80 and 443 and before 22 on Scaleway, whose
  `applyOperatorCidrs` writes the kept rules first and the operator rules
  after.
- The REST opener looks each firewall up by its stack's name
  (`<project>-<stack>-firewall`). Named by role, after a failover it wrote
  each cluster's own database address into its own firewall, so both sides
  admitted only themselves.
- A scale that replaces a database node carries the addresses its up returned
  (`ctx.convergedDb`) into the tunnel rebuild and the REST re-open, and saves
  them on the HA record, so the next up never declares a stale peer.
- The e2e verify-scale step checks that replication is streaming, that both
  firewalls admit the peer, and that the scale's ups changed no firewall
  resource. Without the last check the scale's own REST re-open would hide a
  program that stopped declaring the rule.

compose-ha got the same rule from the same helper in
[#694](2026-12-02-compose-ha-gets-the-replication-rule-restore-exit-code.md).

**Do not undo:** dropping the rule from a program because the deploy's REST
step already opens it. The REST write lasts only until the next up.

**Guard:** `tests/unit/iac/k8s-firewall-round-trip-census.test.ts` walks every
provider and holds each program's declared list to what the REST writers
produce, in order. `tests/unit/iac/replication-peer-input.test.ts` covers the
helper.
