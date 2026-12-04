# 2026-08-05: Spawned installs get no wrapper npm config

The npm, pnpm or bun that vibecarbon spawns in a generated project runs
without the lowercase `npm_*`, `pnpm_*`, `bun_*` and `yarn_*` variables a
package manager publishes into its children (`scrubPackageManagerEnv`,
`src/lib/package-manager-env.js`).

**Why:** a host's npm moved from 11.16.0 to 12.0.2 while `~/.npmrc` held
`allow-scripts=vibecarbon`. pnpm resolved it and injected
`npm_config_allow_scripts`. npm 11 only warned; npm 12 forbids the setting in
its env form for project installs and exits with EALLOWSCRIPTS. On that host,
with `~/.npmrc` unchanged, `npm ci --dry-run` exited 0 without the variable
and 1 with it. The file is innocent: the environment is the mechanism.

**Do not undo:** match by namespace, never by a list of bad names, which grows
one incident at a time. Keep uppercase names (`NPM_CONFIG_REGISTRY` is how
people and CI point npm at a private mirror). Never drop `PNPM_HOME`,
`BUN_INSTALL` or `COREPACK_*`: they locate the tool about to be spawned. Do
not edit the user's npmrc.

## Also recorded as "2026-08-05: Spawned package managers get no inherited config"

`cleanEnv` strips the whole package-manager run context (`npm_config_*`,
`npm_command`, `npm_execpath`, `npm_lifecycle_*`, `npm_package_*`,
`pnpm_config_*`) from what the CLI hands to the npm it spawns.

**Why:** a k8s-ha record run, reproduced offline. The host's npm went from
11.16.0 to 12.0.2 with `allow-scripts=vibecarbon` in `~/.npmrc`. pnpm resolved
it and injected `npm_config_allow_scripts`; npm 11 had only warned "Unknown env
config", but npm 12 refuses it in a project-scoped install (`EALLOWSCRIPTS`),
and `create` died in its lockfile pass.

**Do not undo:** do not replace the namespace strip with a list of known-bad
names. Any inherited setting can become the next npm release's error.

**Guard:** `tests/unit/lib/command.test.ts` ("cleanEnv package-manager
run-context stripping").
