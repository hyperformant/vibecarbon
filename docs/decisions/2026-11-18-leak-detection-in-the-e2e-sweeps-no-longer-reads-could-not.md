# 2026-11-18: Leak detection in the e2e sweeps no longer reads "could not look" as clean

- A listing that runs out of its 20-page budget is incomplete, not complete.
- The Hetzner sweep counts a delete only when the API accepted it; a refused
  delete or a pass that throws fails the sweep and names the resource.
- `scripts/sweep-hetzner.js` exits 1 when it has no keys, cannot list buckets
  or a bucket delete fails.
- The sweeps list load balancers and networks themselves, because the
  provider methods answer `[]` on a failed call; a `false` from
  `deleteLoadBalancer` is a failed delete.
- The Vultr banner counts reserved IPs, the Hetzner sweep refuses a project
  name under 4 characters, and preflight reads every page. (Replaced for Vultr
  on 2026-11-27: its clusters make no reserved IP, so its sweep has no
  reserved-IP pass, and the residue audit still lists every one.)

**Why:** each of these let a sweep report success without having looked, and a
leaked resource bills until someone finds it.

**Do not undo:** `complete: true` means the provider said there is no next
page. Do not route a sweep listing back through a provider method that
swallows a failed call.

**Guard:** `tests/unit/e2e/sweep-page-guard.test.ts`,
`sweep-hetzner-compute.test.ts`, `sweep-load-balancers-networks.test.ts`,
`sweep-reserved-ips.test.ts`, `preflight-project-clean.test.ts`,
`tests/unit/scripts/sweep-hetzner-buckets.test.ts`.
