# 2026-12-02: One saved shape for an HA pair, one reader, one role swap (#693)

A refactor, the base for one failover flow and for merging compose-ha's
deploy steps. The two HA tiers saved their pair in two shapes: compose-ha put
`role: primary|standby` on its two `servers[]` entries, k8s-ha recorded the
clusters under `ha.primary` / `ha.standby` and put the same roles on
`servers[]` too. Two swaps (`swapHaRoles` in failover.js, `swapComposeHaRoles`
in compose/ha.js) flipped them, and readers guessed from either record,
from entry names, or from `servers[]` order.

The shape now, for both tiers:

- `ha.primary` and `ha.standby` are the record of the roles. Each names the
  Pulumi stack serving that role (`stack`, `<env>-primary` or
  `<env>-standby`, the identity a node or cluster is born with). On k8s-ha
  each also carries its cluster's addresses (`masterIp`, `ingressIp`,
  `floatingIp`, `dbIp`, `dbPrivateIp`), `region` and server types;
  `standbyWorkerSpec` and `scaleUpList` stay k8s-only.
- A `servers[]` entry of an HA side carries its `stack` and no role. Array
  order and names say nothing about who is primary. Single k8s entries keep
  `role: master|db|worker`; a single compose entry has none.
- `resolvePair(envConfig)` (src/lib/cli/resolve-primary.js) is the one
  reader: each side is its `ha.<role>` record merged over the `servers[]`
  entry of the stack it names. `resolvePrimary`, `serverRole`, destroy,
  status, scale, update, restore, diagnose and failover read through it.
  Both roles naming one stack is refused with the record to fix: no deploy
  guesses which node holds the live database.
- `swapHaRoles` (src/lib/deploy/failover-guard.js) is the one swap. It
  exchanges the two `ha` objects and nothing else, takes the regions from
  the sides, records the attempt id, and throws on a missing environment or
  pair (the k8s copy only warned).
- Every tier's deploy result lists its nodes in one shape
  (`deployResult.nodes`: role, name, ip, region, stack, types), and the
  final save writes `servers[]` and the pair from it (`nodesRecord`). The
  guesses it replaced (`deployedPrimaryIp`, the per-tier `servers[]`
  builders, "prefer the persisted servers if some have an id") are gone.

No migration: an environment saved in the old shape reads as having no
recorded primary until it is deployed again.

**Why:** a failover that swaps roles in two places can be saved half done,
and every reader that picked one of the two records, or a name, could act on
the retired node.

**Do not undo:** do not put a role back on a `servers[]` entry of an HA side,
and do not read `ha.primary` / `ha.standby` by hand outside resolvePair and
the files that write them. A failover changes the roles in one place only.

**Guard:** `tests/unit/cli/no-positional-primary-census.test.ts` (the pair is
read only through resolvePair), `tests/unit/deploy/ha-records-round-trip.test.ts`
(each tier's final save reads back, and swapped after the swap),
`tests/unit/failover/swap-ha-roles.test.ts`, `tests/unit/cli/resolve-primary.test.ts`.
