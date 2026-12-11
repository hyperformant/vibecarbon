# 2026-12-10: The built-in Redis has its own memory ceiling

The Redis every k8s deploy runs (`carbon/k8s/base/redis/deployment.yaml`)
starts with `--maxmemory 384mb --maxmemory-policy allkeys-lru`, below its
512Mi container limit.

**Why:** it holds the rate limit counters, one key per client address, so
how many keys it holds is the clients' choice. Without a ceiling of its own
it grows to the container limit, is OOM-killed and restarts empty, which
resets every rate limit at once. At its own ceiling it drops the least
recently used key instead: a flood of new addresses pushes out idle counters
first, and the counters of clients still sending stay. Redis's own docs
recommend `allkeys-lru` when every key carries an expiry, and it needs no TTL
to evict, so a key the app's own code writes without one is evicted too
rather than refused.

**Do not undo:** do not raise `--maxmemory` to the container limit or drop
it: Redis's own overhead lives above it, and a ceiling at the limit is the
OOM kill again. Raise both together.

**Guard:** `tests/unit/template/addon-redis-wiring.test.ts` (the ceiling is at
most 75% of the memory limit, the policy is `allkeys-lru`).
