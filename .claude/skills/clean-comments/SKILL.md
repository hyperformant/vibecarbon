---
name: clean-comments
description: Use when auditing, cleaning up or classifying the code comments in this repo, or when asked to remove tautological comments, find stale comments, turn decision comments into ADRs, or file issues for hacks that comments excuse. Classifies every comment as Tautology, Clean, Excuse, Stale or Decision Record, acts on each (delete, keep, revise, file an issue, move to an ADR) and reports the line counts per category. Triggers on "clean comments", "comment audit", "audit the comments", "clean up comments", "stale comments", "comments into ADRs", /clean-comments.
---

# Clean comments

Every comment in the repo gets one category and one action:

| Category | What it is | Action |
|---|---|---|
| **Tautology** | Repeats what the code already shows, AND is not materially more concise than the code it describes. | Delete. |
| **Clean** | Materially improves understanding of long or complex code: the shape of an algorithm, a non-obvious invariant, what a block is for. | Keep as is. |
| **Excuse** | Lets a hacky implementation stand ("temporary", "workaround", "hack", "for now", `shortcut:`, `ponytail:`, "TODO" next to a known-wrong behavior), so the hack spreads. | Delete, and file an issue to fix the hack. |
| **Stale** | Names code, behavior, files, flags, services or numbers that no longer exist or are no longer true. | Revise it until it is Clean, or delete it. |
| **Decision Record** | Records an important, non-obvious decision: why this approach, what was rejected, the incident or RCA behind it, "do not undo". | Move it into an ADR; leave a one-line pointer. |

Comments that are not prose are **protected** and never touched: lint and type directives (`biome-ignore`, `@ts-expect-error`, `eslint-disable`, `/// <reference`), shell and Dockerfile directives, license headers. The extractor marks them.

## Scale and cost: confirm before starting

The whole repo holds about 28,000 comment blocks and 128,000 comment lines in 2,450 files (measured 2 December 2026; `tests/unit` 34k lines, `src/lib` 23k, `tests/e2e` 10k, `src/autoscaler` 7k, `carbon/src` 5k). Classifying all of it means reading all of it, with code context, across dozens of subagents.

1. Run the extractor with `--summary` (below) for the scope the user named, or the whole repo if they named none.
2. Tell the user the block and line counts for that scope and a rough agent count (one agent per ~2,500 comment lines), and offer a smaller first pass (one directory, say `src/lib/deploy`) to calibrate the categories.
3. Start only after they confirm the scope.

## Rules that are specific to this repo

- **JSDoc type tags are code.** tsc checks the JS through JSDoc (`@param {T}`, `@returns {T}`, `@type`, `@typedef`, `@template`, `@import`, `@property {T}`). The extractor sets `typeTags: true` on those blocks. Judge and edit their prose, but never remove a tag line or its type. A tautological description next to a type tag goes; the tag stays.
- **Census and guard tests read source text.** Before deleting or rewording a comment, search the tests for a distinctive phrase from it: `grep -rn --exclude=.env* "<phrase>" tests carbon/tests`. Always pass `--exclude=.env*` when grepping `tests/`: `tests/.env.e2e` holds real tokens. If a test asserts the comment, keep the comment or update the test, and say which.
- **Decision signals.** Dates, PR or issue numbers (`#123`), "RCA", "incident", "Do not undo", "Why:", "we tried", "rejected", provider quirks with evidence: usually a Decision Record. `docs/history.md` already records many decisions as dated "Do not undo" entries; when a comment's decision has one, the ADR links it instead of repeating it.
- **Excuse signals.** `shortcut:` and `ponytail:` markers are known debt by definition: Excuse. So is a comment that explains why a test is skipped, a retry or sleep added "to be safe", or a mitigation listed in `docs/mitigations.yml` ("quarantine", not a fix). An honest workaround for a third-party bug, with an upstream link, is a Decision Record, not an Excuse.
- **Staleness is checked, never guessed.** Grep for every identifier, file, flag, env var or command a comment names. Known removals: Supabase (dropped October 2026, #194), Cloudflare Load Balancers (removed 26 March 2026; failover is DNS-only), the license-key system (MIT since #382). A comment that names one of those as current is Stale.
- **Copy rules for any comment written or rewritten:** no em dashes (the pre-commit hook rejects them on changed lines), plain words, the "why" in one line where possible. Do not sweep em dashes out of comments you are not otherwise changing.
- **`carbon/` ships to users.** Its comments end up in every generated project. ADRs for `carbon/` code go in `carbon/docs/adr/`, so the pointer still resolves in a generated project; check that `vibecarbon create` copies that folder (`pnpm test:template`).
- **Shared checkout.** Work on a branch, never on main. Commit with `git commit -- <files>` after reading the staged diff. When several agents run test suites, serialize them: `flock /tmp/testgate.lock pnpm test:unit`.

## Process

### 1. Extract

`$SCRATCH` is any working folder outside the repo (the session scratchpad).

```sh
node .claude/skills/clean-comments/scripts/extract-comments.mjs --summary --out "$SCRATCH/comments.jsonl" [paths...]
```

One JSON object per comment block: `id` (`file:line`), `file`, `start`, `end`, `lines`, `trailing` (code before it on the line), `protected` (null or the reason), `typeTags`, `text`. JS and TS come from the oxc parser, so `//` inside strings, regexes, templates and JSX text is never a comment; shell, YAML, Dockerfile, TOML and proto use full-line `#` or `//`, SQL uses `--`. Paths default to every tracked file. `--self-test` checks the extractor.

### 2. Classify (read only)

Split the unprotected blocks into batches of whole files, about 2,500 comment lines each, so no two agents ever touch the same file. Run the batches as subagents (the user invoking this skill is the opt-in for a Workflow fan-out; keep at most 3 agents running tests at a time). Each agent gets its batch's JSONL and this brief:

> For each comment block, read the code around it (the whole function or block it describes), then return one JSON line: `{"id", "category", "lines", "reason"}` plus, by category: Stale: `"revised"` (the new comment text, or null to delete); Excuse: `"issue": {"title", "body"}` naming the file, the hack, why it is wrong, and what a fix looks like; Decision Record: `"adr": {"title", "context", "decision", "consequences", "history"}` (history: the docs/history.md heading if one covers it) and `"pointer"` (a one-line comment, `ADR-PENDING:<kebab-slug> <the rule in a few words>`). Follow the rules in .claude/skills/clean-comments/SKILL.md. When two categories fit, take the first in this order: Excuse, Stale, Decision Record, Clean, Tautology. When unsure between Clean and Tautology, keep it (Clean). Change no files.

Collect every result into `$SCRATCH/decisions.jsonl`. Then show the user the counts per category and ten sample decisions per category, and get a go-ahead before changing anything. Classification is the expensive part; a wrong rule is cheaper to fix here than after the edits.

### 3. Prepare ADRs and issues centrally

- **ADRs.** Merge Decision Records that describe the same decision into one ADR. Number them in order after the highest existing one in `docs/adr/` (or `carbon/docs/adr/`), starting at `0001`. Write `docs/adr/NNNN-<slug>.md`:

  ```markdown
  # NNNN. <Title>

  - Status: Accepted
  - Date: <date the comment was written: git blame -L <start>,<end> <file>>
  - Source: <file>:<line> at <short sha>; history: <docs/history.md heading, if any>

  ## Context
  ## Decision
  ## Consequences
  ```

  Add each to `docs/adr/README.md` (create it on first use: one line per ADR, number, title, status). Replace `ADR-PENDING:<slug>` in each pointer with `ADR NNNN:` and the path, e.g. `// ADR 0007 (docs/adr/0007-recorded-types-win.md): a redeploy never resizes.`
- **Issues.** Filing issues publishes them (the repo is public). Dedupe the Excuse issues against each other and against open issues (`gh issue list --state open --limit 500 --search "<key words>"`), then show the user the list of titles and get approval before filing. File each with `gh issue create --title ... --body ... --label tech-debt` (create the label once, with approval, if it is missing). Record each issue URL against its comment ids.

### 4. Apply

Edit file by file, bottom to top so earlier line numbers stay valid; the batch split keeps every file in one agent's hands. For each block: Tautology and Excuse, delete the comment lines (and a blank line the deletion leaves doubled); Stale, replace with `revised` or delete; Decision Record, replace with its pointer; Clean, leave it. For `typeTags` blocks, keep every tag line and the `/** */` frame.

### 5. Verify

Run, in order, and fix anything the edits broke before moving on:

1. `pnpm lint` (biome, tsc over the JSDoc types, shell safety, stale-deploy references)
2. `flock /tmp/testgate.lock pnpm test:unit`
3. `pnpm unused`
4. `pnpm test:template` when `carbon/` changed
5. `node .claude/skills/clean-comments/scripts/extract-comments.mjs --summary` again: the after-count for the report

Commit per top-level area (`src/lib`, `tests/unit`, `carbon`, ...) so each PR stays reviewable. The pre-commit hook runs the em-dash check on changed lines.

### 6. Report

Give the user this table, counting each block's lines as extracted before any edit:

| Category | Blocks | Lines | Action taken |
|---|---|---|---|
| Tautology | | | deleted |
| Clean | | | kept |
| Excuse | | | deleted; N issues filed |
| Stale | | | R revised, D deleted |
| Decision Record | | | moved into N ADRs |
| Protected (directives, licenses) | | | not judged |
| **Total** | | | |

Below it: comment lines before and after, the ADRs created (number and title), the issues filed (number and title), the PRs or commits, verification results, and any comment kept because a test asserts its text.
