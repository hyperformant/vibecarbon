# 2026-12-02: Provider facts live on the provider classes, and callers stop branching on a provider id (#688)

A refactor: no provider sends or answers anything it did not before. Each
provider has one `OS_IMAGE`, read by both of its Pulumi programs, scale's
replacement server and the autoscaler config. `configure`'s provider menu,
the app key's shared-key reason and destroy's CSI driver table read provider
statics (`OBJECT_STORAGE_LABEL`, `TOKEN_COMPANION_ENV`,
`appKeySharedCause`, `CSI_DRIVER`) instead of tables keyed by provider id.
The default provider for an environment with none on record comes only from
`providerIdFor`. `deleteFirewallByName` (four providers), `k8sRegionProblem`
(Linode, Vultr) and Linode's wait loop share one body each in `base.js`. The
DigitalOcean and Vultr reserved-IP code left from before their k8s clusters
dropped reserved IPs is gone.

**Why:** a fact written in a provider class and again in a table elsewhere
gets changed in one place. A new provider had to be added to each table by
hand, and missing one left it without a menu hint, a CSI reader or a status
reason.

**Do not undo:** the provider facts stay on the classes. (`configure`'s
token-only rule for Hetzner, Linode and Vultr, kept here as an id check, was
decided again the same day: see the entry above.)

**Guard:** `tests/unit/providers/ubuntu-release-census.test.ts` (each
program reads `OS_IMAGE` and restates no image),
`tests/unit/configure/providers-menu.test.ts` (every hint and env key), and
the per-provider tables in `lookup-and-delete-errors.test.ts`.
