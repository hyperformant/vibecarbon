# 2026-11-07: MIT licence, no keys, no paid tiers (#382)

The licence is MIT. The licensing module, `activate`, `deactivate` and the
checkout routes are gone. A trademark policy replaces the terms file.

**Why:** adoption matters more than revenue at this stage. No licence had been
sold.

**Do not undo:** do not reintroduce keys, licence checks or tier gating.
Releases up to v0.52.0 stay under the terms they shipped with.

The two guards that watched for the old surface coming back (a census of
banned strings and a deploy test against a stand-in licence server) were
removed on 2026-11-17 with the last stored signing key. Nothing is left to
revive: this entry is the record.
