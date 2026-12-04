# 2026-12-02: The e2e preflight fails on a 401 for every provider (#670)

The e2e preflight's Hetzner API check and its Cloudflare token check fail on a
401, as the DigitalOcean, Linode, Vultr and Scaleway checks already did. A run
with a bad `HETZNER_API_TOKEN` stops at the `hetzner` line with
`unauthorized (401)` before anything is provisioned.

**Why:** the checks are each written out, and the option that makes a 401 fail
came with DigitalOcean's and was copied to the three after it. Hetzner's and
Cloudflare's never got it, so a bad token read as a healthy API and the run
went on. Proven with a fake: one table of answers (200, 401, 403, 503, a
network error) reads the same on all five providers and Cloudflare. Not proven
against the real APIs: that each answers a bad token with a 401.

**Do not undo:** a check that sends the run's token fails on a 401. Only the
checks that send none (Docker Hub, the object-storage HEADs) read a 401 as
"the endpoint is up". A 403 still reads as up on every provider: that is the
same for all five, and nobody has decided what a 403 should mean.

**Guard:** `tests/unit/e2e/preflight-api-health.test.ts`.
