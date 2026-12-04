# AGENTS.md

Guidance for AI coding agents working on this repository.

> **Security rules are not optional.** Read [`docs/security.md`](./docs/security.md) before writing or modifying any code that runs a subprocess, touches a credential, renders a template placeholder, or gates a destructive operation. `pnpm lint` enforces the mechanical subset via `scripts/check-shell-safety.js`.

## Project Overview

Vibecarbon is a CLI tool, MIT licensed, that generates production-ready software applications with Hono + Vite + React 19 on its own Postgres 17 (Better Auth for sign-in, Drizzle for data, Traefik at the edge; extras such as observability and Redis arrive through `vibecarbon add`). The repository contains:

1. **CLI tools** (`src/`): `cli.js` (entry point) + command modules (`next.js`, `create.js`, `up.js`, `down.js`, `status.js`, `reset.js`, `add.js`, `remove.js`, `configure.js`, `upgrade.js`, `telemetry.js`, `deploy.js`, `destroy.js`, `backup.js`, `restore.js`, `failover.js`, `scale.js`, `update.js`, `shell.js`, `diagnose.js`, `console.js`, `access.js`)
2. **Template directory** (`carbon/`): The complete template that gets copied and configured when users run `vibecarbon create`
3. **Test suite** (`tests/`): Comprehensive Vitest test suite

### CLI Commands

The block below is generated from each command's `SPEC` by `pnpm docs:cli`. Don't edit inside the markers.

<!-- BEGIN GENERATED: commands -->
```bash
vibecarbon ?  /  vibecarbon next  # Tell me what to do next, and offer to run it
vibecarbon create <project-name>  # Create a new Vibecarbon project
vibecarbon up                     # Start the local development environment
vibecarbon down                   # Stop the local development environment
vibecarbon down -orphans          # Remove local stacks whose project folder is gone or moved
vibecarbon status [env]           # Show project and deployment status
vibecarbon reset                  # Reset the local environment (removes all data)
vibecarbon add [feature]          # Add features (observability, redis)
vibecarbon remove [feature]       # Remove features from a project
vibecarbon configure              # Configure external services and settings: billing, OAuth, SMTP, CI/CD, globalization, and more
vibecarbon upgrade                # Upgrade infrastructure files to the latest template
vibecarbon telemetry [on|off]     # Control anonymous usage analytics (status by default)
vibecarbon deploy [env]           # Deploy an environment (interactive picker for mode and region)
vibecarbon destroy [env]          # Tear down a cloud environment
vibecarbon backup [env]           # Create or list database backups
vibecarbon restore [env]          # Restore the database from a backup
vibecarbon failover [env]         # Initiate failover to the standby region
vibecarbon scale [env]            # Scale worker nodes and instance sizes
vibecarbon update [env]           # Install system updates and restart servers when needed
vibecarbon shell [env]            # Open an interactive bash with KUBECONFIG and cloud credentials exported
vibecarbon diagnose [env]         # Dump cluster state (nodes, pods, Flux, network) to ~/.vibecarbon/diag-*
vibecarbon console <node>         # Open Hetzner's web VNC console for a node
vibecarbon access [subcommand]    # Manage the SSH and k8s-API operator-CIDR allowlist
```
<!-- END GENERATED: commands -->

### `destroy` exit codes

`0` is clean, `1` means the destroy could not run and nothing was torn down, `2` means it ran and leaked or could not verify a class. The exit code is the verdict, not the absence of red text. The state, app and backups buckets are kept on a plain destroy and deleted by `-purge`.

Before changing what destroy keeps, reports or prints, read [docs/internals.md](./docs/internals.md#destroy-exit-codes): the leak ledger, the kept-bucket rules and the retry wording are all specified there.

## Project History

[`docs/history.md`](./docs/history.md) and [`docs/decisions/`](./docs/decisions/) are the record of why the project is shaped the way it is: design and architecture decisions, features added and removed, and the incidents behind them. `history.md` holds the standing principles and summaries; each decision is its own file in `docs/decisions/`. This file holds the rules; that one holds the reasons.

- **Before reversing or "simplifying" something that looks odd**, search `docs/decisions/` and `docs/history.md` for it (`grep -ril <word> docs/decisions docs/history.md`). Many entries end with a **Do not undo** line.
- **When a change makes a design decision, adds or removes a feature, or fixes an incident someone could reintroduce**, add a new file `docs/decisions/YYYY-MM-DD-<slug>.md` in the same pull request, in the format `docs/history.md` gives. A new file per decision keeps parallel pull requests from conflicting; a code comment that rests on it points at the file instead of retelling it. A routine fix needs none.
- **Implementation plans are working documents.** Keep one only while its feature is in flight; when it ships, its decision goes into `docs/decisions/` and the plan is deleted.

## Testing

4 tiers: `unit`, `integration`, `loadtest`, `e2e`. See `docs/tests.md`, including its **guard decision procedure** (given a change, which guard class must accompany it) and the **parity rule**: a bugfix on one provider/tier/path must prove every sibling surface is fixed or genuinely unaffected.

```bash
pnpm test                    # All non-e2e tiers
pnpm test:unit               # Unit (pure, in-process; ~1min on an idle machine, ~3.5min in CI)
pnpm test:integration        # Integration (spawns CLI, fixtures, cloud stubbed; ~5min)
pnpm test:cli                # Subset: per-command flag matrix in tests/integration/cli/
pnpm test:template           # Subset: generated-project lint/build
pnpm test:docker             # Subset: docker compose smoke (requires DOCKER_INTEGRATION=true)
pnpm test:e2e:batch -- --provider hetzner   # Real-infra matrix (~3hr, REAL_INFRA=true). --provider is REQUIRED: no provider is a default
pnpm test:e2e:expanded # E2E + VPS autoscaling end-to-end (adds ~25min)
pnpm test:coverage           # Run tests with coverage report
```

## Mitigation Policy

**One mitigation per root-cause class, with proof of RCA.** A "mitigation" is any retry
ladder, backoff loop, error-string classifier, watchdog, or tolerance branch. Every
mitigation site is registered in `docs/mitigations.yml` under a root-cause class with an
explicit attribution, enforced by `tests/unit/lib/mitigation-attribution-census.test.ts`:

- Attributing a failure to an external cause requires **hard evidence** (run id, request
  id, upstream issue, URL, or commit). Error text, timing adjacency, and
  "stopped-after-retry" are hypotheses, not proof. An asserted attribution must carry a
  proof-debt spec naming the discriminating experiment
  (`docs/attribution-ledger.md`).
- A **second mitigation for the same class is prohibited until a root-cause change has
  landed** and measurement shows the residual. Classes are frozen at their audited size;
  do not bump `frozenSites` to admit another layer: land the root fix.
- Failures whose trigger is **ours** (our load, concurrency, ordering, or leak residue)
  are never eligible for e2e flake auto-retry.
- **Our own bugs get root fixes, never retries** (2026-08-16, census rule R7): a class
  attributed `ours` may not carry mitigation sites at all. Ladders and retries are not
  solutions. An absorber that fires silently hides the regression it should be
  surfacing. An `ours` entry exists only while its root fix is being built (`rootFix:
  "open: <spec>"`); landing the fix DELETES the sites and then the class. New mitigation
  machinery is only admissible for an externally-caused failure with the evidence rules
  above.

Why this policy exists is in [docs/history.md](./docs/history.md#standing-principles).

## Node Version

`.nvmrc` (repo root) is the single source of truth. It holds a bare major
(`24`), which nvm, fnm, asdf and `actions/setup-node` all resolve to the newest
release on that line, so CI picks up patch releases without a commit.

**To upgrade the Node line:**

```bash
echo 26 > .nvmrc      # 1. edit the ONE file
pnpm node:sync        # 2. propagate to everything that can't read it
pnpm install          # 3. refresh lockfiles (engines changed)
pnpm test:unit        # 4. the guard proves nothing was missed
```

`pnpm node:sync` writes every site that cannot read `.nvmrc` itself, and computes `engines.node` from the lockfile. `pnpm lint` runs `pnpm node:check`, and `tests/unit/lib/node-version-pins.test.ts` fails on drift or on a new workflow or Dockerfile that is not in its inventory.

- Never re-pin a literal `node-version:` in a workflow. The one sanctioned literal is the `engines-min` job in `test.yml`, which `node:sync` writes.
- The alpine suffix on `carbon/Dockerfile`'s base image is hand-managed and must match the `FROM alpine:X` runner stage in the same file.

The reasons and the full list of sites: [docs/internals.md](./docs/internals.md#node-version).

## CLI Architecture

`src/create.js` uses `@clack/prompts` for interactive CLI. It:
1. Parses CLI arguments via the shared spec-driven parser (`-y`, `-pm <npm|pnpm|bun>`, `-admin-email <email>`, `-admin-password <pw>`, `-install`, `-skip-lockfile`)
2. Prompts for admin email and password (required for dashboard access)
3. Generates secure secrets (BETTER_AUTH_SECRET for the app's sessions, the database and replication passwords)
4. Copies template files from `carbon/` directory
5. Replaces placeholders (e.g., `{{PROJECT_NAME}}`, `{{ADMIN_EMAIL}}`)
6. Writes ADMIN_EMAIL/ADMIN_PASSWORD to `.env`/`.env.local`; the app creates the super admin from them at startup, and every deploy waits for `/api/health` to report `adminReady` (`src/lib/deploy/admin-ready.js`)
7. Installs dependencies and initializes git

### CLI conventions

- **Flags are single-dash only** (`-mode k8s`, `-y`); `--long` forms are rejected by the parser. The one exception is a top-level `vibecarbon --version`, which `src/cli.js` answers before any parsing. Only `-h`/`-v`/`-y`/`-l` are single-letter; everything else is spelled out. Every command declares a `SPEC` consumed by `parseFlagsOrExit` (`src/lib/cli/parse-flags.js`), which also renders help and handles `-h`/`-v` uniformly.
- **Interactive-by-default**: a bare command opens prompts; positionals/flags are optional prompt seeds. Off-TTY invocations must pass the flags named by `requireTTYOrFlags`.
- **Exit codes**: `0` success, `1` any failure (usage errors included: there is no exit-2 convention), `130`/`143` on SIGINT/SIGTERM. Fatal errors either `process.exit(1)` after printing context or throw to cli.js's central handler (which prints `Error: <msg>` and exits 1).
- **Error output idioms** (pick by layer): argument/usage errors print `✗ <msg>` to stderr via `parseFlagsOrExit`; mid-flow interactive failures use `p.log.error(...)` (clack gutter); user-initiated cancels use `p.cancel(...)` + exit 0; only cli.js's top-level catch prints the bare `Error:` prefix. Don't hand-roll new variants.
- **Command openers**: `introCommand('<name>')` (`src/lib/cli/intro.js`) prints the banner + `vibecarbon <name> v<VERSION>` intro; env-scoped deploy-side commands resolve their environment through `resolveEnvContext` (`src/lib/cli/env-context.js`).
- **Context-sensitive messages are part of the feature.** When the CLI detects a specific scenario, its message names what happened, why it matters, and the exact command or edit that fixes it. Examples: a missing prerequisite, a conflicting stack, a refused action, or something left behind. Use the existing voice (lowercase hints via `p.log.info`, no em dashes). Unit tests assert the key strings for each scenario. A bare error with no next step is incomplete.
- **Comments state the current rule and why, in at most 12 lines.** The incident, run ids, dates and "before this we did X" go in the PR message, where git keeps them. An explanation that truly needs more room goes in `docs/internals.md` with a one-line pointer. The pre-commit hook refuses an added comment over 12 lines of prose (`scripts/check-comment-length.js`; JSDoc tags and a `Why: docs/decisions/...` pointer do not count); long comments already in the tree are left until someone grows them.
- **No em dash in user copy** (`src/`, `carbon/`, `docs/`, `README.md`): use a period, comma, colon or parentheses. Hyphens and en dashes in ranges are fine. The pre-commit hook refuses a commit that adds one (`scripts/check-no-em-dash.js`); lines already in the tree are left until someone edits them. This rule is for this repo only: never copy it into `carbon/` or into what `create` generates.
- **Every wait on a provider is bounded.** Server-class Pulumi resources pass `customTimeouts: SERVER_CUSTOM_TIMEOUTS` (15 minutes, evidence in `src/lib/iac/create-timeout.js`), so a host that never finishes a create fails the deploy instead of holding it forever; `upStack` turns that failure into one line naming the provider, resource, location and next steps. `tests/unit/iac/server-create-timeouts-census.test.ts` runs every program in `src/lib/iac/programs/` and fails on a server without the option or a VM class it does not know.
- **Commands and flags document themselves.** A command's `SPEC` (summary, flag descriptions, `featured` for flags worth a README row) is the only place its interface is written. After changing a `SPEC`, run `pnpm docs:cli`. That regenerates the top-level help list, the `cli.mdx` flag tables, the README Commands tables and this file's command block. `tests/unit/docs/cli-docs-generated.test.ts` fails on drift. New command checklist: a `case` in `src/cli.js`, an entry in `src/lib/cli/command-registry.js`, a `## <name>` section in `carbon/content/docs/cli.mdx` with the `flags <name>` marker pair, then `pnpm docs:cli`. Behavior that flags can't express (scenarios, data safety, migrations) still gets hand-written prose in `cli.mdx` outside the generated markers.

## Template Placeholders

When modifying template files in `carbon/`, these placeholders are replaced at generation time:
- `{{PROJECT_NAME}}` - User's project name (machine slug: containers, k8s resources)
- `{{PROJECT_DISPLAY_NAME}}` - Human-facing name (browser titles, PWA manifest, emails, legal copy); defaults to the titleized slug, overridable via `-display-name`
- `{{ADMIN_EMAIL}}` - Admin user email (entered during creation)
- `{{GITHUB_OWNER}}`, `{{SITE_URL}}` - GitOps owner and the app's public origin. `create` bakes the owner as the project name; `configure cicd` and the GitOps deploy point the refs at the real owner and repo through `writeGitHubRefs` and record the pair (`github` in `.vibecarbon.json`)
- `{{DB_PASSWORD}}`, `{{REPL_PASSWORD}}`, `{{ADMIN_PASSWORD}}` - Secret placeholders (the admin password is entered during creation): never substituted into checked-in files; their values go to `.env.local` and deploy patches them in (`SECRET_PLACEHOLDERS` in `src/create.js`)
- Deploy-time placeholders (`{{DOMAIN}}`, `{{DB_IMAGE}}`, `{{WALG_S3_PREFIX_BASE}}`, `{{K8S_STORAGE_CLASS}}`, ...) stay in the scaffold and are filled by `vibecarbon deploy`

**Edits the CLI makes after create** (`src/lib/template-edits.js`): a new post-create edit of a template-tracked file joins `templateEdits`, or the next template move strands that file behind a `.upgrade-new`. A workflow file a command writes whole gets its hash appended in `src/lib/shipped-workflows.js` when it changes. How `upgrade` undoes and reapplies these: [docs/internals.md](./docs/internals.md#edits-the-cli-makes-after-create).

### Localization

Generated projects ship English only. The locale files in
`carbon/src/client/locales/` are the language set (the app globs that
directory rather than reading a list), and `vibecarbon configure globalization`
is what adds or removes one. Before writing a user-facing string in `carbon/`,
read the Localization section of [carbon/AGENTS.md](./carbon/AGENTS.md): it
decides whether the string needs translating, and it always needs to go through
`t()`.

## Images and deploy-time values

The rules. The lists, the reasons and the step-by-step procedures are in [docs/internals.md](./docs/internals.md#images-and-deploy-time-values); read the matching section there before touching any of this.

- **A new resource under `carbon/k8s/base/`** that carries an image, hostname, ClusterIssuer name or owner-scoped value a fresh cluster cannot reach needs a deploy-time patch or render step in `applyK3sManifests` (`src/lib/deploy/k8s/k3s.js`). Those values stay valid YAML in the template and are not replaced at generation time.
- **Never pull from `registry.k8s.io`**, and never put a core-path Docker Hub image on a server. A third-party image on a deploy path goes into `MIRRORED_IMAGES` (`src/lib/images.js`). Publish it and flip its GHCR package public by hand before any code consumes it: a private package fails every pull.
- **Never add a `docker.io` (or other public registry) mirror whose endpoint is another public registry.**
- **Every image ref is pinned** as `name:tag@sha256:<multi-arch index digest>`. `tests/unit/deploy/image-digest-census.test.ts` fails on anything else.
- **Templates name the version-channel set, never a literal** (`{{TRAEFIK_IMAGE}}` and friends). The channel validator is a security boundary: add to it, never loosen it.
- **A change under `docker/node-runtime/` or to the db image** bumps its `-r<N>` revision and fingerprint together.
- **The app image reaches servers only through `deliverImage`.** `buildRemote` is for direct mode only.
- **Release order:** merge the image change, let its publish workflow run, flip a new package public, pin the digest, then release. Before a release that changes default sizes, run `node scripts/cost-grid.js --write`.
- **Debugging an ImagePullBackOff or ACME failure on k8s:** first check whether a placeholder reached the cluster (`app.example.com`, `ghcr.io/{{`). A standby Certificate on `vibecarbon-standby-selfsigned` is by design.

## Agent Team Workflow

This project uses Claude Code's experimental agent teams feature. A **lead-coordinator** orchestrates 4 specialist teammates:

| Agent | Role | Quality Gate |
|-------|------|-------------|
| `lead-coordinator` | Decomposes tasks, delegates, synthesizes results | - |
| `backend-engineer` | Backend APIs, database, DevOps, backend/infra `.md` docs | `pnpm lint` (includes the type check) on idle |
| `frontend-engineer` | Frontend UI, components, styling, `/docs` route, frontend `.md` docs | `pnpm lint` (includes the type check) on idle |
| `security-reviewer` | Security auditing after backend/infra changes | - |
| `test-maintainer` | Test writing after any code change | `pnpm test:unit` on task complete |

**Invocation**: Use the lead-coordinator for complex multi-step tasks. For simple single-domain tasks, invoke the specialist directly.

**Quality gates** are enforced via hooks in `.claude/hooks/`:
- `teammate-idle-gate.sh`: lint (which runs `tsc`) before backend/frontend engineers go idle
- `task-completed-gate.sh`: unit tests must pass before QA marks a task complete

**Configuration**:
- `.claude/settings.json`: hook registrations (committed). The gate hooks are kept in lockstep with the template's (`tests/unit/template/claude-hooks-lockstep.test.ts`)
- Agent teams are off in this repo unless you set `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` yourself in `.claude/settings.local.json`; without it the two gate hooks never fire. `carbon/.claude/settings.json` sets it for generated projects

## Claude Code hooks

- `ff-main.sh` fast-forwards your local default branch to `origin` at session start and after `gh pr merge`. It never merges, resets or discards anything.
- `clean-merged.sh` removes local worktrees and branches whose work has merged, at the same two moments, and only on proof.

When each one leaves something alone, and why: [docs/internals.md](./docs/internals.md#claude-code-hooks).

## Pull requests

Finish the review rounds on the local branch, then push once. Every push runs the push hook (lint + unit) and a full CI round of about 5 minutes. Measured 2026-12-01: pull requests pushed once merged in 7 to 12 minutes; those pushed 4 to 6 times took 57 to 118.

## Working on Template Files

When modifying files in `carbon/`, follow `carbon/AGENTS.md` for architecture, patterns, and mandatory security rules. (`carbon/CLAUDE.md`, `carbon/.github/copilot-instructions.md`, and `carbon/.cursor/rules/vibecarbon.mdc` are thin pointers to it.)

For running and testing the template locally (the dev-file pattern and placeholder handling), see `carbon/DEVELOPMENT.md`. It ships into generated projects, so keep its content end-user-safe.

**Package managers differ by side of the repo**: the root CLI uses **pnpm**; `carbon/` and every generated project use **npm**. Running vibecarbon already requires `npx`, so npm is guaranteed present. Requiring pnpm would mean a customer has to install something before their generated project works. `-pm pnpm` / `-pm bun` still adapt the template at create time (`src/lib/package-manager.js`, plus the script rewrite in `src/create.js`). Never introduce a `packageManager` pin into the npm template. That routes the project through corepack and reintroduces the extra dependency.

Security dependency pins live in **two** places in `carbon/package.json`: top-level `overrides` (npm/bun) and `pnpm.overrides` (pnpm). Both use the same `name@<range>` selector syntax; keep them identical: `tests/unit/template/package-overrides-parity.test.ts` fails if they drift.

### Running the template locally

To run/test the `carbon/` template in place (the contributor inner loop), use `pnpm dev` from the repo root:

```bash
pnpm dev         # ensures carbon/ has a dev env (runs dev:init if .env/.env.local are missing), then runs `vibecarbon up` in carbon/
pnpm dev:stop    # the opposite: runs `vibecarbon down` in carbon/, stopping the dev stack's Docker services
```

Generated projects never hit a missing-env wall: `vibecarbon create` writes their `.env`/`.env.local` at create time. Only the `carbon/` source tree has no create step, and its env files are gitignored, so a fresh checkout has none. `pnpm dev` (`scripts/dev.js`) bootstraps them, then starts the stack via the working-tree CLI (`src/cli.js`) rather than whatever `vibecarbon` is globally linked. Running `vibecarbon up` directly from `carbon/` still works, but requires you to `pnpm dev:init` first.

Never parse env text by hand or build a `KEY=value` line yourself. `src/lib/dotenv.js` (copied byte for byte to `carbon/scripts/lib/dotenv.js`) is the one reader and writer of every `.env*` file, and `tests/unit/lib/dotenv-dialect-census.test.ts` fails on anything that goes around it. The grammar and why: [docs/internals.md](./docs/internals.md#the-dotenv-dialect).
