# 2026-12-02: A create reuses a server of its name only by its labels, autoscaler workers are reaped by their labels alone, and no environment name ends in -primary or -standby (#701)

Three fixes to ownership by name. Each provider's `createServer` that finds
its name taken (DigitalOcean, Linode, Vultr and Scaleway look before the POST,
Hetzner after its `uniqueness_error`) reuses that server only when it carries
every label the create sends; otherwise it refuses, naming the server and the
labels it lacks, and never uses or deletes it. The check is written once,
`findReusableServer` in `src/lib/providers/base.js`, and its lookup is strict.
`cleanupAutoscalerWorkers` (`src/destroy.js`) takes a worker by its
`cluster-autoscaler/node`, `cluster` and `environment` labels alone: the
fallback that took any unlabelled server in the network named
`<cluster>-network` is gone. And `deploy` refuses an environment name ending
in `-primary` or `-standby` (`environmentNameProblem` in
`src/lib/environment-name.js`), in its prompt, in the `vibecarbon` menu's
prompt, and for a name given on the command line.

**Why:** the five copies took the first server of the name, whoever's it was,
with a soft lookup that read a refused listing as "none". Scale's replacement
is `<project>-<env>[-role]-new`, which project `proj-e2` env `primary-new`, or
an environment of this project called `<env>-new`, also makes. Scale adopted
that server, and deleted it when a later step failed
(`deleteUnusedReplacement`). The autoscaler fallback deleted a server by the
network's name, the proof #651 and #699 removed elsewhere, and was kept only
for pre-Phase-4 workers, of which none are left. An HA environment `e2` gives its sides' stacks, servers
and `environment` labels `e2-primary` and `e2-standby`; an environment
literally called `e2-primary` shared them, so a destroy of either took the
other's servers and firewall, and `environmentForStack` read it as `e2`.
`project` is not needed on the autoscaler match: `cluster` is
`<project>-<env>`, so with `environment` it names one project. `-new` is not
refused: it collides by name only (scale labels its replacement with the
plain environment), and with the label check a collision refuses the scale
instead of taking the server.

**Do not undo:** do not reuse a server found by its name without its labels,
in a create or anywhere else, and do not make the lookup soft again. Do not
bring back a label-less autoscaler match. Do not accept an environment name
that ends in an HA side's suffix.

**Guard:** `tests/unit/providers/create-server-labels.test.ts` (per provider:
reuse with every label, refusal of another project's, another
environment's, an unlabelled and an unmanaged server with nothing deleted, a
strict lookup; an autoscaled worker as created is the one destroy reaps),
`tests/unit/destroy/hyphen-name-collisions.test.ts` (a census: every
`createServer` asks `findReusableServer` and none looks a server up by name
itself; `findReusableServer` asks strictly and compares the labels),
`tests/unit/lib/environment-name.test.ts`.
