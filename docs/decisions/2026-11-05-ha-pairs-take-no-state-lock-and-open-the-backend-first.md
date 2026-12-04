# 2026-11-05: HA pairs take no state lock, and open the state backend first (#343)

Primary and standby run their Pulumi engines side by side against one state
bucket. The in-process lock (`src/lib/iac/state-lock.js`) now serializes only
`syncServerState`'s export, edit and import. Every HA deploy opens the backend
once before the pair starts (`openStateBackend`, the `open-state-backend`
step).

**Why:** from 2026-08-15 the lock kept the two engines apart, after run
31898658781's Hetzner leg logged throttles in 38 of 40 state-backend recovery
events. They landed 2 to 150 s after the bucket was created, on buckets probed
in their first second, which `bucketQuietMs` (`hetzner-s3.js`) now prevents.
With that pause, `up` outside the lock on new Hetzner buckets took compose-ha
from 212 s to 184 and 201 s and k8s-ha from 330 s to 260 and 247 s, with no
backpressure. 80 pairs of unlocked preparations on 2026-11-05 (7,520 requests
across all five providers, statuses read at a proxy because Pulumi's S3 client
retries a 503 without saying so) saw no 503, 429 or SlowDown. Two selects on a
new bucket both initialize `.pulumi/meta.yaml`, a race that failed a k8s-ha
deploy on 2026-04-28 (`NoSuchKey`). 49 of the pairs hit that case without
failing, which only bounds it, hence the open step. It runs on every HA
deploy: a run that created the bucket and stopped before the open leaves one
with no meta.yaml.

**Do not undo:** do not answer throttles with a stagger or a wider retry
ladder. Each retry is one more request against a store already falling behind.
A throttle is absorbed by `withStateBackendRetry` and counted as
`backpressure` in the `[state]` line, which the e2e budgets fail on.
