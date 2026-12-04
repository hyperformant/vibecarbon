# 2026-08-05: Spawned package managers get no inherited config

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
