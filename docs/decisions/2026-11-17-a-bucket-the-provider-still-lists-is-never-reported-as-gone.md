# 2026-11-17: A bucket the provider still lists is never reported as gone

When a bucket's delete answers "no such bucket" and a HeadBucket in every
region the keys reach finds nothing, `destroy` and the e2e sweeps now read the
provider's bucket listing once more before they say anything. Only a listing
that was read and no longer shows the bucket makes it gone. A bucket still
listed, or a listing that cannot be read, is "cannot tell": `destroy -purge`
records the app or backups bucket as UNVERIFIED and exits 2, with a hint to
look in the console in about 15 minutes, and the sweep fails for that bucket.
The same check guards the "state bucket does not exist" verdict that lets a
destroy skip a Pulumi stack, and the age-based bucket reaper now fails a
bucket it listed, skipped as "not at this endpoint" and then deleted nowhere.

**Why:** on 2026-11-16 a Hetzner compose e2e deploy stopped on a new bucket
that would not answer. For the next 20 minutes that bucket answered
NoSuchBucket to the delete and 404 to every HeadBucket while ListBuckets on
the same endpoint still showed it. `destroy` printed "not found in any region
(already deleted or never created)", the sweep printed "already gone (stale
listing)", and a billable bucket stayed until it was deleted by hand. This is
the known Hetzner behaviour after an early read (2026-11-05, longest seen
894 s), so "no such bucket, and no HeadBucket finds it" is not proof there.
The listing was the one answer that told the truth.

The check reads once and decides what to say. It does not wait and does not
try the delete again. Listings lag real deletes too, so it can be wrong the
other way: measured on 2026-11-17, Hetzner dropped 14 of 15 deleted buckets
from ListBuckets by the first read after the delete was acknowledged, and the
last by the next read, under half a second, in all three locations.
DigitalOcean keeps a deleted bucket listed for 1 to 3 s. The second read comes
after the failed delete and the whole HeadBucket search, so a sweep that runs
right behind a clean destroy fails only when a provider's listing lags longer
than those round trips. Linode, Vultr and Scaleway are not measured.

**Do not undo:** do not go back to treating "no region holds it" as gone, and
do not add a wait or a second delete to ride out the 15 minutes or the listing
lag. If a provider's listing lag starts failing clean sweeps, measure it and
remove the early read. The hint names the console and not a destroy rerun on
purpose: a bucket line does not keep the environment's entry, so a rerun would
find nothing to run against.

**Guard:** `tests/unit/destroy/purge-locate-key-scope.test.ts` (the incident
on all five providers, through each real store class),
`tests/unit/e2e/bucket-already-gone.test.ts`, the five
`tests/unit/e2e/sweep-*.test.ts`, `tests/unit/iac/remove-stack-state.test.ts`
and `tests/unit/e2e/bucket-gone-census.test.ts`.
