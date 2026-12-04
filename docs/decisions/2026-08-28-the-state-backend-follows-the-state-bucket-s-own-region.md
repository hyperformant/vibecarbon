# 2026-08-28: The state backend follows the state bucket's own region

**Why:** a region-scoped object store serves a bucket only at its region's
hostname. A scenario changed region and every state operation returned
NoSuchBucket.
