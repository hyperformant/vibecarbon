# 2026-08-22: Hetzner offers only orderable SKUs, and maps ARM to x86 by spec

`HetznerProvider.isLocationOrderable` is the one test for whether a server
type can be ordered in a location: it excludes an entry with a `deprecation`
or with `available: false` (a missing `available` counts as orderable). Every
offer path and the provisioner use it. `ARM_TO_AMD64` is the one ARM to x86
map, by spec onto the current `cpx*2` line: cax11 to cpx22, cax21 to cpx32,
cax31 to cpx42, cax41 to cpx62 (vCPU and RAM equal, disk equal or larger). An
unmapped `cax*` falls back to DEFAULT_COMPOSE_TYPE. This predates the first
public commit (2026-08-22).

**Why:** the filter once read only `deprecation`. The whole `cx*3` line read
`available: false` in all three EU locations, and the CLI kept offering SKUs
the API refused to place; `available` flips without notice, in both
directions. For the ARM map, Hetzner's ARM line runs one family digit richer
than the AMD line at the same suffix, so `cax<N>1` to `cpx<N>1` would halve
the RAM (cax11 would land on 2 GB). `cax*` only existed in fsn1, hel1 and
nbg1, where Hetzner made the whole `cpx*1` line unorderable on 2026-01-01, and
`cx*3` reads unavailable there.

**Do not undo:** do not check only `deprecation`, and do not add a second
ARM map (a parallel one existed briefly and the two disagreed). Do not map by
numeric suffix or onto `cpx*1`.

**Guard:** `tests/unit/providers/hetzner-availability.test.ts`.
