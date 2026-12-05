# Security Guide

Security rules for Vibecarbon contributors (human or AI) and operators.

**Part 1: Developer rules** defines the invariants every commit must uphold; `pnpm lint` enforces the mechanical subset and the named regression tests lock in the rest.

**Part 2: Operator procedures** covers secret rotation, access control, and incident response for production deployments.

---

## Part 1: Developer rules

### 1. Forbidden patterns

| Pattern | Why it's forbidden | What catches it |
|---|---|---|
| `` runCommand(`cmd ${x}`)`` / `` runCommandAsync(`cmd ${x}`)`` | Template-literal first arg means local shell interpretation of `x`. Even if `x` looks "safe today," one future caller passing a value with `` ` `` or `;` or `$()` is an injection. | `scripts/check-shell-safety.js` (pattern id `runCommand-template-literal`). Run via `pnpm lint:shell`; bundled into `pnpm lint`. |
| `child_process.exec(...)` / `execSync(...)` | Both parse a full shell string. Always route through `runCommand(argv)` (spawn/spawnSync, no shell) or `runShellScript(bashScript)` (SCP'd temp file). | `scripts/check-shell-safety.js` (per-file import analysis, pattern id `child_process-<name>`). |
| `execa(cmd, { shell: true })` | Re-enables the local shell that `execa`'s argv default disabled. | `scripts/check-shell-safety.js` (pattern id `execa-shell-true`). |
| `` `ssh ... "${var}"` `` (inline single-line shell-string SSH) | JS interpolates `var` into the ssh command line; any special char breaks out of the remote shell quote. Use `sshRun(ip, keyPath, argv)` or `sshRunScript` (both in `src/lib/ssh.js`). | `scripts/check-shell-safety.js` (pattern id `inline-ssh-shell-interp`). |
| `sshExec(ip, key, command)` | The deprecated string-form shim. Deleted in T14. Do not reintroduce. | Import will fail (symbol doesn't exist). `tests/unit/lib/ssh.test.ts` locks in the argv-only contract. |
| Any secret in argv | Anything on the command line is readable in `/proc/<pid>/cmdline`, `ps`, shell history, and CI logs. See §3. | Tests on each path that carries a secret, for example `tests/unit/deploy/k8s-cloud-secrets.test.ts` (the provider token rides stdin only, never argv or a log line). No single census covers every call, so check each new call against §3. |

**Per-match opt-out.** If a human reviewer has verified a specific call is safe (e.g., hardcoded literal + no dynamic data + no more suitable helper), place `// shell-safety-ignore: <reason>` on the same line or the line directly above. Keep reasons specific ("docker login username validated by Docker Hub regex"), never "legacy" or "refactor later."

### 2. `runCommand` / `sshRun` API contract

Every subprocess call goes through one of four helpers:

| Helper | Module | When to use |
|---|---|---|
| `runCommand(argv, opts)` | `src/lib/command.js` | Local subprocess, sync. `argv` must be an array of strings; strings are rejected at the type/runtime boundary (current code still wraps strings into `['sh','-c', str]` as a compatibility shim: treat this as deprecated and migrate call sites when touched). |
| `runCommandAsync(argv, opts)` | `src/lib/command.js` | Local subprocess, non-blocking (so spinners animate). Same argv contract. |
| `runShellScript(bashScript, opts)` | `src/lib/command.js` | When you genuinely need shell features (globs, `|`, `&&`, heredocs). Writes the script to a `mkdtempSync` file with mode 0700 and runs `bash <file>` via argv. Callers MUST inline literal values only or use `shEscape()` first. This helper does not escape. |
| `sshRun(ip, keyPath, argv, opts)` / `sshRunAsync` / `sshRunScript` | `src/lib/ssh.js` | Remote subprocess over SSH. `sshRun` accepts an argv array and passes it to ssh without local shell interpretation. `sshRunScript` SCPs a bash script to `/tmp/vb-script-<uuid>.sh` (mode 0700), executes it, deletes it. Both use per-env `known_hosts` pinning (accept-new on first-connect, strict thereafter). |

**For kubectl specifically**, use `sshKubectl(ip, keyPath, kubectlArgv)`: it prepends `env KUBECONFIG=... kubectl` and rejects string input. See `src/lib/ssh.js`.

**Rule of thumb.** Reach for argv first. Only use `runShellScript` / `sshRunScript` when the behaviour genuinely requires shell parsing (a pipeline, a glob, a heredoc). If you find yourself reaching for `runShellScript` to inject a variable, stop and use argv with a positional `sh -c 'script "$1"' _ value` pattern instead.

### 3. Credential handling

**Never put a secret in argv.** `/proc/<pid>/cmdline` is world-readable on Linux; `ps -ef` is world-readable on macOS; CI log lines are retained indefinitely; shell history is kept on every developer's laptop.

The approved channels, in order of preference:

1. **Environment variable**: `runCommand(argv, { env: { ...process.env, TOKEN: value } })`. Not visible in argv; reachable by the child only.
2. **Stdin**: `runCommand(argv, { silent: true, input: token })`. SSH forwards stdin to the remote command, so `ssh host some-cmd --from-stdin` with `input:` works through to the remote binary (e.g. `docker login --password-stdin`). This is how `dockerLoginOnServer` (`src/lib/deploy/compose/index.js`) ships the Docker Hub token.
3. **Temp file with mode 0600**: write the secret to `mkdtempSync(...)+'/name'` with `{ mode: 0o600 }`, pass the *path* via argv, delete in `finally`. This is how `kubectlCreateSecret` and `kubectlPatch` in `src/lib/deploy/k8s/index.js` handle secret YAML/JSON.

Same rules apply to environment names like `GITHUB_TOKEN` or `CLOUDFLARE_API_TOKEN`: never `-H "Authorization: Bearer ${token}"` in a `curl` call. Use Node's built-in `fetch()` (`k8s/index.js:1117` does this for the Hetzner API).

### 4. Template-placeholder escaping

One escaper per sink: `src/lib/shell.js` for shell, SQL and YAML; `src/lib/dotenv.js` for `.env` files. Match the sink to the helper (cross-sink escaping is unsafe):

| Sink | Helper | Notes |
|---|---|---|
| POSIX shell | `shEscape(value)` | Returns a single-quoted form, escaping `'` as `'\''`. Use for anything that lands in a shell command, including inside a bash script passed to `runShellScript`. Never for a `.env` line: Node, Docker Compose and Vite all read `'it'\''s'` as `it`. |
| `.env` / dotenv | `formatDotenvLine(key, value)` | Emits the one form Node `util.parseEnv`, Docker Compose and Vite all read identically (bare, `"…"` or `'…'`), and throws `DotenvValueError` (naming the key, never the value) for a value no such form can hold. Round-trip is covered by `tests/unit/security/dotenv-roundtrip.test.ts`. |
| PostgreSQL SQL literal | `escapeSql(value)` | Returns a single-quoted SQL literal (`'` doubled). **Only for static SQL templates.** Anything truly dynamic must use parameterised queries (`psql -v` or the driver's bind parameters), not this helper. |
| YAML / JSON | `escapeYaml(value)` | JSON-encodes the value. YAML is a JSON superset for primitives so the result parses as valid YAML. |

**When in doubt, the sink decides.** A value that flows into *both* a dotenv file and a kubectl YAML needs to go through `formatDotenvLine` at the dotenv write site and through `escapeYaml` at the YAML write site, independently. Trying to pick one escaper that covers both sinks gets you neither.

### 5. Gitignore invariants

`vibecarbon create` must produce a project whose `.gitignore` excludes, at minimum:

```
.vibecarbon/
.env
.env.local
.env.*.local
*.pem
*.key
```

`.vibecarbon/` holds the deploy SSH key, kubeconfigs, per-env `known_hosts`, the project's state file (`state.json`: each environment's record and the operator addresses), and deployment-state metadata: anything with `.vibecarbon/` in its path is assumed sensitive. (Pulumi stack state lives in the project's Hetzner S3 bucket, not here.)

Once a deploy has created the project's state bucket, the state file also has a copy there, as `vibecarbon/<project>/state.json` (`docs/internals.md`, "The state file's copy in the state bucket"). The bucket is private, and the object is plain JSON, as the file is. It holds what the state file holds and nothing more: no deploy key, no kubeconfig and no `known_hosts` file is ever copied, so those exist only in `.vibecarbon/` on the machine that deployed. Whoever holds the project's storage keys can read the copy and replace it.

Enforcement:
- `src/create.js` asserts at startup that the bundled `.gitignore` contains these patterns; a missing pattern fails the CLI before it touches the filesystem.
- `tests/unit/security/gitignore-invariants.test.ts` asserts the same list against the generated project.
- Every `git add` call in `src/` names the paths it stages rather than running `git add .`, with one exception. `buildGitAddArgv` in `src/lib/project.js` stages an explicit allowlist for the first commit `src/configure.js` makes, `buildGitAddNamedArgv` stages only the files a caller names (the lockfile `src/deploy.js` generates), the GitOps deploy stages only `k8s/`, and the CI setup stages only the build workflow and `.nvmrc`.
- The exception is the initial commit in `src/create.js`, which runs `git add -A`. That is safe by construction: `create` refuses a directory that already exists, so the project holds only what `create` just wrote, and it has already checked the `.gitignore` it wrote against the patterns above. `tests/unit/security/git-add-census.test.ts` fails on any other broad `git add` in `src/`.

### 6. Operator-safety prompts

Destructive operations must require a type-to-confirm even when `-y` is passed:

| Command | Confirmation |
|---|---|
| `vibecarbon destroy prod` (or `production`) | Type the literal environment name. `-y` does *not* skip this. `tests/unit/security/destroy-prod-confirm.test.ts` locks the behaviour in. |
| `vibecarbon failover` | Pre-flight probe + explicit confirmation (split-brain prevention: see H-13 in the remediation spec). |
| `vibecarbon restore` on a prod env | Type-to-confirm before overwriting the production database. |

When adding a new destructive command, follow the `destroyEnv` pattern in `src/destroy.js` and add a regression test next to `destroy-prod-confirm.test.ts`.

---

## Part 2: Operator procedures

### Secret inventory

Vibecarbon uses several types of secrets. Rotate on the cadence below or immediately on suspected compromise.

**Application secrets** (`.env`, the file a deploy ships in every mode; on Kubernetes the app's keys live in Secret `vibecarbon-app-secrets` and the infra passwords in `vibecarbon-infra-secrets`):

| Secret | Purpose | Rotation |
|---|---|---|
| `BETTER_AUTH_SECRET` | Signs the app's session cookies and auth tokens | Yearly or on compromise |
| `DB_PASSWORD` / `POSTGRES_PASSWORD` | PostgreSQL superuser and owner. Only the db and the migrate step (compose `app-migrate`, the k8s `migrate` init container) get it, never the app | Yearly or on compromise |
| `APP_DB_PASSWORD` | The app's own database role, `app_service` (not a superuser, owns nothing). The migrate step sets it on the role on every run. Generated by `vibecarbon create`, added by `vibecarbon upgrade` if missing | Yearly or on compromise: change it in `.env.local` and `.env`, then `vibecarbon deploy <env>`. Compose recreates `app-migrate` and the app; Kubernetes rolls the app pods (their template carries a digest of the Secret values they read), so the migrate step sets the new password before the app uses it |
| `ADMIN_PASSWORD` | The first super admin's password, read at startup to create the account | Change it in the app after first sign-in |
| `REPL_PASSWORD` | HA replication auth (generated per-deploy from `crypto.randomBytes`) | Regenerated automatically on every `vibecarbon deploy` to a `compose-ha` or `k8s-ha` env |

**Infrastructure secrets**:

| Secret | Location | Rotation |
|---|---|---|
| `HETZNER_API_TOKEN` (and `DIGITALOCEAN_API_TOKEN`, `LINODE_API_TOKEN`, `VULTR_API_TOKEN`, `SCALEWAY_SECRET_KEY`) | The project's `.env.local`, or your shell, which wins over it. `vibecarbon deploy` reads only that variable and hands the token to Pulumi itself (as `HCLOUD_TOKEN`, `DIGITALOCEAN_TOKEN`, `LINODE_TOKEN`, `VULTR_API_KEY` or `SCW_SECRET_KEY`, which it sets from this one, so exporting one of those changes nothing). On Kubernetes, `vibecarbon deploy` also writes it into the cluster for the cloud controller, CSI driver and autoscaler (kube-system `hcloud`, `digitalocean`, `linode`, `vultr-csi` or `scaleway-csi-secret`, and `carbon-autoscaler-config`). Never in a new node's user data, and the CLI puts no copy at GitHub | Quarterly |
| `CLOUDFLARE_API_TOKEN` | Project `.env.local`; passed to Pulumi as plain config at deploy time | Quarterly |
| `REDIS_PASSWORD` | `.env`, K8s secret | Yearly |
| `VIBECARBON_STATE_PASSPHRASE` | Your `.env.local` only, never `.env`, never uploaded or shipped to a server. Encrypts the secret values in your Pulumi state. Made by `create`, or by the first `upgrade`, `deploy`, `scale`, `failover` or Kubernetes `destroy` on a project without one. See [State encryption](#state-encryption) | Not rotated. Keep a copy in your password manager |
| Docker Hub token | Operator-level env vars only (`DOCKER_HUB_USERNAME`/`DOCKER_HUB_TOKEN`), shell or CI. Never written to a project's `.env.local` | Per Docker Hub policy |
| GHCR pull token (`GHCR_PULL_TOKEN`, private app image only) | Only where the app pulls its image from: each k8s cluster's `vibecarbon/ghcr-pull-secret`, or each compose server's docker login (`/root/.docker/config.json`, written by `vibecarbon deploy` and `vibecarbon scale`). A GitHub classic token with only `read:packages`: `vibecarbon configure cicd <env>`, `vibecarbon deploy` and `vibecarbon scale` refuse one that can do more, or a fine-grained one, before it is stored, since anyone who can read Secrets in the cluster, or has root on the server, can read it. A compose server never gets your `gh` token. Earlier versions put it there, and with it every repo you can push to: if anyone else may have had root on a compose server, revoke GitHub CLI's token at https://github.com/settings/applications. Your next deploy replaces the server's login, and says to revoke that token when the one it finds can do `repo` or `workflow`. It goes only to GitHub and ghcr in an Authorization header, to check it and that your app image is built, to `kubectl` on stdin, and, on compose, to the server on ssh's stdin, into docker's login file, which a later deploy reads back: never argv, a local file or a log, and never into a GitHub secret. A public image needs none: nothing is stored, and a token an earlier run stored is deleted (on a compose server, only the ghcr.io login goes: other registries' logins stay) | On compromise, or when you like: revoke it at GitHub, then run `vibecarbon configure cicd <env>`, which asks for a new one (or reads `GHCR_PULL_TOKEN`); on compose, run `vibecarbon deploy <env>` the same way. Every run checks the stored token's scopes again. Setting `GHCR_PULL_TOKEN` alone does not replace a stored token that still passes those checks |
| `vibecarbon/deploy` key | A deploy key with write access on your repo, titled `vibecarbon deploy branch`, made by `vibecarbon configure cicd <env>`. The private half only in the `VIBECARBON_DEPLOY_KEY` secret of the `vibecarbon-deploy` Actions environment, which only `main` may deploy to, so only a build of `main` can read it; it reaches `gh` on stdin, never argv or disk. A ruleset on `vibecarbon/deploy` lets only a deploy key with write access move that branch, which Flux applies, and `configure cicd` names any other write deploy key on the repo. A private repo on GitHub's free plan has environments but no rulesets (and can't protect `main`), so the branch is not locked there and the run says so, but the key stays in the environment. Only where GitHub refuses the environment itself for the plan is it a repo secret of the same name | Every `vibecarbon configure cicd <env>` rotates it, so on compromise just run it: a new key and secret, then every other key with that exact title removed |
| Flux deploy key | The private half only in each k8s cluster's `flux-system/flux-system` Secret, written on `kubectl`'s stdin and never to disk. The public half is a read-only deploy key on your repo, one per cluster, titled `vibecarbon flux <cluster>`: `vibecarbon flux prod`, or `vibecarbon flux prod-primary` and `vibecarbon flux prod-standby` on k8s-ha | Every `vibecarbon configure cicd <env>` rotates it, so on compromise just run it: a new key, then every other key with that exact title removed. A run whose Secret write fails removes no key, and the next run does. Keys with other titles are never touched. `vibecarbon destroy` leaves the destroyed clusters' keys on the repo: they open nothing, since each private half was only in its cluster, and a later `configure cicd` for a cluster of the same name removes them. To delete one now, find its id with `gh repo deploy-key list`, then run `gh repo deploy-key delete <id>` |

**Third-party**: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RESEND_API_KEY`, `GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_SECRET`. Rotate per each provider's recommendation.

### Rotation procedures

#### `BETTER_AUTH_SECRET` (high impact: everyone is signed out)

It signs the app's session cookies and auth tokens (email verification, password reset, magic links). Rotating it invalidates every session and every link already sent.

1. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
2. Update deployment:
   - Compose: update `.env` (and `.env.local`, which local dev reads), then `vibecarbon deploy <env>` (the deploy ships `.env` and recreates the app).
   - Kubernetes: `vibecarbon deploy <env>` re-renders `vibecarbon-app-secrets` from `.env` and rolls the app (any changed Secret value does); or recreate the Secret by hand (`kubectl create secret generic ... --dry-run=client -o yaml | kubectl apply -f -`, argv form on both halves) and `kubectl rollout restart deployment/app -n vibecarbon`.
3. Verify sign-in works and watch the app log for session errors.

#### `DB_PASSWORD`

`DB_PASSWORD` / `POSTGRES_PASSWORD` is the `postgres` superuser's password, and only the db container and the migrate step use it. The app connects as `app_service` with `APP_DB_PASSWORD`, so rotating this one does not touch the app either. An add-on that logs in to the database has its own password, so rotating this one does not touch it either.

1. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('base64').replace(/[+/=]/g, 'x'))"`
2. Set it on the role with psql's `\password`, which sends a SCRAM verifier and never the password itself, so it cannot reach `pg_stat_activity`, the server log or pg_stat_statements. From the project directory on the server (Kubernetes: `kubectl exec -it -n vibecarbon <db-pod> -- psql -U postgres`):
   ```bash
   sh vc-compose exec db psql -U postgres -c '\password postgres'
   ```
   It prompts for the new value twice. Avoid `ALTER ROLE ... PASSWORD '...'`: the literal travels in plain text, a superuser sees it in `pg_stat_activity` while it runs, and if the statement fails (a typo, or a quote in the password breaking the literal), the server log records the whole statement, literal included (`log_min_error_statement = error`), and with the observability add-on that log reaches Loki. If you must script it, run `SET log_min_error_statement = panic;` and `SET log_min_duration_statement = -1;` first in the same session (a slow statement is logged with its literal too), and read the value with psql's `\getenv pw MY_ENV_VAR` and `:'pw'` rather than `psql -v pw=...`, which puts it in the process list. The add-on init scripts do all three.
3. Update `DB_PASSWORD` / `POSTGRES_PASSWORD` in `.env.local` and `.env`, then `sh vc-compose up -d` on the server so the migrate step runs with the new value (Kubernetes: `vibecarbon deploy <env>` re-renders `vibecarbon-infra-secrets` and rolls the app pods, whose migrate step reads it; the db pod reads it at start, so it takes the new value on its next restart).
4. Verify the app reconnects (`/api/health/ready`).

#### `HETZNER_API_TOKEN`

1. Create a new token in the Hetzner Cloud Console, in the project that holds the servers, with read and write access: the cluster adds nodes and attaches volumes with it.
2. Test: `curl -H "Authorization: Bearer NEW" https://api.hetzner.cloud/v1/servers`.
3. Put the new token in the project's `.env.local` as `HETZNER_API_TOKEN`, or export it under that name in the shell you deploy from. The shell wins over `.env.local`, so an old token still exported there is the one the deploy uses. The deploy reads only `HETZNER_API_TOKEN`: it sets `HCLOUD_TOKEN` for Pulumi from it, so exporting `HCLOUD_TOKEN` changes nothing.
4. `vibecarbon deploy <env>`. Pulumi gets the token from the deploy's environment and keeps no copy of it in state, so a deploy that only changes the token changes no server, network or volume. On Kubernetes the deploy also hands the new token to the cluster. First it reads the cluster's master server with the new token, once, and stops before changing anything on the cluster if the token can't see it (one from another project or account, say). That read doesn't test write access, so the token needs read and write (step 1). Then it hands the token over and restarts what reads it only when it starts: the cloud controller, the CSI driver and the cluster autoscaler. It waits up to 5 minutes for each to come back, and fails, naming the one that didn't, since that one may still run with the old token. A reader whose pod takes a port on its node (DigitalOcean's cloud controller) is moved to the Recreate strategy first, so its old pod is gone before the new one starts.
5. Once that deploy has succeeded, revoke the old token in the console. If it failed while restarting one of them, run the `kubectl` command in the error for the one it names, then deploy again and let it finish before you revoke the old token: a deploy that stopped partway may have left the cluster autoscaler on the old one. Only a deploy hands a new token to the cluster; `scale` keeps the one the cluster already holds.

The same steps rotate `DIGITALOCEAN_API_TOKEN`, `LINODE_API_TOKEN`, `VULTR_API_TOKEN` and `SCALEWAY_SECRET_KEY`, each in its own provider's console. In step 3 the variable is `DIGITALOCEAN_API_TOKEN`, `LINODE_API_TOKEN`, `VULTR_API_TOKEN` or `SCALEWAY_SECRET_KEY`, read the same way, and the one the deploy sets for Pulumi from it is `DIGITALOCEAN_TOKEN`, `LINODE_TOKEN`, `VULTR_API_KEY` or `SCW_SECRET_KEY`. Step 2's `curl` is Hetzner's API; on the others, the deploy's own read of the master with the new token (step 4) is the test.

**Vultr's API Access Control**: Vultr refuses an API call from any address outside the key's Access Control list. A Kubernetes cluster calls the API too, from its nodes' public IPs (`vultr-csi` and the autoscaler), which aren't known ahead and change as workers come and go, so a `k8s` or `k8s-ha` project needs the list open to any address: `0.0.0.0/0`, and `::/0` if the page lists IPv6. A key kept to your own IP deploys, then breaks the cluster once it is up: the db PVC stays Pending and autoscaling does nothing. A `compose` project, where only the CLI calls the API, can keep the list to your IP. The trade-off: with the list open, a leaked key works from anywhere, not just from your machine, so treat a suspected leak as urgent and rotate the key with the steps above.

**Scaleway's API key**: a Scaleway key is the secret key with its access key and your project id, and all three must be in the environment. A rotated Scaleway key is a new access key and a new secret key, so step 3 sets `SCALEWAY_ACCESS_KEY` as well as `SCALEWAY_SECRET_KEY`, and the deploy writes both into the cluster's `scaleway-csi-secret`. A key used for `k8s` or `k8s-ha` needs the Private Networks, VPC and IPAM read permission sets the guided setup lists, since the cluster has its own Private Network and its nodes read their addresses. If your Scaleway policy limits `request.ip`, let in your cluster nodes' public addresses too: the CSI driver and the autoscaler call Scaleway's API from the nodes.

**Kubernetes clusters made by an earlier vibecarbon**: the master's boot script wrote the token into the master's own user data, which the provider keeps for the server's life and Pulumi keeps in the stack's state. The token stays in both until the master is replaced: no deploy rewrites a running server's user data. The first deploy after upgrading seals the state's copy with your state passphrase and deletes the older state copies that hold it in plain text (see [State encryption](#state-encryption)), and anyone with the passphrase can still read it. No deploy removes the user data copy, so rotate the token once after upgrading; what is left behind is then a revoked token. Those masters also still run k3s with `--token`, so the k3s join token in their user data can join a server, not only an agent; a new master runs `--agent-token`. `grep -c -- --agent-token /etc/systemd/system/k3s.service` on the master prints 1 for a new one and 0 for an old one, without printing the token.

**GitOps** (`vibecarbon configure cicd`): the CLI puts no copy of the token at GitHub.

#### `REDIS_PASSWORD`

1. Generate (same command as `DB_PASSWORD`).
2. `CONFIG SET requirepass '…' && CONFIG REWRITE` inside the Redis container.
3. Update `REDIS_PASSWORD` / `REDIS_URL` in `.env.local`.
4. `sh vc-compose restart app` on the server (or `kubectl rollout restart deployment/app -n vibecarbon`).

### Access control

- **Database**: every table is RLS-protected by default. The server's `adminDb` handle bypasses RLS; only census-listed files may use it, and the database has no public port.
- **SSH / k8s API**: both ports are locked to a project-level operator-CIDR allowlist persisted in `.vibecarbon/state.json` under `operatorCidrs`. There is no default: a deploy with no CIDRs configured fails loudly rather than silently provisioning an open firewall. See [Operator-IP firewall lock](#operator-ip-firewall-lock-h-2) below.
- **Admin role**: the server-controlled `"user".role` column set to `super_admin`. Audit assignments quarterly.

#### Operator-IP firewall lock (H-2)

Every vibecarbon command that needs SSH or k8s API access (`deploy`, `shell`, `diagnose`, `scale`, `failover`, `backup`, `restore`, `update`, `configure cicd <env>`, `destroy`) detects the operator's public IP and saves it under `operatorCidrs`. Under CI (`CI=true`), a run that won't prompt trusts the saved list instead, since a CI runner's address changes every run: `-y` on the commands that take it, and any `configure cicd <env>` run with no terminal on stdin. `shell` and `diagnose` always detect when they have the environment's provider token, and skip the check without one. Each environment records the list its firewall was last given (`operatorCidrsPushed`). When that record lacks your address, the command pushes the saved list to the environment's firewall through its own provider's API, so an address saved by a command on another environment still gets in. Once the record holds your address, later commands from it leave the firewall alone, and they refresh its `lastUsedAt` at most once a day, so a routine command writes neither project file. `status` does the same for every deployed environment at once, but only when run in a terminal outside CI, so a status from cron, a CI job or a pipe stays a pure read. A push always sends the whole saved list, which replaces the SSH and k8s API sources on that firewall. The list is the project's: it is in the state file, which every machine that works on the project shares through its copy in the state bucket. A command never pushes just because the lists differ, only when the record lacks your own address.

The list lives in `.vibecarbon/state.json`, which git ignores, so your addresses and each deploy's record stay out of the repository's history:

```json
{
  "operatorCidrs": [
    { "cidr": "1.2.3.4/32", "addedAt": "2026-04-28T18:30:00Z", "lastUsedAt": "2026-04-28T19:15:00Z" }
  ]
}
```

Manage the list with `vibecarbon access`:
- `vibecarbon access`: list current CIDRs
- `vibecarbon access add <cidr>`: add and push to the firewall
- `vibecarbon access remove <cidr>`: remove and push to the firewall
- `vibecarbon access prune`: drop entries with `lastUsedAt > 90d`

**CI (`CI=true`, with `-y` or a `configure cicd <env>` run with no terminal)**: auto-detect is suppressed, since CI runners have ephemeral IPs that would pollute the list. Outside CI such a run still detects your address. In CI, set `ALLOWED_SSH_IPS="1.2.3.4/32,5.6.7.8/32"`: the saved list a fresh checkout takes from the state bucket holds the addresses of the machines that ran commands before, never the runner's.

**Lockout escape**: if you can't add your IP through the normal flow (no API token for the environment's provider, or its API unreachable), edit the firewall rules in your provider's web console. On Hetzner, `vibecarbon console <node>` opens its web VNC, which bypasses the firewall entirely.

**Caveat on shared NATs**: an IP behind a corporate office, café, or mobile hotspot is technically shared with strangers: the `/32` is a brute-force-noise reduction, not auth. SSH still requires a valid key for connection establishment.

### Object storage access per environment

Each environment's app gets the narrowest object storage key its provider allows. `vibecarbon status` prints the tier as `storage access: <tier> (<reason>)`.

| Tier | Providers | What a compromised app can reach |
|---|---|---|
| `isolated` | Linode, DigitalOcean (minted per env on every deploy, revoked on every destroy) | Only its own environment's bucket. No backups, no Pulumi state, no other environment. |
| `fenced` | Hetzner, after `vibecarbon configure storage <env>` | Denied on the state, backups and other environments' buckets vibecarbon manages. It can still list bucket names, create buckets, use any bucket vibecarbon does not manage, and delete a fenced bucket while it is empty. |
| `shared` | Hetzner by default, Scaleway, Vultr | The account-wide key: every environment's uploads, all backups and the Pulumi state. |

Scaleway could mint a one-bucket key only if the deploy key held org-wide IAM write, which would let the deploy credential mint org-wide keys, so it stays shared. Vultr has one key pair per subscription. The evidence is in [object-storage-key-scoping.md](./object-storage-key-scoping.md); the Hetzner paste steps are in [deploy-hetzner.md](./deploy-hetzner.md#the-apps-storage-key).

### State encryption

vibecarbon keeps a record of what it built (servers, networks, firewalls, SSH keys and IP addresses) in a Pulumi state file in your object storage. Pulumi can encrypt the secret values in that file with a passphrase. Every project has its own passphrase, so one project's passphrase never opens another project's state. The passphrase encrypts every value Pulumi marks secret. That includes each server's user data (its boot script, which on Kubernetes carries the cluster's join token, and on a master an earlier vibecarbon made, your provider token too) and the join token itself. A stack an older version deployed keeps those in plain text until your next deploy seals them. Pulumi also keeps a copy of the state from every deploy under `.pulumi/history/`, beside the state itself, so that deploy deletes the copies that still hold plain values and keeps the history list itself. It runs Pulumi once for this, even when nothing else in the deploy changed. If the seal or the cleanup can't finish, vibecarbon tells you, and the next deploy tries again.

The one exception is a server an older version made for a `compose` environment (one server running Docker Compose). Its state keeps that server's boot script in plain text, and so do the history copies from before. The script holds no credential: it installs Docker and writes its settings, sets the SSH server's connection limits, turns on automatic security updates, opens the firewall for SSH and the web, and lists the images to pull at boot. A deploy never runs Pulumi on a `compose` server it already has, so nothing rewrites the script, and there is nothing in it to protect. A `compose` server a deploy makes now has its boot script encrypted from the start.

**The cluster's join token.** A Kubernetes cluster whose state records no join token yet gets one derived from the passphrase, the project and the cluster, never a random one. So a first deploy that stopped after it created servers and the deploy you run after it give the cluster's servers the same token, and nodes added later can join. Anyone with the passphrase and access to the state can already read the token. With the derivation, the passphrase alone gives the token of every cluster in this project that got its token this way, so treat a leaked passphrase as a leaked join token, and give those clusters new tokens as the end of this paragraph says. A cluster whose state records a token keeps it. The same passphrase and environment name always give the same token, so a cluster you destroy and deploy again under that name gets the token the old one had. To give it a new one, deploy it under a new environment name, or start the project over with a new passphrase (see **If you lose it** below). Your machine also keeps the token in plain text in the deploy record under the git-ignored `.vibecarbon/` folder, because a later deploy reads it from there for the cluster's autoscaler.

**Where it lives.** The passphrase is `VIBECARBON_STATE_PASSPHRASE` in your project's `.env.local`. That file is git-ignored. vibecarbon never writes this value to `.env`, uploads it to GitHub or ships it to a server, and it is stripped from bundles. `vibecarbon create` makes it. A project from an older version gets one the first time `upgrade`, `deploy`, `scale`, `failover` or a Kubernetes `destroy` runs. Keep a copy in your password manager: `.env.local` is the only place it is stored.

**What `.vibecarbon.json` records.** Only a fingerprint of the passphrase (`stateEncryption.fingerprint`, a slow scrypt hash, so guessing the passphrase from it is slow too), never the passphrase itself. Commit it. The fingerprint is how vibecarbon tells you "this isn't the passphrase this project was set up with" before it touches your state, instead of failing halfway through a deploy. Anyone who can read the repo can test guesses against that fingerprint, so use the passphrase vibecarbon makes. If you set your own, make it random (at least 43 characters, letters, digits, `-` and `_`), never a phrase someone could guess.

**A teammate.** They pull the repo, then copy the passphrase from your password manager into their `.env.local` as `VIBECARBON_STATE_PASSPHRASE=<value>`. A value exported in their shell works too, and wins over `.env.local`. If it doesn't match the committed fingerprint, vibecarbon says so and stops. Pull before you run any command once a teammate has upgraded or deployed: a clone without the committed fingerprint makes a passphrase of its own, and that one can't read the team's state. To work on an environment that already has servers, they need two more things. The environment's record comes from the project's state bucket: `.vibecarbon.json` says where under `stateStore` (the first deploy adds it, so commit that file), and a command reads the record when it starts, which needs the storage keys in `.env.local`. The deploy key (`deploy_key_<env>` and `deploy_key_<env>.pub`) and the kubeconfigs are never in the bucket: copy the project's `.vibecarbon/` folder from the machine that deployed, which git ignores. With the record but without the key, `vibecarbon deploy` stops before it changes anything, because a new key can't log in to those servers. A clone that cannot get the record stops too (no storage keys, a bucket that does not answer, or a bucket that holds no copy), rather than deploy as if nothing existed. One case is not caught: a clone of a commit from before the first deploy has no `stateStore`, so vibecarbon has no record that the environment has servers, and a deploy there goes on as a first deploy and makes a new key. Commit `.vibecarbon.json` after the first deploy, and pull before you deploy.

**If a command says it can't decrypt your state.** The likely cause is a teammate's passphrase. Pull the latest `.vibecarbon.json`, copy their `VIBECARBON_STATE_PASSPHRASE` into `.env.local`, and run the command again. A Kubernetes destroy run before that still removes the servers, and when this clone made its own passphrase it keeps the stack's record for the teammate's passphrase to read (on DigitalOcean, Linode and Vultr it removes the record once its own sweep has removed everything the record lists). In a git checkout, a fingerprint in `.vibecarbon.json` that isn't committed yet counts as made in this clone, and so does every fingerprint in a `.vibecarbon.json` that `.gitignore` lists. Your team relies on that file, so take it out of `.gitignore` and commit it. Outside a git checkout, or without git installed, only the command that made the passphrase counts.

**If you lose it.** `vibecarbon status`, `vibecarbon backup` and a compose `vibecarbon destroy` never open the state, so they keep working. A Kubernetes destroy can't read the state without the passphrase, so it removes the project's servers through your provider's API and lists anything left for you to delete (on DigitalOcean, Linode and Vultr, vibecarbon also sweeps the project's leftovers itself). The state itself can't be read again, so to start over:

1. Run `vibecarbon backup <env>` for each environment you deployed with the old passphrase, to keep a copy of its database. Destroy removes the servers, and the database with them.
2. Delete the `stateEncryption` entry from `.vibecarbon.json`.
3. Run `vibecarbon destroy <env>` for each of those environments. It removes the servers. If it says it kept the stack's record (the passphrase it just made is new to this clone), commit `.vibecarbon.json` and run it once more: the new fingerprint is now the project's, so that run removes the unreadable record. Outside a git checkout, skip the commit.
4. Run `vibecarbon deploy <env>` again. vibecarbon makes a new passphrase the first time it needs one.

### Network security

- **Firewall defaults**: 22 (SSH) and 6443 (K8s API) locked to `operatorCidrs`. 80 (HTTP → HTTPS) and 443 (HTTPS) open to the internet.
- **NetworkPolicies** (K8s): default-deny, explicit service-to-service allowlists, DB reachable only from authorised services, egress restricted to HTTPS.
- **TLS**: Let's Encrypt certificates, auto-renewed 30 days before expiry.

### Kubernetes nodes and AppArmor

Ubuntu 26.04 turns on `kernel.apparmor_restrict_unprivileged_unconfined`. On its newer kernels, that setting gives every k3s container a longer AppArmor label than the one containerd's profile names in its own signal rule, so the processes inside a container can no longer signal each other and the database never starts (containerd/containerd#14485). Every Kubernetes node vibecarbon creates turns that one setting off before it installs k3s, in `/etc/sysctl.d/99-vibecarbon-container-signals.conf`.

- Containers stay confined by containerd's profile.
- The user-namespace restriction (`kernel.apparmor_restrict_unprivileged_userns`) stays on.
- What you give up is Ubuntu's limit on unprivileged local users switching AppArmor profiles. Only root logs in to these nodes.
- Compose servers keep Ubuntu's default: Docker's runtime keeps the plain label.

vibecarbon drops the setting once k3s ships containerd's fix.

A cluster an earlier vibecarbon made does not have the setting. Its nodes keep working until one boots a newer kernel, for example after a resize or a provider reboot. Run this as root on each node to add it (nodes the cluster autoscaler adds after your next deploy get it on their own):

```sh
printf 'kernel.apparmor_restrict_unprivileged_unconfined = 0\n' > /etc/sysctl.d/99-vibecarbon-container-signals.conf
sysctl -w kernel.apparmor_restrict_unprivileged_unconfined=0
```

### Security updates and restarts

Your environment's servers keep themselves patched, but only up to a point. Some fixes, mostly kernel updates, take effect only after a restart. vibecarbon never restarts a server on its own, so the restart happens when you choose, and it tells you when one is due.

**What installs by itself, every day.** Every server runs Ubuntu's unattended-upgrades, which installs Ubuntu's security updates from Ubuntu's own sources. It never restarts anything.

**What waits for `vibecarbon update <env>`.**

- Restarts. When an update needs one, Ubuntu leaves a marker (`/var/run/reboot-required`, with the package names in `/var/run/reboot-required.pkgs`) and nothing more happens until you act.
- Docker Engine on Docker Compose servers. Docker comes from Docker's own package repository, which the daily job does not read, and updating it restarts every container. The deploy's server cloud-init installs it, and `update` upgrades those same packages, only when you run it.
- Kubernetes nodes run k3s's own container runtime, which `deploy` manages, so `update` leaves it alone.

`update` shows its plan first: each server in the order it will go, whether it restarts, and how long people using your app should expect it to be offline. It changes nothing until you confirm (`-y` confirms for you). It installs the security updates on every server at once, then goes one server at a time, standby side first, for Docker and the restarts. A failed install stops the run before anything restarts, and a failed step after that stops it at that server. See the `update` section of the CLI docs for the plan and the downtime for each mode.

**Why nothing restarts on its own.** A restart takes the app offline for 60 to 180 seconds when it is the single server on Docker Compose, and for 60 to 240 seconds when it is the master on Kubernetes, since k3s and the pods on it have to start again. Requests that need the database fail for as long while the database node restarts. A Kubernetes worker is drained first, so restarting one causes no outage. A Docker-only update takes 30 to 60 seconds. You should pick that moment, not a timer. If a package you did not expect asks for a restart during a run, `update` asks first. With `-y` it does not restart that server, and tells you to run `update` again.

**Where a due restart shows up.**

1. `vibecarbon status` prints a line naming the servers and the main package, with the `vibecarbon update <env>` command to run. A Kubernetes node that has not reported yet shows as "not reporting yet", never as current.
2. The app shows a notice on its admin pages, visible only to super admins.
3. When the app's email is set up (`SMTP_*` in `.env`), every super admin gets one email when a restart first becomes due, then a reminder every 7 days while it stays due. The check runs once a day at 09:00 UTC, on one app replica at a time (a Postgres advisory lock), and skips on a standby database and when email is not configured. Each super admin gets their own message.

The notice and the email go away once the servers have restarted.

**How the app learns this, with no new access.** A small reporter on each server (see [Host reporter](technical.md#host-reporter) in the technical guide) publishes whether a restart is due. The app reads it through one narrow door per mode:

- Docker Compose: one directory, `/run/vibecarbon-host`, mounted into the app read-only at `/host-status`. The app reads one small file there (at most 16 KiB). It gets no Docker socket access beyond what it already had, and no other host path.
- Kubernetes: a node annotation (`vibecarbon.dev/host-state`) and a read-only ClusterRole that lets the app `list` nodes, and nothing else. The reporter writes the annotation with the node's own kubelet credential, which Kubernetes lets annotate only that one Node. The app's service account cannot change a node.

The reader treats what it finds as untrusted. A node's credential can rewrite its own annotation, so both the CLI and the app accept only a strict format: package names and host names limited to safe characters, at most 20 packages, and a size cap. Anything else counts as "not reporting".

### Database connections

The app is the database's only client on the public path. Each app replica
connects to Postgres **directly** on `db:5432` over the private network with
its own `pg` pool (`max: 10`, `carbon/src/server/db/client.ts`), with a 5 s
checkout timeout so an unreachable database fails `/api/health/ready`
promptly, and server-side statement and idle-transaction timeouts so a stuck
request cannot hold a connection indefinitely.

**Connection budget.** `db` runs with an explicit `max_connections=200`
(`carbon/docker-compose.yml`, `carbon/k8s/base/db/statefulset.yaml`): ten per
app replica, plus replication, the WAL-G backup, any add-on that logs in to
the database when installed, and `superuser_reserved`, with plenty of room
for scale-ups.

**Add-ons connect as their own role, with their own password.** Whoever can
use an add-on that logs in to the database (a query editor, a workflow) drives
that connection, so each add-on connects as its own role with its own
password (generated by `vibecarbon add`), never as `postgres` and never
with the superuser's password. That second half matters as much as the
first: the db accepts password logins for any role from the compose network
(the app itself logs in as `app_service` over it), so an add-on that shared the
superuser's password would hand anyone who obtained it (an RCE in the add-on
container, which carries it in its env) a superuser login, `COPY ... TO
PROGRAM`, a shell in the db container and the backup bucket's keys.

Each add-on's init script (`volumes/db/<add-on>-init.sh`) runs at the
volume's first boot, and again on every `vibecarbon up` in local development
(a server never reruns it). It grants the role only what the add-on needs,
never superuser. A role that bypasses row-level security sees every business
row, including tables a later migration adds (default privileges), and one
that can write reaches tables that steer security, such as `app_settings`
(`mfa_enabled`) and `memberships.role`, so treat whatever drives it as
trusted code.

No add-on role can touch a server-only table: any public table with row-level
security on and no policies (the Better Auth tables `"user"`, `session`,
`account`, `verification` and `two_factor`, and `failed_login_attempts`),
because bypassing RLS would otherwise read straight through it.
`app.revoke_server_only_tables()` (`0002_baseline_post.sql`) derives that set
from the catalog and revokes it from every role but superusers and the
owner. The migration runner calls it after every run (every app start and
deploy), and the init scripts call it in the same transaction as their
grants, so the order they run in does not matter, and a no-policy table a
later migration adds is covered with nothing to write. Proven against a real
database by `carbon/tests/db/addon-init-grants.test.ts` and
`carbon/tests/db/server-only-tables.test.ts`.

**No public database port.** No firewall rule in any mode or provider opens
5432 or 6543 to the internet or to the operator CIDRs; `deploy` and `access`
remove any such rule an older deploy left behind. To run SQL, a migration
check or a BI query by hand, use `vibecarbon shell` (SSH to the server, then
`psql` inside the db container). The compose-ha replication port (5433)
travels only over the WireGuard tunnel between the two servers.

**Loopback trust inside the db container.** The db image keeps the official
Postgres `pg_hba.conf`: the local socket and `127.0.0.1`/`::1` are `trust`,
every other address needs `scram-sha-256`. Anything already running inside
the db container (on k8s, the db pod, which runs nothing else) is superuser
without a password; nothing outside it is. pg_cron, the WAL archive script
and the CLI's `sh vc-compose exec db` / `kubectl exec statefulset/db` paths
(backups, audits, HA probes, restore) depend on it. Treat a shell in the db
container as database superuser, and never add a sidecar to the db pod.
Details and what tightening it would take: `docker/postgres-walg/README.md`.

### Incident response

**Suspected credential compromise**:
1. Revoke the credential immediately.
2. Rotate the affected secret (see procedures above).
3. Review access logs for unauthorised activity.

**Database breach**:
1. Rotate `DB_PASSWORD`.
2. Block external DB access if exposed.
3. Review `pg_stat_activity` and PostgreSQL logs.
4. Restore from backup if data was tampered with.
5. Notify affected users per legal requirements.

**Session secret exposure**:
- `BETTER_AUTH_SECRET`: rotate it (signs everyone out, see above). Audit the app log and the `session` table for sessions you did not expect.

### Pre-deployment checklist

- [ ] All secrets generated with cryptographically secure random (`crypto.randomBytes`).
- [ ] No secrets committed to git (`git log -p -- '.env*'` returns nothing).
- [ ] `.env.local` has mode 0600.
- [ ] Production secrets differ from development secrets.
- [ ] SSH and K8s API access restricted to known CIDRs.
- [ ] `pnpm lint` passes (shell-safety guard + biome).

### Post-deployment checklist

- [ ] HTTPS certificate valid.
- [ ] Rate limiting enabled.
- [ ] NetworkPolicies applied (K8s).
- [ ] Firewall rules verified.
- [ ] Admin dashboard reachable only over HTTPS.

### Quarterly review checklist

- [ ] Rotate infrastructure secrets.
- [ ] Audit super-admin user list.
- [ ] Check certificate expiration dates.
- [ ] Review access logs for anomalies.
- [ ] Update dependencies for security patches.

---

## Part 3: Application security controls (generated app)

### MFA assurance-level gating (aal2)

Destructive and financial API endpoints in the generated app require an `aal2`
(MFA-validated) session when MFA is enabled application-wide:

- `DELETE /api/v1/me`: account deletion
- `DELETE /api/v1/organizations/:orgId`: organization deletion
- `PATCH /api/v1/organizations/:orgId/members/:userId`: only when promoting a
  member to `OWNER` (ownership transfer)
- `POST /api/v1/billing/checkout`, `/portal`, `/setup`

**Inert by default.** The gate activates only when `app_settings.mfa_enabled` is
`{ "enabled": true }` (seeded to `false`). While MFA is globally disabled the
gate is a no-op, so existing deployments are unaffected until an operator turns
MFA on.

**Client contract.** An `aal1` request to a gated endpoint receives:

```
403 { "error": "mfa_required", "current_aal": "aal1", "aal_required": "aal2" }
```

The body also carries `mfa_enrolled`. With an authenticator, the client
verifies a code from the same session (`POST /api/auth/two-factor/verify-totp`
or `/verify-backup-code`) and retries; without one, it enrolls first
(`POST /api/auth/two-factor/enable`). `apiFetch` in `src/client/lib/api.ts`
does this for every call: it asks the user for a code, or sends them to
enroll, then retries once. aal2 is a property of the session
(`session.twoFactorVerified`), read from the database on every request.
An impersonation session gets `403 impersonation_not_allowed` instead.

**Fail-open.** The global flag is read through `adminDb` and cached
for 60s. If the read fails, the gate falls back to the last-known value (or
inert) and logs a warning. Because this control is opt-in and defaults off,
failing open only restores pre-feature behavior, and a held `aal2` session is
always honored regardless. Flipping the toggle takes up to 60s to take effect.

**How a session reaches aal2, and why each rule exists.**

A session is aal2 when `session.twoFactorVerified` is true, and the ONLY
writer of that column is the after hook in `assurance.ts`: a successful TOTP or
backup-code verification marks the session it was verified for, and only
when the user really has an enrolled factor afterwards (a confirmed
`two_factor` row and `twoFactorEnabled`). The field is `input: false`
(`auth/index.ts`), so no client body can set it, and every new session
starts at false (Better Auth re-applies the field default on each
createSession, so even the sessions that enable/disable re-issue drop
back to aal1).

Which session the verification is "for":
- finishing a password sign-in that owed a second factor, or confirming
  the first code of a new enrollment: Better Auth creates a NEW session
  (`ctx.context.newSession`); that one is marked.
- step-up: a request that already has a session (magic link, social, a
  trusted device, or a password session from before the user enrolled)
  verifies a code; Better Auth keeps the CURRENT session
  (`ctx.context.session`); that one is marked. This is how a user who
  signed in without the second factor reaches aal2 without signing out.

A backup code is not a way to confirm an enrollment: Better Auth's
verify-backup-code does not check that the factor was confirmed, so it
is refused here while the factor is unconfirmed (enable, then skipping
the authenticator code, must not yield aal2).

Marking also rewrites the session-cache cookie, so the browser's own
get-session answer (cookie cached up to 60 s) shows aal2 at once. The API
session middleware never reads that cache anyway.

Step-up guessing: Better Auth counts failed codes toward its per-account
lock only on the sign-in path. A step-up attempt from an aal1 session would
be bounded only by the per-IP rate limit, so each step-up attempt first
reserves one unit of the same budget (`failed_verification_count`,
`locked_until`) in ONE atomic UPDATE: 10 attempts without a success lock
the factor for 15 minutes, across sign-in and step-up, and concurrent
attempts cannot slip past the cap. A success resets the count.

Enrolling and managing a factor:
- reading the TOTP URI, regenerating backup codes, disabling 2FA, and
  enabling it again while a confirmed factor exists all need a session
  that proved that factor. Otherwise an aal1 session (a magic link from a
  read mailbox, say) could read the secret and mint aal2 for itself, or
  swap or remove the factor.
- on an account with no password (social or magic link only,
  `allowPasswordless`) and no confirmed factor, every enrollment step
  (enable, read the URI, regenerate backup codes, confirm the first code)
  needs a session signed in within the last 10 minutes: there is no
  password to ask for, so recency stands in for it, and a stolen
  long-lived cookie cannot enroll or finish enrolling the thief's
  authenticator. A password account gives its password (Better Auth
  checks it). Disabling 2FA with nothing confirmed is refused (it would
  only re-issue the session with a fresh createdAt).
- code attempts from a session on an unconfirmed factor share the same
  atomic budget as step-up.
- a session cookie whose session is gone gets 401 from every gated path,
  never Better Auth's 60 s cookie-cache fallback.
- the password (credential account) cannot be unlinked: that would make a
  password account passwordless, and so enrollable without the password.
- an impersonation session may not touch two-factor at all.

Better Auth's admin endpoints (/admin/*) need aal2 while MFA is globally
on, the same rule `requireAal2` applies to the app's own routes.
stop-impersonating is exempt: an impersonation session is always aal1 and
must be able to end itself. Server-side calls with no request headers
(the startup admin bootstrap) carry no session and are not gated.

Magic link onto an unverified account: before the link is used, any second
factor enrolled on that account is removed, and an expired cleanup lock
that would make Better Auth skip its own cleanup is cleared
(`auth/account-linking.ts`, `dropUnprovenSecondFactor`). A failure there
refuses the link without using it up, so the owner's retry redoes the
cleanup.

Implementation: `carbon/src/server/middleware/requireAal2.ts`,
`carbon/src/server/lib/mfa-settings.ts`, `carbon/src/server/auth/assurance.ts`.

---

## Reference

- Shell-safety guard source: `scripts/check-shell-safety.js`.
- Escape helpers: `src/lib/shell.js`.
- SSH / kubectl helpers: `src/lib/ssh.js` and `src/lib/command.js`.
- Regression tests: `tests/unit/security/`.
- MFA aal2 gating (app-side tests): `carbon/tests/integration/server/{middleware/require-aal2,routes/billing-aal2,routes/v1-aal2}.test.ts`.
