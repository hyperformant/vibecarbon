# 2026-12-01: Small leftovers from the reviews and proof runs close: what upgrade, destroy and the lock stop say, and what the censuses reach (#647)

Ten items the reviews of #635 to #642 and proof runs 2 and 3 left behind. The
stop after a repo's first run on a new lock now says that the run deleted the
branch Flux follows, and that Flux keeps what it has until a build makes it
again. `destroy`'s help names the write side it leaves at GitHub next to the
read-only Flux keys. `upgrade` says to look at the diff, commit and push, names
each file it parked as `.upgrade-new`, and no longer prints a template line
that points at itself. A stalled failover's stand-down lines warn that any
deploy before the provider settles asks for the same resize again, and the
worker count it reports includes the old half of a replace, which still bills.

**Why:** proof run 2 read the public flip as a first-run message, and a
`-y` upgrade left 3 files as `.upgrade-new` with no next step and printed
"0.41.0 to 0.41.0" over 63 updated files. #635's reviewer found that the count
skipped a replace's old half, so a standby could read as holding nothing while
a server still billed.

**Do not undo:** counting the old half in `serversInState`. It is a count of
what exists and bills, not of what the program wants.

**Guard:** `tests/unit/upgrade/outro.test.ts`, the destroy help test in
`provider-neutral-strings.test.ts`, the stand-down lines in `pilot-flow.test.ts`,
the census follow-through in `deploy-branch-writer-census.test.ts` (a reusable
workflow takes its callers' triggers, however many calls deep), rule 4's
`status: 'deploying'` exception in `deploy-mode-literal-census.test.ts`, and
`tests/unit/diagnose/api-probe.test.ts` (the 15 s no-answer path, with a fake
child that is stopped at the bound it was given).
