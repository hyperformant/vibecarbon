# 2026-08-15: State-backend failures are classified once, and every up reports its state traffic

`classifyStateError` (`src/lib/iac/state-error.js`) decides once, as a pure
function, what a state-backend failure was and whether it provably came before
any cloud change. Callers act on the result. `state-telemetry.js` counts the
Pulumi operations a process starts and the retries and waits they cause, and
every `up` ends with one `[state]` line.

**Why:** run 31898658781 failed in a recovery nested inside another recovery's
catch block: the re-run helper's outputs read failed with `no stack named`,
and the handler that knew that recovery was the catch block it was already
in. Seven nested branches each re-derived from a string whether resources had
changed. The analysis meant grepping a 12k-line CI log, and seven causes
logged as one "throttled" line had been misread as read-after-write staleness
for months.

**Do not undo:** do not add a recovery branch that classifies its own error.
Anything unrecognised is `unknown`, never pre-mutation: a `stack`-verb failure
comes after the update, and rerunning there could provision everything twice.

**Guard:** `tests/unit/iac/fixtures/state-error-corpus.ts` quotes every
recognised signature with its date.
