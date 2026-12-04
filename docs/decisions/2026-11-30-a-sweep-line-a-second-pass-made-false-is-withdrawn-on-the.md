# 2026-11-30: A sweep line a second pass made false is withdrawn on the provider's word (#629)

Every LEAK or UNVERIFIED line the k8s sweeps record between a stack's first
`pulumi destroy` and its second goes through `recordSweepLine`, which needs
the read that can prove the resource gone, or the reason no later step can
change the line. After the second passes, `withdrawGoneSweepLines` asks each
read once, only for a stack whose destroy ran again, and takes the line back
only when the provider proves the resource gone: a listing read whole without
it (`backstopResourceListed`, every class on every provider the sweeps record
it for), or a read by address that answers not found. Still there, an error or
an unclear answer keeps the line. It runs before the bucket and config steps,
the report and the exit code. The orphaned-server sweep also names a server by
`serverName`, so a Vultr or Linode server is no longer printed `undefined`.

**Why:** Vultr run 46477456182 (k8s final-destroy): the first pass failed on a
500 detaching the db instance from its VPC. The orphaned-server sweep deleted
both servers, Vultr finished the detach after it answered, and the backstop's
VPC delete seconds later was refused ("servers are attached"). The stack's
second pass then deleted the VPC (its prune dropped the instances and firewall
rules, not the Vpc) and returned `destroyed: true`. The LEAK line stayed: both
buckets were kept and destroy exited 2 over an empty account.

**Do not undo:** do not withdraw a line on anything but a read that answers
`true` for gone: a timeout, a listing that stopped early, a non-boolean, or a
provider with no read for the kind keeps it. Do not retry the backstop delete
or wait for Vultr's detach instead: the second pass already removes what the
stack's state holds, and a retry ladder only hides why the delete was refused.
Do not record a sweep line straight into the ledger in that window.

**Still open on DigitalOcean:** DigitalOcean keeps listing a deleted SSH key
for up to a minute, and a released reserved IP still answers its read by
address for a while, so the read right after the second pass can still find
what that pass removed, and this false leak can still happen there. It fails
safe: the line stays, the buckets are kept, and the re-run finds nothing and
finishes clean. Do not chase it as a regression, and do not add a wait for it.

**Guard:** `tests/unit/destroy/stale-sweep-line.test.ts` (the run end to end
through the -purge bucket step, the line kept when the VPC is still there or
the read fails, each class withdrawn and kept), the AST census
`tests/unit/destroy/sweep-line-recheck-census.test.ts` (nothing reached from
the window writes a leak or unverified line but `recordSweepLine`), and
`tests/unit/providers/backstop-resource-listed.test.ts` (every kind on every
provider: an empty account is `false`, a 503 throws).
