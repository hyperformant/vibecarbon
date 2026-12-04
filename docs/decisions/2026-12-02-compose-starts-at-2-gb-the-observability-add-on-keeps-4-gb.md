# 2026-12-02: Compose starts at 2 GB; the observability add-on keeps 4 GB

A compose or compose-ha server defaults to the cheapest type with 2 GB of RAM.
A project with `services.observability` on keeps the 4 GB floor
(`composeFloor` in `src/lib/sizing.js`, passed as `minRamGb` by the deploy
wizard and `scale`). k8s floors are unchanged.

**Why:** the 2x rule from #242 on newer measurements
(`tests/results/e2e.db`, `memory_used_mb`). Compose without add-ons peaked at
782 MB (Hetzner, 2026-11-17), so 1.56 GB, the 2 GB tier. With observability,
compose peaked at 1,223 MB and compose-ha at 1,303 MB per node (all
providers, 2026-11-12/13), so 2.6 GB, the 4 GB tier. Since #194 the stack has
far fewer containers, and the app image is built on the operator's machine,
so the server needs no build memory.

**Do not undo:** recorded types still win: an environment deployed on 4 GB
stays there, and `scale` keeps its recorded type. The 2 GB types are 1 vCPU
on DigitalOcean, Vultr and Linode; compose peaked at 46% of 2 vCPU.

**Guard:** `tests/unit/lib/sizing.test.ts` (composeFloor),
`tests/unit/providers/role-candidates-census.test.ts`.
