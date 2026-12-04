# 2026-11-18: Third pass: per-provider tests as tables, shared test harnesses, three fixes found under load

Per-provider test copies became tables over the provider registry, so a new
provider gets each case without an edit: guided-setup credentials
(`tests/unit/providers/guided-setup-credentials.test.ts`, Linode and Scaleway
had none), IaC dispatch and its laziness (`iac-dispatch.test.ts`; DigitalOcean
compose, Linode, Vultr and Scaleway had none), and the cases every orphan
sweep shares (`tests/unit/e2e/sweep-shared-cases.test.ts`). Repeated test
harnesses moved to `tests/_shared/` (`ast-walk.ts`, `e2e-db-seed.ts`,
`teardown-provider.ts`, `state-passphrase-stub.ts`) and
`tests/unit/helpers/deploy-to-plan.ts`. `scale.js` and the k8s-ha deploy use
`Promise.withResolvers()`; `vibecarbon status` builds its container rows in
one place (`src/lib/status/container-rows.js`).

Fixes:
- `destroy -purge` and the pasted-key fence no longer fall back to the Hetzner
  location `fsn1` for a record with no storage region: they use the
  provider's own storage region. `scale` refuses such a record and names the
  missing field. Only hand-edited records reach either.
- `redactCredentials` is linear. Its three patterns rescanned a long run from
  every position inside it (a 200,000-character word took about 14 s); output
  is unchanged (300,000-case differential fuzz).
- Both restore scripts keep their scratch files under `${TMPDIR:-/tmp}`. A
  fixed `/tmp` path let concurrent test runs on one host overwrite each
  other's recovery settings. Servers are unaffected: TMPDIR is unset in the
  db container.
- The role-file preflight test copies the four files the preflight reads,
  not the whole template (12.9 s to 0.65 s).
- DNS dispatch loads backends through literal `import()`s, so `pnpm unused`
  sees them, and tests read source through `readRepoFile`.

Template: creating an organization trims the name before validating; billing
return URLs follow `SITE_URL` in every environment; a Stripe subscription
fetch that fails after checkout is logged and answered 500 so Stripe
redelivers (a subscription Stripe says does not exist is logged and
acknowledged); the organization settings page renders every string through
`t()`.

**Do not undo:**
- A test that runs a shipped script on the host gives it its own TMPDIR (or
  lock file). A fixed `/tmp` path is shared by every test run on the machine.
- A provider table reads `PROVIDERS` from the registry; do not hand-list
  providers in it.
- `test.yml` pins the Pulumi CLI to the lockfile's SDK for its real-engine
  tests; `e2e-us-perf.yml` installs the latest CLI, as users do. Both are on
  purpose.

**Guard:** `tests/unit/lib/redact-credentials.test.ts` (four 200,000-character
inputs), the TMPDIR case in `tests/unit/walg/restore-script-states.test.ts`,
`dns-registration-census.test.ts`, and the rows in
`shared-helper-consumers.test.ts`.
