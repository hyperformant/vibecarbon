# 2026-12-02: Destroy deletes an HA deploy's health checks, and every DNS backend has one shape (#689)

Destroy now deletes the Cloudflare health checks an HA deploy creates. One
function names a node's check, `haHealthCheckName`
(`src/lib/dns-provider.js`): the project and the node's Pulumi stack,
`<env>-primary` or `<env>-standby`. Both HA DNS writers pass that name to
`setupHA`, and destroy derives the same names from the saved config
(`planDestroyTargets`), with the domain's own check (`<domain>-health`,
which the warm-up writes on every tier).

Every DNS backend takes `setupSimple`, `setupHA`, `upsertApexAndWildcard`
and `deleteApexAndWildcard` from `dnsBackend`
(`src/lib/dns-backend-helpers.js`), built from the backend's own record
writer and delete. A backend keeps its own where its model differs:
Scaleway's pair delete, Hetzner's upsert, and Cloudflare's setups and
upsert. One `RECORD_TTL` (60) replaced ten TTL constants. DigitalOcean's,
Linode's and Vultr's DNS backends walk pages with their provider's exported
walk (`walkDigitalOceanPages`, `walkLinodePages`, `walkVultrCursor`), as
Hetzner's already did with `listHetznerPages`.

**Why:** k8s-ha named its checks by region (`<project>-<region>`, so two
environments in the same regions shared them), and destroy deleted
`<server.name>-health` over servers k8s-ha saves as `primary` and
`standby`: every k8s-ha check was left behind. DigitalOcean's and Vultr's
setup and delete functions were a 134-line clone, and each of the three DNS
page walks copied its provider's loop.

**Do not undo:**
- Name a node's check by its stack, never by its role or region: a
  failover swaps the roles, and the stack stays with the node. Destroy
  derives the names from the saved config.
- Scaleway's pair delete stays sequential: two PATCHes in flight race on
  the zone's SOA serial. Hetzner's upsert stays its own: its writes return
  rrsets. Cloudflare's setups create health checks and write at TTL 1
  ("auto").
- A provider walk returns the failed `response` so its DNS backend can
  throw the API's own message. The provider module's own listings drop it,
  so the provider classes answer with the status alone, as before.

**Guard:** `ha-health-check-names.test.ts` (the names deploy creates equal
the names destroy deletes, for both HA tiers, before and after a failover),
`dns-backend.test.ts`, `dns-failover-ttl-census`, `dns-page-walk.test.ts`,
`shared-helper-consumers`.

Replaced in part on 2026-12-10: the backends write and delete one record, the
hostname (`docs/decisions/2026-12-10-an-environment-has-one-dns-record.md`). The functions are `upsertDomainRecord` and
`deleteDomainRecord`, and Scaleway's delete is the one `dnsBackend` builds: a
single PATCH has nothing to race.
