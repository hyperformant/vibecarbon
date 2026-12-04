/**
 * The git hooks `vibecarbon create` writes into a new project's .git/hooks.
 *
 * Both gate the project's own tools (lint, tests), which live in
 * node_modules, and `create` installs nothing (install is opt-in, and
 * `vibecarbon up` installs on first run). So each hook steps aside while
 * node_modules is absent and says, on one line ending with the command, how
 * to turn it on. vibecarbon's own commits
 * and pushes go through these hooks too (`configure cicd` commits the k8s/
 * tree and pushes it), so a hook that needed node_modules stopped the CLI on
 * a project made the default way (docs/decisions/2026-11-30-a-project-made-the-default-way-commits-and-pushes-through.md).
 *
 * The secret scan needs nothing installed, so it always runs.
 */

/** How the project's package manager runs a package.json script. */
function runScript(packageManager) {
  if (packageManager === 'pnpm') return 'pnpm';
  if (packageManager === 'bun') return 'bun run';
  return 'npm run';
}

/**
 * The pre-commit hook: lint (once node_modules exists), then the secret scan
 * over the staged files.
 *
 * @param {'npm'|'pnpm'|'bun'} packageManager
 * @returns {string}
 */
export function preCommitHook(packageManager) {
  return `#!/bin/sh
# Pre-commit hook installed by vibecarbon create.
# Edit freely, but please keep the secret-scan step: it's the first
# layer of defense against committing API keys, JWTs, private keys,
# etc. \`vibecarbon deploy\` will refuse to push if it finds them
# anyway, so removing this just delays the failure.
#
# Lint no-ops gracefully if node_modules isn't present yet, like the
# pre-push hook: a fresh \`vibecarbon create\` installs nothing, and
# vibecarbon's own commits (configure cicd) go through this hook.

set -e

# 1. Lint
if [ -d node_modules ]; then
  ${runScript(packageManager)} lint
else
  echo "pre-commit: lint skipped, this project has no node_modules yet. turn it on with ${packageManager} install"
fi

# 2. Secret scan over staged files. Skip if the script is missing
#    (e.g. the user wiped scripts/ during a refactor); the deploy gate
#    will still catch it.
if [ -f scripts/secret-scan.mjs ]; then
  staged=$(git diff --cached --name-only --diff-filter=ACMR)
  if [ -n "$staged" ]; then
    echo "$staged" | node scripts/secret-scan.mjs --stdin
  fi
fi
`;
}

/**
 * The pre-push hook: the project's `test:prepush` (lint + unit + component +
 * integration; integration mocks externals, so it needs no Docker).
 *
 * @param {'npm'|'pnpm'|'bun'} packageManager
 * @returns {string}
 */
export function prePushHook(packageManager) {
  return `#!/bin/sh
# Pre-push hook installed by vibecarbon create.
# Runs lint + unit + component + integration tests.
#
# No-ops gracefully if node_modules isn't present yet: a fresh
# \`vibecarbon create\` lands you on a commit that's pushable
# before you've run \`${packageManager} install\`. Once deps land the hook gates
# every subsequent push. Bypass at will with \`git push --no-verify\`.

set -e

if [ ! -d node_modules ]; then
  echo "pre-push: tests skipped, this project has no node_modules yet. turn them on with ${packageManager} install"
  exit 0
fi

${runScript(packageManager)} test:prepush
`;
}
