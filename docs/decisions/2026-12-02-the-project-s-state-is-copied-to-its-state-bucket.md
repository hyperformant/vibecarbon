# 2026-12-02: The project's state is copied to its state bucket (#683)

Once a deploy has created the state bucket, `.vibecarbon/state.json` is also
kept there as `vibecarbon/<project>/state.json`, and `.vibecarbon.json`
records where under `stateStore`. Commands that work on deployed environments
read the copy when they start and send their changes when they end
(`syncsState` in the command registry). On a machine with no state file, a
command stops when the copy cannot be read or the bucket holds none.
`destroy -purge` of the last environment deletes the copy and the pointer, and
`destroy` with no environments left looks for leftover stacks in the pointer's
bucket (it read `projectConfig.s3Config`, which nothing writes), and says the
bucket could not be checked when its listing could not be read.

A journal (the failover in flight, the write fence, the scale cutover, a
server replacement) is written to the state file on this machine at once and
reaches the bucket with the command's end sync, so a second machine sees it
only after that. A failover, a scale and a deploy never need the copy once
this machine has the state file.

**Why:** with state out of git, a second machine had no environments, and a
lost laptop took the safety journals with it. A clone with the credentials
and no `.vibecarbon/` folder also passed the deploy key check as a first
deploy and made a new key, which on DigitalOcean replaces the server and its
database.

**Do not undo:** do not send from inside `updateProjectConfig` (it is
synchronous under a lock), do not add a retry around these calls (one
attempt, 10 s, and the next command sends what is left), and do not let
either side overwrite the other when both changed: the operator chooses. The
bucket is never created or probed for this; the first write happens only
after the deploy's own bucket check returned. Do not let a command go on when
`stateStore` is set, this machine has no state file and the copy could not be
had: that is the clone above. Deploy keys and kubeconfigs are never copied.
Do not make a failover or a scale wait on the bucket before a guarded step: a
version that refused the step when its journal could not be sent was written
and taken out before this merged. The bucket may sit in the region that is
down, and the round trips fell inside the time writes are off.

**Guard:** `tests/unit/lib/state-copy.test.ts`,
`tests/unit/cli/command-registry.test.ts`,
`tests/unit/deploy/deploy-key-on-a-clone.test.ts`,
`tests/unit/deploy/state-copy-first-deploy.test.ts`,
`tests/unit/destroy/state-copy-removal.test.ts`,
`tests/unit/destroy/orphan-gate.test.ts`,
`tests/integration/cli/_global/state-copy.test.ts`, the e2e check
`checkStateCopy`.
