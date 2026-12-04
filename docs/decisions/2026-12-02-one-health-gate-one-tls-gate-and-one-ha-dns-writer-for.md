# 2026-12-02: One health gate, one TLS gate and one HA DNS writer for every tier (#696)

A refactor, and compose-ha gains the health gate it lacked. Each of these had
a copy per tier, and each is now written once:

- The deploy's last gates are plan steps every tier runs, in this order:
  `verify-health`, `verify-tls`, `snapshot-tls`
  (`src/lib/deploy/effects/gates.js`). Single k8s and k8s-ha ran theirs in
  the orchestrator after the plan (`probePublicHealth`, `verifyK8sTls`);
  single k8s's DNS barrier is its plan's `update-dns` step now. On k8s-ha the
  gates run before the summary, the retired-cluster fence and the backup
  fence.
- What each gate asks stays its runtime's. The health gate asks the app on
  the role primary over SSH on compose and compose-ha (an unhealthy app
  exits 1 with the containers' state and log tail), and the public URL with
  verification off on k8s and k8s-ha (20 minutes, a dump of the cluster,
  then a throw). The TLS gate is one look for every tier
  (`waitForTrustedTls`: a TLS handshake with full verification, resolved
  through public DNS); on k8s it runs the ACME issuance watchdog once a
  minute and names cert-manager as the one retrying, on compose it reads
  the Traefik log tail. The snapshot copies acme.json from the role primary,
  or Secret/vibecarbon-tls from the serving cluster.
- `writeHaRecords` (`src/lib/deploy/dns-result.js`) writes both HA tiers'
  records from the deploy's nodes, at each tier's own target: a compose
  server's IP, a k8s side's ingress IP. `k8sHaSideNode` moved into
  `effects/k8s-ha.js`, which fills `ctx.nodes` as compose-ha's
  persist-pending-config does. Its span is `deploy.ha.dns.setup` for both
  tiers (compose-ha's was `deploy.ha.compose.dns.setup`; nothing reads it).

**Why:** the copies drifted. compose-ha had no health gate, so an unhealthy
primary deployed as a success. The k8s TLS look was an HTTPS request every
10 s while compose's was a handshake every 5 s. The HA writers differed in
whether a rewrite waited for the 0.0.0.0 warm-up, in a `region` field no
backend reads, and in the warning for a managed provider with no token or
zone id, which only k8s-ha printed; compose-ha prints it now.

**Do not undo:** do not run a gate from the orchestrator or give a tier its
own copy: put what differs in `effects/gates.js`, keyed on the tier's
runtime. Keep `deploy.health.probe`, `deploy.tls.ready` and
`deploy.tls.snapshot` on the spans they measure: the e2e deploy budget
subtracts the TLS first look. Do not call a backend's setupHA anywhere but
`writeHaRecords`.

**Guard:** `tests/unit/deploy/deploy-gates.test.ts` (each gate on every
tier; compose-ha's plan fails on an unhealthy primary),
`tests/unit/deploy/verify-tls-ready.test.ts`,
`tests/unit/deploy/plan/deploy-plan.test.ts` (every tier runs the three
steps once each, in order), `tests/unit/deploy/ha-dns-writer.test.ts` (both
HA tiers make the same DNS calls for the same pair).
