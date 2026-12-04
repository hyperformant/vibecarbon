# 2026-12-02: State moved out of `.vibecarbon.json` into `.vibecarbon/state.json` (#675)

`.vibecarbon.json` now holds only project config and stays in git. Environments, destroyed environments, operator addresses and retired key ids live in the git-ignored `.vibecarbon/state.json`. One table in `src/lib/config.js` says which file owns each top-level key, and a key it does not list cannot be saved. The fields `version`, `lastAttempt`, `envName` and `retainedStateBucket` are gone. A project created before this change does not work with this CLI: its `.vibecarbon.json` still holds `version`, so the first save is refused. There is no migration; create a new project.

**Why:** every deploy rewrote the committed file, so it always showed as modified, and its history was a log of the operator's addresses and of each deploy. Safety journals were shared only if someone committed mid-incident, and a `git pull` or `git checkout` could replace them.

**Do not undo:** do not write a state key back into `.vibecarbon.json` or read either file by hand. `readProjectConfigFile` and `updateProjectConfig` return and take the merged object, and the config file is written before the state file so that a crash between the two leaves a state `destroy` can finish.

**Guard:** `tests/unit/config/project-key-census.test.ts`, `tests/unit/config/project-state-split.test.ts`, `tests/unit/lib/project-config-access-census.test.ts`.
