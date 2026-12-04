# 2026-08-15: Every mitigation names its root-cause class and attribution

Every mitigation site (transient-error classifiers, retry-ladder delays) is
registered in `docs/mitigations.yml` under a root-cause class with an
attribution, and a census enforces the mitigation policy in AGENTS.md: one
mitigation per class until a root-cause fix has landed.

**Why:** the attribution audit of 2026-08-15 classified 48 attribution-bearing
commits (10 proven external, 15 asserted external, 23 ours) and found five
asserted "flakes" that were later proved to be our own defects (5a82331d,
8e45726c, 3dd719ac, 0fbb296f, d592ec6f). An external attribution asserted from
error text carries no proof debt, so mitigation layers built up against it
unchallenged: seven deep in `src/lib/iac/index.js` before the 2026-08-14
post-mortem. The 2026-04-27 quota row had retried our own leaked servers as
"infra".

**Do not undo:** our own defects are never eligible for scenario auto-retry,
asserting an external cause needs a proof-debt spec, and claiming it proven
needs hard evidence (a run id, request id, upstream issue, URL or commit).

**Guard:** `tests/unit/lib/mitigation-attribution-census.test.ts`.
