---
name: clean-tests
description: Use when auditing, pruning or classifying the tests in a repository, or when asked to find vacuous, brittle, flaky, redundant, stale or unclear tests, tests that excuse a hack, or tests that pin a requirement whose reason is written nowhere. Records a baseline (pass/fail, runtime, coverage), classifies every test into one of eight categories, acts on each with one commit per category, re-runs and compares, and reports counts and every deleted test. Never modifies production code. Works with any language and test runner. Triggers on "clean tests", "test audit", "audit the tests", "prune tests", "flaky tests", "vacuous tests", /clean-tests.
---

# Clean tests

Every test case gets one category and one action:

| Category | What it is | Action |
|---|---|---|
| **Valuable** | Fails if the behavior it names breaks, and stays green through behavior-preserving refactors. | Keep. |
| **Vacuous** | Cannot fail for a meaningful reason: no assertions, asserts only what a mock was set to return, or repeats the implementation's own logic. | Delete. |
| **Brittle** | Asserts structure (call order, private state, exact mock interactions) instead of observable behavior, so a harmless refactor breaks it. | Rewrite to assert observable behavior; delete if none is possible. |
| **Flaky** | Non-deterministic: time, ordering, shared state, network, randomness, concurrency. | Fix the root cause when it is clear; otherwise quarantine and file an issue. |
| **Redundant** | Same behavior and failure mode as another test, adds nothing. | Delete, or merge into the other as a parameterized case. |
| **Unclear** | Tests real behavior but is hard to read or diagnose (assertion roulette, eager test, mystery guest, obscure setup). | Refactor (rename, split, assertion messages) without changing what it verifies. |
| **Excuse** | Papers over a hack: pins buggy behavior as expected, loosens assertions to get green, or is skipped or expected-to-fail without a live reason. | Remove the workaround and file an issue for the underlying hack. |
| **Stale** | Targets code, behavior or APIs that no longer exist or have changed. | Update to current behavior (so it is Valuable), or delete. |

When two categories fit, take the first in this order: Excuse, Stale, Flaky, Vacuous, Redundant, Brittle, Unclear, Valuable.

**Missing reason** is a check, not a category. A test that pins a non-obvious requirement (a regression for a specific bug, a business rule, a compatibility constraint) is Valuable, or whatever else it is. It needs work only when its reason is written nowhere a reader would look: not in the test's name, not in a comment, not in a linked issue, not in the repository's decisions doc. Then add the reason as one line in the test itself. Never add a pointer to a reason the reader can already find, and never create a decisions doc or ADR folder for this.

Tests that deliberately assert source structure (architecture or "census" tests that read source files, import-boundary rules) are not Brittle by default: one that pins a documented invariant is Valuable. Judge one by mutation: break the invariant, it must fail; if it passes, it is Vacuous. A retry, a longer timeout or a sleep added to get a test green is an Excuse, never a fix.

## Hard constraints

- **Never modify production code.** Production is everything the project ships or runs outside its tests. Test code is the test files and the helpers, fixtures and harness only tests use. Decide the boundary from the repository layout and docs before starting, and state it to the user. When the right fix needs production code (an Excuse whose hack lives in the product), file the issue and leave the product alone.
- **One commit per category**, in this order so each can be reviewed or reverted alone: Vacuous, Redundant, Stale, Brittle, Unclear, Flaky, Excuse, then the missing reasons. Each commit leaves the suite green. Work on a branch, never the default branch, and read the staged diff before each commit.
- **Uncertain means keep.** A test whose category is still unclear after reading it (and mutating it, where that would settle it) stays untouched and goes on the human-review list, with the two categories it sits between.
- **Re-run and compare** after the changes. A coverage drop or a new failure is a finding to fix or explain.

## First: learn the repository

Read `CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`, the README, CI workflows and the test runner config. Note:

- **The test runner(s) and tiers**, the exact commands CI uses, and how to get machine-readable results: JUnit XML works almost everywhere (pytest `--junitxml`, vitest and jest `junit` reporters, `go test` via `gotestsum --junitfile`, cargo-nextest, Maven Surefire, Gradle), or the runner's own JSON reporter.
- **The coverage tool** and how to get a summary (lines, branches, functions): coverage.py `coverage json`, istanbul or v8 `json-summary`, `go test -coverprofile` with `go tool cover -func`, JaCoCo, cargo-llvm-cov.
- **Tiers that must not run** without the user's say-so: anything that provisions real infrastructure, calls paid or production services, or sends real messages. Classify those by reading only.
- **How the repo quarantines tests**, if it does (a marker, a tag, a skip list). With no convention, quarantine as the runner's skip with a comment directly above it: `quarantined: <issue link> (<one-line symptom>)`. That is the only skip with a live reason; any other skip without one is an Excuse.
- **Mutation tooling** already configured (Stryker, mutmut, cosmic-ray, PIT, cargo-mutants, go-mutesting).
- **Where decisions live**, if anywhere: an ADR folder, a decisions or history doc, a changelog. A test whose reason is recorded there has no missing reason.
- **Style rules** for test names, messages and docs, and any hook that enforces them.
- **Files that hold secrets** (`.env*` and similar): never print them, and exclude them from every search.

## Scale and cost: confirm before starting

After the baseline, tell the user the number of test cases in the scope they named (or the whole repository), a rough agent count (one agent per ~400 test cases, whole files per agent), and offer a first pass on one directory to calibrate. Start only after they confirm.

## Process

Keep every artifact (results, summaries, decisions) in a scratch folder outside the repository.

### 1. Baseline

Run every suite in scope the way CI runs it, with machine-readable results and a coverage summary. From those, record per suite: test count, passed, failed, skipped, wall-clock runtime (time the command), and coverage (lines, branches, functions). Keep the per-test list (file, full name, status, duration); it is what the classification works from. A baseline with failures is recorded as it is; fix nothing before classifying. Say which suites or tiers were left out and why.

**Flake evidence:** re-run the fast tier twice more in a different order if the runner supports it (vitest `--sequence.shuffle --sequence.seed=<n>`, jest `--randomize --seed=<n>`, pytest-randomly or `-p random_order`, `go test -shuffle=on`, `cargo test` with `--test-threads` changes). A test whose result changes between runs is Flaky. Record the seeds. Two shuffles miss most order dependence: in any file where a shuffled run failed or the classifier suspects shared state, run the file with several more seeds and run each of its tests alone. A test that fails alone is Flaky even if every shuffled run passed.

### 2. Mutation evidence

If a mutation tool is configured, run it scoped to the code under the tests in question and use surviving mutants as evidence. If none is configured, adding one is cheap only when a scoped run (a few files) finishes in minutes; ask the user before adding a dependency. Otherwise mutate by hand, only for tests whose category hinges on "can this fail":

1. Make a scratch copy of the repository (`git worktree add --detach <scratch>/mutant`). Never mutate the working tree: production code is off limits there.
2. Break the behavior the test names, in the copy.
3. Run only that test, with a hard time limit that kills the process group (`setsid timeout -k 5 60 <test command>`): a mutation can make a runner spin, and some workers ignore SIGTERM.
4. Afterwards make sure no process is still running from the copy, kill any that are, then remove the copy.

A test that stays green under a mutation of exactly the behavior it names is Vacuous.

### 3. Classify (read only)

Split the per-test list into batches of whole test files, about 400 test cases each, so no two agents touch the same file. Run them as subagents. Each gets its batch, the shuffle results for its files, the production boundary, the repository notes from above, and this brief:

> For each test case, read the test, its setup and helpers, and the production code it exercises. Return one JSON line: `{"id", "category", "confidence": "high"|"low", "reason"}`, plus by category: Redundant: `"duplicateOf"` and `"merge": true` if it should become a parameterized case; Brittle, Stale, Unclear: `"plan"` (what the rewrite asserts); Flaky: `"cause"` and `"fix"` (null when unclear); Excuse: `"workaround"` and `"issue": {"title", "body"}`. Any category, when the test pins a non-obvious requirement whose reason is in no name, comment, linked issue or decisions doc: `"missingReason"` (the one line to add). Omit it when the reason is already written down anywhere. Judge each test case on its own, and give a reason specific to it: one reason may cover several tests only when they are rows of one parameterized case. Low confidence means the test is kept and listed for review. Change no files.

Collect the results in one decisions file. Show the user the counts per category, ten samples per category and the low-confidence list, and get a go-ahead before changing anything.

### 4. Issues (central)

- **Issues can publish.** Dedupe the Flaky-quarantine and Excuse issues against each other and against open issues (`gh issue list --state open --search "<words>"` on GitHub, or the repo's tracker), show the user the titles, and file only after approval, with an existing label that fits (create one only with approval). Without a reachable tracker, write them to a Markdown file for the user.

### 5. Apply, one category at a time

For each category in commit order, edit only test code, run the affected suites and the linters, and commit:

| Category | Edit | Commit message |
|---|---|---|
| Vacuous | delete the test (and helpers or fixtures only it used) | `test: remove vacuous tests` |
| Redundant | delete it, or fold it into `duplicateOf` as a parameterized case | `test: remove or merge redundant tests` |
| Stale | update to current behavior, or delete | `test: update or remove stale tests` |
| Brittle | rewrite to observable behavior, or delete | `test: assert behavior, not structure` |
| Unclear | rename, split, add assertion messages; same verification | `test: make unclear tests readable` |
| Flaky | root fix, or quarantine with the issue link | `test: fix or quarantine flaky tests` |
| Excuse | remove the skip, loosened assertion or pinned bug; reference the issue | `test: remove workarounds that hid hacks` |
| Missing reason | add the `missingReason` line as a comment above the test, for tests the earlier commits kept | `test: say why non-obvious tests exist` |

Follow the repository's commit message convention if it has one. When removing an Excuse's workaround turns the test red because the real fix is in production code, mark it as an expected failure with the issue link (`it.fails`, `pytest.mark.xfail(strict=True, reason=...)`, `@Disabled` with the link, or the runner's equivalent), so the suite stays green and the bug stays visible.

List every test touched, with its one-line reason, in each commit body.

### 6. Re-run and compare

Repeat the baseline exactly, then compare per suite: tests, passed, failed, skipped, runtime, and each coverage figure, with the change. Expected: fewer tests, no new failures, runtime down or flat, coverage within noise. A coverage drop means a deleted test was the only cover for that code, so it was not Vacuous or Redundant: restore it.

### 7. Report

| Category | Tests | Action taken |
|---|---|---|
| Valuable | | kept, R reasons added |
| Vacuous | | deleted |
| Brittle | | R rewritten, D deleted |
| Flaky | | F fixed, Q quarantined, N issues |
| Redundant | | D deleted, M merged |
| Unclear | | refactored |
| Excuse | | workaround removed, N issues |
| Stale | | U updated, D deleted |
| Uncertain (kept for review) | | kept |
| **Total** | | |

Then the before/after table per suite (tests, passed, failed, skipped, runtime, coverage lines, branches, functions), the commits (one per category), the issues created, the reasons added, the human-review list, and **every deleted test by its full name with a one-line reason**. Say which suites and tiers were in the baseline and which were left out.
