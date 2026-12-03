---
name: clean-comments
description: Use when auditing, cleaning up or classifying the code comments in a repository, or when asked to remove tautological comments, find stale comments, turn decision comments into ADRs, or file issues for hacks that comments excuse. Classifies every comment as Tautology, Clean, Excuse, Stale or Decision Record, acts on each (delete, keep, revise, file an issue, move to an ADR) and reports the line counts per category. Works in any language and repository. Triggers on "clean comments", "comment audit", "audit the comments", "clean up comments", "stale comments", "comments into ADRs", /clean-comments.
---

# Clean comments

Every comment in the repository gets one category and one action:

| Category | What it is | Action |
|---|---|---|
| **Tautology** | Repeats what the code already shows, AND is not materially more concise than the code it describes. | Delete. |
| **Clean** | Materially improves understanding of long or complex code: the shape of an algorithm, a non-obvious invariant, what a block is for. | Keep as is. |
| **Excuse** | Lets a hacky implementation stand ("temporary", "workaround", "hack", "for now", "TODO" next to known-wrong behavior), so the hack spreads. | Delete, and file an issue to fix the hack. |
| **Stale** | Names code, behavior, files, flags, services or numbers that no longer exist or are no longer true. | Revise it until it is Clean, or delete it. |
| **Decision Record** | Records an important, non-obvious decision: why this approach, what was rejected, the incident behind it, "do not change this because". | Move it into an ADR; leave a one-line pointer. |

When two categories fit, take the first in this order: Excuse, Stale, Decision Record, Clean, Tautology. When unsure between Clean and Tautology, keep it (Clean). When unsure at all, keep it and list it for human review.

An honest workaround for a third-party bug, with an upstream link, is a Decision Record, not an Excuse.

## What is not a comment to judge

Never edit these; count them as **protected**:

- Tool directives: lint and type suppressions (`eslint-disable`, `biome-ignore`, `@ts-expect-error`, `# noqa`, `# type: ignore`, `//nolint`, `#[allow(...)]` is an attribute, not a comment, but its explaining comment is judged), coverage and formatter pragmas, build tags (`//go:build`), `// <reference>` lines, encoding lines, shebangs, Dockerfile `# syntax=`.
- License and copyright headers.
- Comments a tool reads as data: type annotations in comments (JSDoc `@param {T}` / `@type` / `@typedef` in type-checked JS, Python `# type:` comments), doc comments a linter requires on public APIs, and doc comments that generate published API docs. Judge their prose; never remove a type tag or a comment a linter requires. If a required doc comment is a tautology, shorten it instead of deleting it.
- Docstrings and string literals are not comments.

## First: learn the repository's rules

Before classifying anything, read the files that state this repository's conventions: `CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`, the README's contributing section, lint configs, and any architecture or decision docs. Note:

- **Style rules for comments** (wording, punctuation, banned characters, required doc comments) and any hook or linter that enforces them on changed lines. Every comment you write or rewrite follows them.
- **Where decisions already live:** an existing ADR folder (`docs/adr/`, `doc/adr/`, `adr/`, `docs/decisions/`, `architecture/decisions/`) and its format and numbering; or a changelog, history or decisions doc. Reuse what exists. Create `docs/adr/` only when nothing exists.
- **Known removals and renames** the docs mention (dropped dependencies, retired services, renamed modules): a comment naming one as current is a Stale candidate.
- **Tests that read source text** (structural or "census" tests, snapshot tests of source files). Before deleting or rewording a comment, search the tests for a distinctive phrase from it; if a test asserts the text, keep it or update the test, and say which.
- **Debt markers** the repo uses (`TODO(name)`, `FIXME`, `HACK`, `XXX`, `shortcut:`): a marker excusing known-wrong behavior is an Excuse.
- **Generated, vendored and third-party code** (`vendor/`, `third_party/`, generated clients, lockfiles, minified files, anything a header marks as generated): out of scope.
- **Files that hold secrets** (`.env*` and similar): never print them; exclude them from every search (`--exclude` / `--glob '!.env*'`).

## Scale and cost: confirm before starting

1. List the tracked source files in scope (`git ls-files`, minus generated and vendored paths) and estimate the comment volume per directory with ripgrep, one pattern per comment syntax the repo uses, for example `rg -c '^\s*(//|#|--|/\*|\*)' -g '!.env*' <dirs>`. This over-counts a little (strings, Markdown); it is for sizing, not the report.
2. Tell the user the files and approximate comment lines for the scope they named (or the whole repository), a rough agent count (one agent per ~2,500 comment lines, whole files per agent), and offer a first pass on one directory to calibrate the categories.
3. Start only after they confirm the scope.

## Process

### 1. Classify (read only)

Split the scope into batches of whole files, about 2,500 comment lines each, so no two agents ever touch the same file. Run the batches as subagents. Each agent gets its file list, the repository rules you collected, and this brief:

> Read each file whole. Find every comment using the language's real comment syntax (a `//` or `#` inside a string, regex, template or heredoc is not a comment). Group consecutive single-line comments into one block. For each block return one JSON line: `{"file", "start", "end", "lines", "category", "confidence": "high"|"low", "reason"}`, plus by category: Stale: `"revised"` (the new comment, or null to delete); Excuse: `"issue": {"title", "body"}` naming the file, the hack, why it is wrong, and what a fix looks like; Decision Record: `"adr": {"title", "context", "decision", "consequences"}` and `"pointer"` (a one-line comment, `ADR-PENDING:<kebab-slug> <the rule in a few words>`); protected blocks: `"category": "Protected"` and the reason. Verify staleness by searching for every identifier, file, flag or command a comment names; never guess. Change no files.

Collect every result into one decisions file in a scratch folder outside the repository. Show the user the counts per category (blocks and lines), ten sample decisions per category and the low-confidence list, and get a go-ahead before changing anything.

### 2. Prepare ADRs and issues centrally

- **ADRs.** Merge Decision Records that describe the same decision into one ADR. Follow the repository's existing ADR format and numbering; with none, write `docs/adr/NNNN-<slug>.md` starting at `0001`:

  ```markdown
  # NNNN. <Title>

  - Status: Accepted
  - Date: <when the comment was written: git blame -L <start>,<end> <file>>
  - Source: <file>:<line> at <short sha>

  ## Context
  ## Decision
  ## Consequences
  ```

  Index them in the folder's README (create it if missing). Replace each `ADR-PENDING:<slug>` pointer with the ADR number and path, e.g. `// ADR 0007 (docs/adr/0007-retry-budget.md): never retry a 4xx.` If the code ships to places where the ADR path will not exist (a template copied into other projects, a published package), put the ADR inside the shipped folder instead.
- **Issues.** Filing issues can publish them. Dedupe the Excuse issues against each other and against open issues (`gh issue list --state open --search "<words>"` on GitHub, or the repo's tracker), show the user the titles, and file only after approval, with an existing label that fits (create one only with approval). Without a tracker the agent can reach, write the issues to a Markdown file for the user. Record each issue reference against its comments.

### 3. Apply

Edit file by file, bottom to top so earlier line numbers stay valid; the batch split keeps every file with one agent. For each block: Tautology and Excuse, delete it (and a blank line the deletion leaves doubled); Stale, replace with `revised` or delete; Decision Record, replace with its pointer; Clean, Protected and low-confidence, leave it. Keep every type tag and every linter-required doc comment.

### 4. Verify

Run the repository's own checks, as its docs or CI define them: formatter, linter, type checker, and the test suite (at least the fast tier). Fix anything the edits broke. If several agents run suites, run one heavy suite at a time. Commit per top-level area so each change stays reviewable, on a branch, never the default branch.

### 5. Report

Count each block's lines as they were before any edit:

| Category | Blocks | Lines | Action taken |
|---|---|---|---|
| Tautology | | | deleted |
| Clean | | | kept |
| Excuse | | | deleted; N issues filed |
| Stale | | | R revised, D deleted |
| Decision Record | | | moved into N ADRs |
| Protected (directives, licenses, tool-read) | | | not judged |
| Uncertain (kept for review) | | | kept |
| **Total** | | | |

Below it: comment lines before and after, the ADRs created (number and title), the issues filed, the commits or PRs, the verification results, the human-review list, and any comment kept because a test asserts its text.
