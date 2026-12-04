# 2026-12-02: An operator token in `.env` is kept off the server in every form the parser reads (#673)

`stripOperatorSecretLines` takes a provider token out of the project's `.env`
before the compose deploy echoes that file into the server's. It found a line
by `^KEY=`. The line filters and in-place rewriters now ask one function,
`dotenvLineKey` in `src/lib/dotenv.js`, which names the key a line assigns in
every form Node's parser, Docker Compose and Vite read: `KEY=`, `export KEY=`,
indented, a space before the `=`. Four callers use it: the strip, the bundle's
`COMPOSE_PROJECT_NAME` filter, the bundle's override merge and
`mergeRemoteDotenv`.

**Why:** the CLI never writes a provider token to `.env` (`setEnvVar`'s
`localOnly`), so a hand edit is the only way one gets there, and a hand edit
takes any form. `export HETZNER_API_TOKEN=...` or an indented line passed the
strip and was shipped to the server's `.env`, where a provider token has no
reader. An independent review of the bridge removal found it; it is older than
that branch. The two merges had the same narrow locator, with a milder result:
an override for `export FOO=old` was appended while the old line stayed, so the
file held the key twice and the last one won.

**Guard:** `tests/unit/deploy/bundle-operator-secret-strip.test.ts` writes every
key of `operatorSecretKeys()` in four forms and reads the staged `.env` back
with the parser: no operator key and no value remain. `tests/unit/lib/dotenv.test.ts`
holds `dotenvLineKey` to the parser on seven assignment forms and six lines
that assign nothing. `tests/unit/deploy/bundle-env-overrides.test.ts` holds one
line per overridden key.
