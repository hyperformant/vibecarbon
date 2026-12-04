# 2026-08-13: The state backend's checksum fix is Scaleway-only

The Pulumi S3 state-backend URL overrides the request checksum mode only for
providers that opt in, which is Scaleway alone.

**Why:** CI run 31663154544, `E2E (scaleway)` died about 90 s in at the first
state write: `write ".pulumi/meta.yaml": ... PutObject, StatusCode: 400,
InvalidRequest: Value for x-amz-checksum-sha256 header is invalid.` Pulumi
3.256.0 injects `request_checksum_calculation=when_required` into every s3://
backend URL with a custom `endpoint`, and the gocloud.dev it vendors sends the
literal `x-amz-checksum-sha256: UNSIGNED-PAYLOAD`. Scaleway rejects it. On the
same run and Pulumi, Hetzner, DigitalOcean and Vultr ran green with it.

**Do not undo:** do not set `when_supported` for every provider. It brings back
the CRC32 aws-chunked upload that Pulumi's injection was added to work around
for other third-party stores (pulumi/pulumi#23764).

**Guard:** `tests/unit/iac/state-backend-checksum.test.ts` (its "no parameter
for anyone else" assertions are the real guard).
