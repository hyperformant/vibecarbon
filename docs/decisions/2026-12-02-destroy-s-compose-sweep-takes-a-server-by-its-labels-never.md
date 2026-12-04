# 2026-12-02: Destroy's compose sweep takes a server by its labels, never by its name (#699)

The compose tiers' surviving-server sweep (`sweepEnvironmentServers` in
`src/lib/destroy/server-sweep.js`) deletes a server only when it carries
`managed-by=vibecarbon`, this project and one of this environment's
`environment` values. A server named in the environment's name family
(`<project>-<env>`, `-primary`, `-standby`, each with scale's `-new` twin) was
taken without its labels. The family (`environmentServerNames`,
`src/lib/destroy/server-naming.js`) and its census are gone.

**Why:** the family took another project's server, or one made by hand, on
every compose and compose-ha destroy: project `proj-e2` env `standby-new` makes
`proj-e2-standby-new`, a name project `proj` env `e2` has too. It was the last
name-only ownership path after #651. It was kept for a provider that drops
labels and for servers made before labels. No provider drops them, and there
are no known users with such a server. Every server vibecarbon creates carries
the labels: the Pulumi programs through `stackIdentity`, and scale's
replacement through `buildReplacementServerArgs`, which each provider's
`createServer` sends.

**Do not undo:** do not take a server's name as proof that it is this
environment's, in the sweep or in any other server delete. A server the
labels do not claim is someone else's.

**Guard:** `tests/unit/destroy/scale-replacement-server-leak.test.ts` (on each
provider's encoding: scale's `-new` server as its `createServer` sends it, and
a renamed one, are swept; a server with one of the environment's names and
another pair's labels, no labels, or no `managed-by` is not),
`tests/unit/destroy/compose-teardown-stacks.test.ts`,
`tests/unit/destroy/hyphen-name-collisions.test.ts` (a census over every
server delete and create in `src/`: each delete uses an id it holds or picks
by labels, and no predicate that reads the labels reads the name; scale's
replacement and the autoscaler are the only creates outside Pulumi).
