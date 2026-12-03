---
name: clean-tests
description: Use when auditing, pruning or classifying the tests in this repo, or when asked to find vacuous, brittle, flaky, redundant, stale or unclear tests, tests that excuse a hack, or tests whose rationale belongs in an ADR. Records a baseline (pass/fail, runtime, coverage), classifies every test into one of nine categories, acts on each with one commit per category, re-runs and compares, and reports counts and every deleted test. Never modifies production code. Triggers on "clean tests", "test audit", "audit the tests", "prune tests", "flaky tests", "vacuous tests", /clean-tests.
---

# Clean tests

Every test case (each `it` or `test`) gets one category and one action:

| Category | What it is | Action |
|---|---|---|
| **Valuable** | Fails if the behavior it names breaks, and stays green through behavior-preserving refactors. | Keep. |
| **Vacuous** | Cannot fail for a meaningful reason: no assertions, asserts only what a mock was set to return, or repeats the implementation's own logic. | Delete. |
| **Brittle** | Asserts structure (call order, private state, exact mock interactions) instead of observable behavior, so a harmless refactor breaks it. | Rewrite to assert observable behavior; delete if none is possible. |
| **Flaky** | Non-deterministic: time, ordering, shared state, network, randomness, concurrency. | Fix the root cause when it is clear; otherwise quarantine and file an issue. |
| **Redundant** | Same behavior and failure mode as another test, adds nothing. | Delete, or merge into the other as a parameterized case. |
| **Unclear** | Tests real behavior but is hard to read or diagnose (assertion roulette, eager test, mystery guest, obscure setup). | Refactor (rename, split, assertion messages) without changing what it verifies. |
| **Excuse** | Papers over a hack: pins buggy behavior as expected, loosens assertions to get green, or is skipped or `fails`-marked without a live reason. | Remove the workaround and file an issue for the underlying hack. |
| **Stale** | Targets code, behavior or APIs that no longer exist or have changed. | Update to current behavior (so it is Valuable), or delete. |
| **Decision Record** | Pins a non-obvious requirement (a regression for a specific bug, a business rule, a compatibility constraint) whose reason is not visible from the code. | Keep the test; move the rationale into an ADR the test references. |

When two categories fit, take the first in this order: Excuse, Stale, Flaky, Vacuous, Redundant, Brittle, Decision Record, Unclear, Valuable.

## Hard constraints

- **Never modify production code.** Production is everything a user runs or ships: `src/`, `scripts/`, `services/`, `.github/`, root config, and everything in `carbon/` outside `carbon/tests/`. Test code is `tests/` (including `tests/_shared`, `tests/e2e`, fixtures and helpers) and `carbon/tests/`. If the right fix for a test needs a production change (an Excuse whose hack lives in `src/`), file the issue and leave the production code alone.
- **One commit per category**, in this order so each can be reviewed or reverted alone: Vacuous, Redundant, Stale, Brittle, Unclear, Flaky, Excuse, Decision Record. Each commit must leave the suite green. Commit with `git commit -- <files>` after reading the staged diff; work on a branch, never main.
- **Uncertain means keep.** Any test whose category is not clear after reading it and (where useful) mutating it stays untouched and goes on the human-review list with the two categories it sits between.
- **Re-run and compare** after the changes (step 7). A drop in coverage or a newly failing test is a finding to fix or explain, not a footnote.

## Scope and cost: confirm before starting

The root suite alone has about 1,260 unit test files with roughly 20,000 test cases, plus about 100 integration files; `carbon/tests` adds about 160 files (December 2026). Classifying all of it is a large fan-out. Run the baseline, then tell the user the test count for the scope they named (or the whole repo) and a rough agent count (one agent per ~400 test cases), and offer a first pass on one directory (say `tests/unit/deploy`) to calibrate. Start only after they confirm.

**Real-infra e2e is out of the run scope.** `pnpm test:e2e*` deploys real servers and costs money; never run it for this skill. The e2e harness under `tests/e2e/` can still be classified by reading, and its pure helpers that have unit tests (`tests/unit/e2e/`) are in scope like any unit test. The loadtest project is not run either.

## Rules that are specific to this repo

- **Census and structural guards** (files named `*census*`, and tests that read source text) intentionally assert structure. They are not Brittle by default: a guard that pins a documented invariant is a Decision Record. Judge one by mutation (below): break the invariant, the guard must fail; a guard that passes on dead code or a sliced-out region is Vacuous. See `docs/tests.md` (structural guards must be mutation-tested) and the running-tests skill.
- **Mitigations are not test fixes.** `docs/mitigations.yml` registers runtime retries and is enforced by its census; never "fix" a flaky test by adding a retry, a longer timeout, or `retry:` in vitest config. Those are Excuses. A flaky test's root cause is usually shared state (env vars, the global store, `process.env` not restored; see the iac tests' `beforeEach` pattern), real time, or test ordering.
- **Quarantine** has no convention in this repo yet. Quarantine a flaky test as `it.skip` with a comment directly above it: `// quarantined: <issue URL> (<one-line symptom>)`. That is the only form of skip with a live reason; any other skip is an Excuse.
- **Grep safety.** Always `--exclude=.env*` when grepping `tests/`: `tests/.env.e2e` holds real provider tokens.
- **Host load.** Never run more than one heavy suite at a time across agents: wrap every suite run in `flock /tmp/testgate.lock`. This laptop also runs real-time audio.
- **Copy rules** for names, messages and ADRs: no em dashes (the pre-commit hook rejects them on changed lines), plain words.
- **ADRs** live in `docs/adr/` (and `carbon/docs/adr/` for template tests, so the reference resolves in a generated project), numbered after the highest existing one; the clean-comments skill writes there too. When `docs/history.md` already records the decision, the ADR links that entry.

## Process

`$SCRATCH` is a working folder outside the repo (the session scratchpad). `SUM=.claude/skills/clean-tests/scripts/summarize-run.mjs` (run `node $SUM --self-test` once).

### 1. Baseline

Run each suite with JSON results and a coverage summary, then summarize. Root:

```sh
flock /tmp/testgate.lock pnpm vitest run --project unit --project integration \
  --reporter=json --outputFile=$SCRATCH/before-root.json \
  --coverage --coverage.reporter=json-summary --coverage.reportsDirectory=$SCRATCH/cov-before-root
node $SUM --results $SCRATCH/before-root.json --coverage $SCRATCH/cov-before-root/coverage-summary.json \
  --tests $SCRATCH/tests-root.jsonl --label before-root > $SCRATCH/before-root.summary.json
```

Template (its own package; uses npm):

```sh
cd carbon && flock /tmp/testgate.lock npx vitest run --project unit --project component --project integration \
  --reporter=json --outputFile=$SCRATCH/before-carbon.json \
  --coverage --coverage.reporter=json-summary --coverage.reportsDirectory=$SCRATCH/cov-before-carbon
```

and the same `node $SUM` line with `carbon` in the names. Add the `integration-docker` (root, `DOCKER_INTEGRATION=true`) and `db` (carbon) projects only when Docker is running, and say in the report whether they were included. A baseline with failures is recorded as is; do not fix anything before classifying.

**Flake evidence:** run the unit project twice more with shuffled order, `--sequence.shuffle --sequence.seed=<n>` (two different seeds), with JSON output. A test whose status differs between runs is Flaky. Note each seed.

### 2. Mutation evidence

No mutation tool is configured, and adding one for 20,000 tests costs hours; do targeted manual mutation instead, only for tests whose category hinges on "can this fail" (Vacuous against Valuable, guards that might pass on dead code):

1. Copy the repo to `$SCRATCH/mutant` (`git worktree add` a detached copy; never mutate the working tree, since production code is off limits there).
2. Break the behavior the test names, in the copy.
3. Run only that test, bounded: `setsid timeout -k 5 60 pnpm vitest run --project unit <file> -t "<name>"`. A mutation can make vitest spin on microtasks; such workers ignore SIGTERM.
4. Afterwards check no process has its cwd under `$SCRATCH/mutant` (`/proc/<pid>/cwd`) and SIGKILL any that do. Check `ps` yourself rather than trusting a "killed" message.

A test that stays green under a mutation of the exact behavior it names is Vacuous.

### 3. Classify (read only)

Split `tests-*.jsonl` into batches of whole test files, about 400 test cases each, so no two agents touch the same file. Run them as subagents (the user invoking this skill is the opt-in for a Workflow fan-out). Each agent gets its batch, the shuffle results for its files, and this brief:

> For each test case, read the test, its setup and helpers, and the production code it exercises. Return one JSON line: `{"id", "category", "confidence": "high"|"low", "reason"}`, plus by category: Redundant: `"duplicateOf"` (the test id it duplicates) and `"merge": true` if it should become a parameterized case; Brittle, Stale, Unclear: `"plan"` (what the rewrite asserts instead); Flaky: `"cause"` and `"fix"` (or null when unclear); Excuse: `"workaround"` and `"issue": {"title", "body"}`; Decision Record: `"adr": {"title", "context", "decision", "consequences", "history"}`. Low confidence means the test will be kept and listed for review. Follow .claude/skills/clean-tests/SKILL.md. Change no files.

Collect results in `$SCRATCH/decisions.jsonl`. Show the user the counts per category, ten samples per category and the low-confidence list, and get a go-ahead before changing anything.

### 4. Issues and ADRs (central)

- **Issues publish** (the repo is public). Dedupe the Flaky-quarantine and Excuse issues against each other and against open issues (`gh issue list --state open --limit 500 --search "<words>"`), show the user the titles, and file only after approval: `gh issue create --title ... --body ... --label tech-debt` (create the label once, with approval, if missing). Keep each URL for its test.
- **ADRs**: merge records of the same decision, number them, write `docs/adr/NNNN-<slug>.md` (Status, Date from `git log --diff-filter=A` on the test, Source, Context, Decision, Consequences), and index them in `docs/adr/README.md`.

### 5. Apply, one category at a time

For each category in commit order, edit only test files, then run the affected suites (`flock /tmp/testgate.lock pnpm test:unit`, plus integration or carbon when touched) and `pnpm lint`, and commit:

| Category | Edit | Commit message |
|---|---|---|
| Vacuous | delete the test (and helpers or fixtures only it used) | `test: remove vacuous tests` |
| Redundant | delete it, or fold it into `duplicateOf` as an `it.each` row | `test: remove or merge redundant tests` |
| Stale | update to current behavior, or delete | `test: update or remove stale tests` |
| Brittle | rewrite to observable behavior, or delete | `test: assert behavior, not structure` |
| Unclear | rename, split, add assertion messages; same verification | `test: make unclear tests readable` |
| Flaky | root fix, or quarantine with the issue URL | `test: fix or quarantine flaky tests` |
| Excuse | remove the skip, loosened assertion or pinned bug; reference the issue | `test: remove workarounds that hid hacks` |
| Decision Record | add `// ADR NNNN (<path>): <one-line rule>` above the test | `test: reference the ADRs behind regression tests` |

An Excuse whose real fix is in production code: if removing the workaround turns the test red, mark it failing on purpose with `it.fails` and the issue URL above it (a live reason), so the suite stays green and the bug stays visible.

Keep the commit body's list of every test touched, with its one-line reason.

### 6. Verify nothing broke beyond the plan

Run `pnpm lint`, `pnpm unused`, and the integration tier once at the end (`flock /tmp/testgate.lock pnpm test:integration`).

### 7. Re-run and compare

Repeat step 1 with `after` in the file names, then:

```sh
node $SUM --compare $SCRATCH/before-root.summary.json $SCRATCH/after-root.summary.json
```

(and the same for carbon). Expected: fewer tests, zero new failures, runtime down or flat, coverage within noise. Explain any coverage drop: a deleted test that was the only cover for a line means it was not Vacuous; restore it.

### 8. Report

| Category | Tests | Action taken |
|---|---|---|
| Valuable | | kept |
| Vacuous | | deleted |
| Brittle | | R rewritten, D deleted |
| Flaky | | F fixed, Q quarantined, N issues |
| Redundant | | D deleted, M merged |
| Unclear | | refactored |
| Excuse | | workaround removed, N issues |
| Stale | | U updated, D deleted |
| Decision Record | | kept, N ADRs |
| Uncertain (kept for review) | | none |
| **Total** | | |

Then the before/after table from `--compare` for each suite (tests, passed, failed, skipped, runtime, coverage lines, branches, functions, statements), the commits (one per category), the issues and ADRs created, the human-review list, and **every deleted test by its full name with a one-line reason**. Say which projects were in the baseline (Docker ones included or not) and that real-infra e2e was not run.
