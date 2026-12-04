/**
 * gitScrubbedEnv: the one env builder for every test-spawned git process.
 *
 * Git exports repo-targeting variables (GIT_DIR and friends) to every hook,
 * and the pre-push hook runs the suites. A test git call that inherits them
 * works on the real repo, not its `cwd` fixture. Only repo-targeting vars are
 * stripped: transport and safety vars (GIT_SSH_COMMAND, GIT_ASKPASS,
 * GIT_TERMINAL_PROMPT) are kept. `isolateConfig` also points the global and
 * system config at /dev/null, so a test's `-c user.*` flags are the only
 * identity git has. tests/unit/lib/shared-helper-consumers.test.ts pins the
 * consumers.
 * Why: docs/decisions/2026-07-30-test-git-processes-never-touch-the-real-repository.md
 */

/** Repo-resolution vars git exports to hooks (or that redirect repo/object
 * resolution); inheriting any of them makes a fixture git call operate on —
 * or read from — the real repo instead of `cwd`. The last two are not
 * wrong-repo WRITE hazards and don't reach a client-side pre-push hook, but
 * they are the direct companions of GIT_OBJECT_DIRECTORY /
 * GIT_QUARANTINE_PATH (alternate object stores, discovery ceiling) — kept
 * in the list so the set is coherent rather than leaving readers to guess
 * whether the omission was reasoned (PR #214 re-review). */
const REPO_TARGETING_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_QUARANTINE_PATH',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
];

export function gitScrubbedEnv(options: { isolateConfig?: boolean } = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const v of REPO_TARGETING_VARS) {
    delete env[v];
  }
  if (options.isolateConfig) {
    env.GIT_CONFIG_GLOBAL = '/dev/null';
    env.GIT_CONFIG_SYSTEM = '/dev/null';
  }
  return env;
}
