# 2026-11-05: Linode storage uses only E0 and E1 endpoints (#343)

Linode Object Storage is used only on E0 and E1 endpoints. A compute region
without one stores in the nearest region that has one (`COMPUTE_TO_S3`), and
the deploy says so (`storageRegionNote`). The endpoint is the one the account
is assigned in that region, read from `GET /v4/object-storage/endpoints`
(`resolveAccountS3Region`); `LINODE_STORAGE_REGION` overrides it.

**Why:** E2 and E3 answer PutBucketCors with 501, so a browser cannot upload
to them, and the app stores files through presigned uploads. E0 and E1 took
the CORS rule in all nine regions that have them, with 30 of 30 preflights and
a presigned PUT and GET each. Linode assigns each account one cluster per
region, and not always the `-1` one the docs list: a real account got
`us-iad-10` (verified 2026-08-08).

**Do not undo:** do not offer an E2 or E3 endpoint, and do not assume the
`-1` cluster for a region.
