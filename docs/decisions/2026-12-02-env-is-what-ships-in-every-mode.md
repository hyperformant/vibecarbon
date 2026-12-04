# 2026-12-02: `.env` is what ships, in every mode (#679)

A k8s deploy takes the app's keys and the infra passwords from the project's
`.env`, the file compose's bundle always shipped, through one read both modes
share (`readShippedEnv` / `readShippedEnvText`, `src/lib/project.js`). The
app and infra Secrets, Grafana's admin Secret, the issuer pick
(`ACME_CA_SERVER`), the k3s-apply gate's digest and the replication password
(both HA tiers) all moved from `.env.local`. `.env.local` is this machine:
local dev reads it and the operator's own credentials live there. A k8s
deploy no longer needs one, and `create` writes a header into each file that
says which is which.

**Why:** compose built the app's env from `.env` and k8s built it from
`.env.local`. Every command writes an app key to both, so the two agreed
until someone edited one by hand, and then one project deployed two values:
a test Stripe key pasted into `.env.local` for local dev went to a k8s
production and not to a compose one, and an edit to `.env` alone reached
compose and never k8s. The deploy's warning ("the deployed app will NOT see
them") described compose only and was false on k8s. compose-ha gave the
replication user the `.env.local` password and the db container the `.env`
one.

**Do not undo:**
- Do not read `.env.local` in a deploy for anything a server or a cluster
  receives. It holds provider tokens, the state passphrase and every other
  environment's storage key, and the rule that none of them ships rests on
  the file never being a deploy's source.
- Do not layer the two files (`.env.local` over `.env`) for what ships.
  That is the app's local dev order, and it sends every local override to
  production.
- A missing `.env`, or one that lacks a key the deploy needs, stops the
  deploy: in the preflight before anything is provisioned, and again in
  `loadShippedEnv`, the one door to the Secret apply. One list for every mode
  (`findMissingRequiredEnv`): compose's `${KEY:?}` markers plus
  `DEPLOY_REQUIRED_ENV` (`APP_DB_PASSWORD`, `BETTER_AUTH_SECRET`,
  `DB_PASSWORD`, `REPL_PASSWORD`), which `create` writes for every project.
  Do not turn either into a warning or an empty map: the Secrets are applied
  whole, so a key the file lacks leaves a live cluster, and without
  `DB_PASSWORD` the database does not come back from its next restart.
- `findEnvDrift` warns one way only and skips a key both files set
  differently. Under this rule that is right in every mode: the `.env.local`
  value is a local override.
- Operator credentials still come from the shell or `.env.local`
  (`readOperatorVar`, `bootstrapOperatorEnv`). None was ever read out of the
  map this change moved.

A k8s project that hand-edited a deployed value in `.env.local` only copies
that line to `.env`; the deploy's warning names the key.

**Guard:** `tests/unit/deploy/env-required-preflight.test.ts` (one list for
every mode, held to every required `secretKeyRef` of `carbon/k8s/base` that
comes from `.env`, and `create` writes each one),
`tests/unit/deploy/k8s-reads-shipped-env.test.ts` (`loadShippedEnv` refuses a
`.env` that lacks one; the two files held apart: an app key, an infra password, the issuer, the replication
password, the gate's digest; a project with no `.env.local`; a census that no
file under `src/lib/deploy/k8s/` opens `.env.local`),
`tests/unit/lib/shared-helper-consumers.test.ts` (one reader, both modes),
`tests/integration/cli/remove/remove.test.ts` (a created project renders the
same Secrets with `.env.local` deleted).
