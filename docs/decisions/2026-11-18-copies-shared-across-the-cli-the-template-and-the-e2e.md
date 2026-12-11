# 2026-11-18: Copies shared across the CLI, the template and the e2e harness

One pass removed code that was written more than once: per-provider methods
moved to `BaseProvider` (catalog reads, `deleteServer`, `waitForServer`,
`getServerSummary`, `listServers`, a bare authenticated request and a
delete-if-gone); the DNS backends share their setup flows and record helpers
(`src/lib/dns-backend-helpers.js`); every database-pod command is built by
`dbExecArgv`; the five e2e sweeps share their context, bucket pass and banner
(`tests/e2e/utils/sweep-core.ts`) and one page walker; the template shares its
sidebar items, list controls, request validation and auth page shell. `pnpm
dupes` (jscpd) went from 121 clones to 51, and `pnpm unused` (knip) reports
unused exports.

**Why:** copies had drifted into bugs. Each entry below dated 2026-11-18 is a
bug that existed in one copy and not in its siblings.

**Do not undo:**
- The bare requests stay bare. `bareRequest` sends no JSON `Content-Type`,
  which `apiRequest` adds; folding them together changes what every provider
  receives.
- The compose and k8s failover flows, the two SSH runners (one returns false,
  one throws) and each DNS backend's `HA_TTL` and `deleteApexAndWildcard` stay
  separate on purpose. (Replaced 2026-12-02, #689: one `RECORD_TTL`, and
  `dnsBackend` builds every backend's `deleteApexAndWildcard` but Scaleway's
  sequential one. Replaced again 2026-12-10: one record, so
  `dnsBackend` builds every backend's `deleteDomainRecord`, Scaleway's too.)
- A k3s database node boots from the worker script with the `db` role
  (`loadCloudInit(script, { role: 'db' })`). It does not include the host
  reporter: the deploy installs that over SSH.

**Guard:** `.jscpd.json` threshold; the censuses each refactor repointed
(`pod-exec-bound-census`, `list-endpoint-pagination-sweep`,
`bucket-gone-census`, `shared-helper-consumers`).
