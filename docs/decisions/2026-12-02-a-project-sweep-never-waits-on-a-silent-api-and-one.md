# 2026-12-02: A project sweep never waits on a silent API, and one provider's failure does not stop the rest (#651)

Every network call the e2e sweeps make now has a bound that fails. The REST calls go through `boundedFetch` (`tests/e2e/utils/bounded-fetch.js`, 30 s, no retry), the DigitalOcean Spaces ListBuckets client has a 10 s connect and 15 s silence bound with one try, and `fetchWithRetry` gives each attempt 60 s. `tests/e2e/sweep-project.ts` loads the network defaults, prints `<project> (<provider>): sweeping...` before each provider, carries on past a provider that throws, and exits 1 listing every provider that threw or could not read a listing.

**Why:** proof run 2's teardown ran `sweep-project.ts` for a k8s-ha project. Hetzner finished, then nothing printed for 600 s until the operator's `timeout` killed it, and Linode, Vultr and Scaleway were never swept. The DigitalOcean section built a bare `S3Client` for ListBuckets (the AWS SDK has no bound by default, so a silent endpoint holds a call about 15 minutes, and the sweep asks ten regions in turn) and made every REST call with a bare `fetch`. `tests/unit/lib/s3-client-timeouts.test.ts` kept `src/` on bounded clients but never looked at `tests/e2e`.

**Compatibility note:** one cloud API attempt that gets no answer in 60 s now fails the command at once, where it used to wait up to 5 x 300 s.

**Do not undo:** do not add a retry around a sweep call; an unreadable listing marks the sweep incomplete and says so. Do not lift the bound to the CLI's 60 s for Spaces: ten silent regions at 60 s is the 600 s hang again.

**Guard:** `tests/unit/e2e/sweep-network-bounds.test.ts` (a real silent server under the DigitalOcean sweep, and a census over every sweep file for a bare `fetch(` or an unbounded `S3Client`), `tests/unit/lib/fetch-retry-timeout.test.ts`, `tests/unit/e2e/sweep-project-cli.test.ts` (`sweepAll`, the loop under `sweep-project.ts`, with fakes: a throw, an unreadable listing, a hang that ends at its own bound).
