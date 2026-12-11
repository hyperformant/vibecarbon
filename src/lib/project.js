/**
 * Project detection and manifest management utilities
 * Shared across CLI commands (add.js, s3.js, deploy.js, etc.)
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand, writeSecretFile } from './command.js';
import { readProjectConfigFile } from './config.js';
import { operatorSecretKeys } from './config-registry.js';
import { formatDotenvLine, parseDotenv, readEnvFiles } from './dotenv.js';

// ============================================================================
// PACKAGE MANAGER DETECTION
// ============================================================================

/** Lock files in probe order, each with the package manager that writes it. */
const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];

/**
 * Which of `files` git tracks in `cwd`. Empty outside a git tree, without
 * git, or on any failure: the caller then falls back to probe order.
 * @param {string} cwd
 * @param {string[]} files
 * @returns {Set<string>}
 */
function trackedByGit(cwd, files) {
  if (!existsSync(join(cwd, '.git'))) return new Set();
  try {
    const out = runCommand(['git', 'ls-files', '--', ...files], {
      cwd,
      silent: true,
      // An inherited GIT_DIR would answer for the host repo. See gitSafeEnv.
      cleanEnv: true,
    });
    return new Set(String(out).split('\n').filter(Boolean));
  } catch {
    return new Set();
  }
}

/**
 * Detect the package manager used by a project: its lock file, then the
 * package.json `packageManager` field, then npm.
 *
 * A project holding lock files of two managers uses the one git tracks. The
 * other is what a stray `pnpm <script>` or `npm install` left behind, and
 * following it would run every dev script with the wrong tool. With no such
 * answer (no git, both tracked, neither tracked) probe order decides.
 * Why: docs/decisions/2026-12-08-the-lock-file-git-tracks-names-the-package-manager.md
 *
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 * @returns {'npm'|'pnpm'|'bun'}
 */
export function detectPackageManager(cwd = process.cwd()) {
  const present = LOCKFILES.filter(([file]) => existsSync(join(cwd, file)));
  if (new Set(present.map(([, pm]) => pm)).size > 1) {
    const tracked = trackedByGit(
      cwd,
      present.map(([file]) => file),
    );
    const owners = new Set(present.filter(([file]) => tracked.has(file)).map(([, pm]) => pm));
    if (owners.size === 1) return /** @type {'npm'|'pnpm'|'bun'} */ ([...owners][0]);
  }
  if (present.length > 0) return /** @type {'npm'|'pnpm'|'bun'} */ (present[0][1]);

  const pkgPath = join(cwd, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
      if (pkg.packageManager) {
        const pm = pkg.packageManager.split('@')[0];
        if (['npm', 'pnpm', 'bun'].includes(pm)) return pm;
      }
    } catch {
      // Ignore parse errors
    }
  }

  // npm is the template default and ships with Node, so it is the only safe
  // fallback when a project carries no lockfile and no explicit pin.
  return 'npm';
}

// ============================================================================
// MANIFEST MANAGEMENT (.carbon8.json services tracking)
// ============================================================================

/**
 * Load the project manifest (.carbon8.json)
 * This tracks which services have been added to the project
 *
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 * @returns {object} - Manifest object with its services
 */
export function loadManifest(cwd = process.cwd()) {
  return readProjectConfigFile(cwd) ?? { services: {} };
}

// ============================================================================
// ENVIRONMENT FILE MANAGEMENT
// ============================================================================

// The one dotenv reader for the whole codebase lives in dotenv.js (Node's
// util.parseEnv); import parseDotenv from there, not from here.

/**
 * Load environment variables from .env.local
 *
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 * @returns {object} - Key-value object of environment variables
 */
export function loadEnvVariables(cwd = process.cwd()) {
  const envPath = join(cwd, '.env.local');
  if (!existsSync(envPath)) return {};
  return parseDotenv(readFileSync(envPath, 'utf-8'));
}

/**
 * The project's `.env` as text, or null when there is none. `.env` is what
 * ships, in every mode: compose's bundle sends it as the server's baseline
 * (deploy/bundle.js) and a k8s deploy fills the cluster's Secrets from it
 * (readShippedEnv). `.env.local` is this machine, local dev and the
 * operator's own credentials, and no deploy takes an app key or an infra
 * password from it. One read for both modes, so they cannot drift apart
 * again: until 2026-12-02 k8s read `.env.local`.
 *
 * @param {string} [cwd] - project directory (defaults to process.cwd())
 * @returns {string | null}
 */
export function readShippedEnvText(cwd = process.cwd()) {
  const envPath = join(cwd, '.env');
  return existsSync(envPath) ? readFileSync(envPath, 'utf-8') : null;
}

/**
 * readShippedEnvText, parsed: the values a deploy ships, or null when the
 * project has no `.env`.
 *
 * @param {string} [cwd] - project directory (defaults to process.cwd())
 * @returns {Record<string, string> | null}
 */
export function readShippedEnv(cwd = process.cwd()) {
  const text = readShippedEnvText(cwd);
  return text === null ? null : parseDotenv(text);
}

/**
 * The project's `.env` with `.env.local` layered over it — the same
 * precedence the running app sees — as a plain key/value bag. This is
 * `readEnvFiles` from dotenv.js (the one dotenv reader) over the SAME files
 * `findEnvDrift` below compares, not a new parser. A missing file
 * contributes nothing; a line the parser can't read is skipped (parseDotenv
 * never throws).
 *
 * Callers use it to CHECK stored values, never to print them: `status`'s
 * configure-family pass and, via `operatorCheckEnvs` (deploy/preflight.js),
 * the file-aware operator checks in Gate 1, the orchestrator gate and
 * `status`'s base/deployed passes — `where: '.env'` keys like ACME_CA_SERVER
 * live only here (bootstrapOperatorEnv never folds runtime-config into
 * process.env), so a shell-only check could never see the copy that ships.
 *
 * @param {string} [cwd] - project directory (defaults to process.cwd())
 * @returns {Record<string, string>}
 */
export function readProjectEnvFiles(cwd = process.cwd()) {
  return readEnvFiles(cwd);
}

/**
 * Every per-environment app storage key name in `.env.local` starts with
 * this (deploy/app-storage-credential.js, security plan R9). Declared here so
 * the drift check can skip them without importing the deploy module.
 */
export const APP_STORAGE_SECRET_PREFIX = 'VC_APP_S3_';

/**
 * Find runtime env keys set in `.env.local` but empty or absent in `.env`.
 * Deploy ships `.env` (renderBundle); `.env.local` never leaves the machine, so
 * such a key deploys blank and the feature fails only when used. Operator
 * secrets are excluded (`.env.local`-only by design), and a key set in both
 * with different values is a local override, not drift.
 *
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 * @returns {string[]} - Sorted key names, empty when there is no drift
 */
export function findEnvDrift(cwd = process.cwd()) {
  const localPath = join(cwd, '.env.local');
  if (!existsSync(localPath)) return [];
  const local = parseDotenv(readFileSync(localPath, 'utf-8'));
  const base = readShippedEnv(cwd) ?? {};
  const operator = new Set(operatorSecretKeys());
  return Object.keys(local)
    .filter((key) => {
      if (operator.has(key)) return false;
      // Per-environment app storage keys live only in .env.local by design:
      // deploy hands them to that env's app alone.
      if (key.startsWith(APP_STORAGE_SECRET_PREFIX)) return false;
      if (!local[key] || local[key].trim() === '') return false;
      const baseVal = base[key];
      return baseVal === undefined || baseVal.trim() === '';
    })
    .sort();
}

/**
 * Keys the shipped compose stack refuses to start without, for projects whose
 * `docker-compose.prod.yml` cannot be read. Mirrors the `${KEY:?…}` markers
 * in carbon/docker-compose.prod.yml; the live file is authoritative when
 * present (see findMissingRequiredEnv).
 */
export const COMPOSE_REQUIRED_ENV_FALLBACK = Object.freeze([
  'ADMIN_EMAIL',
  'ADMIN_PASSWORD',
  'APP_DB_PASSWORD',
  'BETTER_AUTH_SECRET',
  'POSTGRES_PASSWORD',
]);

/**
 * Required by the compose file, but written into the server's .env by the
 * deploy bundle whatever the project's .env says (deploy/bundle.js), so a
 * project .env without them is no reason to stop a deploy.
 */
const COMPOSE_ENV_SET_BY_DEPLOY = new Set(['DOCKER_SOCKET_PROXY_IMAGE', 'TRAEFIK_IMAGE']);

/**
 * Keys a deploy needs from `.env` whatever its mode, beside compose's own
 * `${KEY:?}` markers: the ones the shipped k8s manifests read from the app
 * or the infra Secret by name with no `optional: true` (APP_DB_PASSWORD,
 * DB_PASSWORD, REDIS_PASSWORD; pinned against carbon/k8s/base by
 * tests/unit/deploy/env-required-preflight.test.ts), BETTER_AUTH_SECRET (the
 * app does not run without it) and REPL_PASSWORD (HA replication; the HA
 * deploy's own check runs after the primary cluster's apply). A k8s deploy
 * applies its Secrets whole (deploy/k8s/secret-apply.js), so a `.env` that
 * lacks one would take it off a live cluster. `create` writes every one of
 * them for every project, so the list has no mode.
 */
export const DEPLOY_REQUIRED_ENV = Object.freeze([
  'APP_DB_PASSWORD',
  'BETTER_AUTH_SECRET',
  'DB_PASSWORD',
  'REDIS_PASSWORD',
  'REPL_PASSWORD',
]);

/**
 * The keys a deploy needs that are empty or absent in `.env`, the file every
 * mode ships: the `${KEY:?message}` markers of `docker-compose.prod.yml`, read
 * from the file so preflight and compose agree, plus DEPLOY_REQUIRED_ENV.
 * Read by deploy.js's preflight, before anything is provisioned, and by
 * loadShippedEnv (deploy/k8s/k3s.js), which every k8s Secret apply goes
 * through. A hard stop, not a warning like findEnvDrift.
 * Why: docs/decisions/2026-09-15-fixes-from-a-production-move.md
 *
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 * @returns {string[]} - Sorted key names, empty when the deploy can go on
 */
export function findMissingRequiredEnv(cwd = process.cwd()) {
  const composePath = join(cwd, 'docker-compose.prod.yml');
  const required = new Set(DEPLOY_REQUIRED_ENV);
  if (existsSync(composePath)) {
    const compose = readFileSync(composePath, 'utf-8');
    for (const m of compose.matchAll(/\$\{([A-Z][A-Z0-9_]*):\?/g)) {
      if (!COMPOSE_ENV_SET_BY_DEPLOY.has(m[1])) required.add(m[1]);
    }
  } else {
    for (const key of COMPOSE_REQUIRED_ENV_FALLBACK) required.add(key);
  }
  const base = readShippedEnv(cwd) ?? {};
  return [...required]
    .filter((key) => {
      const val = base[key];
      return val === undefined || val.trim() === '';
    })
    .sort();
}

/**
 * Append a section of environment variables to .env.local and .env
 *
 * @param {string} sectionName - Name for the section header (e.g., 'N8N', 'S3 STORAGE')
 * @param {object} envVars - Key-value pairs to add
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 */
export function appendToEnv(sectionName, envVars, cwd = process.cwd()) {
  const envFiles = ['.env.local', '.env'];
  for (const filename of envFiles) {
    const envPath = join(cwd, filename);
    if (!existsSync(envPath)) continue;
    const content = readFileSync(envPath, 'utf-8');
    const sectionHeader = `# ${sectionName.toUpperCase()}`;
    if (content.includes(sectionHeader)) continue;
    const body = Object.entries(envVars)
      .map(([k, v]) => formatDotenvLine(k, v))
      .join('\n');
    const newSection = `\n\n# =============================================================================\n# ${sectionName.toUpperCase()}\n# =============================================================================\n\n${body}\n`;
    writeFileSync(envPath, content.trimEnd() + newSection);
  }
}

/**
 * Set or update a single environment variable in .env.local and .env
 *
 * @param {string} key - Variable name
 * @param {string} value - Variable value
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 * @param {{localOnly?: boolean}} [opts] - `localOnly: true` writes ONLY
 *   `.env.local`, skipping `.env` entirely. Used for operator-secret
 *   credentials (see config-registry.js's 'operator-secret' class): `.env`
 *   is the server-bundle baseline (bundle.js), so a value written there
 *   would ship to every deployed server. Default behavior (both files) is
 *   unchanged for every other caller. `.env.local` is gitignored, so a
 *   fresh clone never has one — `localOnly` CREATES it (owner-only 0o600,
 *   via writeSecretFile — this file holds provider tokens) rather than
 *   silently skipping, which used to make every save path a no-op on a
 *   fresh checkout while still reporting success. The non-localOnly `.env`
 *   half keeps the skip-if-missing behavior: that file is the server-bundle
 *   baseline the template ships with, never something this function should
 *   originate.
 */
export function setEnvVar(key, value, cwd = process.cwd(), { localOnly = false } = {}) {
  // Encode first: an unrepresentable value must not touch either file.
  const replacement = formatDotenvLine(key, value);
  const envFiles = localOnly ? ['.env.local'] : ['.env.local', '.env'];
  for (const filename of envFiles) {
    const envPath = join(cwd, filename);
    if (!existsSync(envPath)) {
      if (localOnly && filename === '.env.local') {
        writeSecretFile(envPath, '# Local-only environment overrides (not committed to git)\n');
      } else {
        continue;
      }
    }
    const content = readFileSync(envPath, 'utf-8');
    // In-place REWRITER, deliberately not parse-then-serialize: only the one
    // `KEY=` line changes, everything else (comments, blanks, order) stays
    // verbatim, and no value is read out of the file. Allow-listed by exact
    // path in tests/unit/lib/dotenv-dialect-census.test.ts.
    const regex = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=.*$`, 'm');
    if (regex.test(content)) {
      writeFileSync(
        envPath,
        content.replace(regex, () => replacement),
      );
    } else {
      writeFileSync(envPath, `${content.trimEnd()}\n${replacement}\n`);
    }
  }
}

// ============================================================================
// OPERATOR ENV BOOTSTRAP
// ============================================================================

// Provenance from the most recent bootstrapOperatorEnv() call: the
// operator-secret keys that were loaded from .env.local (as opposed to
// already present in the shell/CI env). Exposed as module state via
// getBootstrappedKeys() — see that function's doc for why.
let bootstrappedKeys = new Set();

/**
 * Fold operator-secret provider credentials (operatorSecretKeys()) from the
 * project's .env.local into process.env, once at CLI startup (src/cli.js), so
 * env-first credential reads pick them up.
 * - Allowlist only: app secrets never enter process.env this way, which keeps
 *   them out of everything this process spawns (ssh, pulumi, docker).
 * - Real env wins: a key already set is never overridden.
 * - A missing or malformed .env.local is fine (parseDotenv never throws).
 * - It never re-runs: code that prompts for one of these tokens sets
 *   process.env[KEY] itself.
 *
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 * @returns {Set<string>} - The operator-secret keys this call populated into
 *   process.env (provenance). Also readable via getBootstrappedKeys().
 */
export function bootstrapOperatorEnv(cwd = process.cwd()) {
  const populated = new Set();
  const fileVars = loadEnvVariables(cwd);
  for (const key of operatorSecretKeys()) {
    if (key in fileVars && !(key in process.env)) {
      process.env[key] = fileVars[key];
      populated.add(key);
    }
  }
  bootstrappedKeys = populated;
  return populated;
}

/**
 * The provenance Set from the most recent bootstrapOperatorEnv() call —
 * lets later code (namely `configure`) distinguish "the operator's shell
 * already had this token exported" from "we loaded it from the project's
 * .env.local just now", without threading the Set through every call site.
 * Empty before bootstrapOperatorEnv() has run.
 *
 * @returns {Set<string>}
 */
export function getBootstrappedKeys() {
  return bootstrappedKeys;
}

/**
 * Where a set of operator credentials already in process.env came from, for
 * the line that tells the operator which keys a command is using. Keys a
 * stale or another project's export supplied are the usual cause of "my keys
 * are right but S3 says no", so the line has to say which store to fix.
 *
 * `env-local` when bootstrapOperatorEnv loaded every key from the project's
 * .env.local, else `shell` (an export, a CI secret, a parent process).
 *
 * `label` names the variables for the shell case; `where` is the bare place,
 * for a line that already names the variable itself.
 *
 * @param {string[]} keys
 * @returns {{ source: 'env-local' | 'shell', label: string, where: string }}
 */
export function describeCredentialSource(keys) {
  if (keys.length > 0 && keys.every((k) => bootstrappedKeys.has(k))) {
    const where = "your project's .env.local";
    return { source: 'env-local', label: where, where };
  }
  return {
    source: 'shell',
    label: `your shell environment (${keys.join(', ')})`,
    where: 'your shell environment',
  };
}

// ============================================================================
// GIT ADD ALLOWLIST
// ============================================================================

/**
 * Allowlist of paths that carbon8 knows are safe to commit.
 * Used by deploy and configure in place of `git add .` to prevent leaking
 * `.carbon8/`, `.env.local`, or other untracked secrets.
 *
 * It covers every file `carbon8 create` commits, because configure makes a
 * project's first commit from it and pushes that to GitHub: a file missing
 * here is missing from the repository the build workflow runs in
 * (tests/integration/template/create.test.ts derives the check from a created
 * project). Three tracked files stay out on purpose: `.env.example` and
 * `.env.local.example`, so that no entry starts with `.env`, and
 * `.carbon8.json`, whose commit decides which state passphrase the project
 * trusts and is the operator's to make.
 */
const PROJECT_GIT_ADD_ALLOWLIST = [
  // Top-level config
  '.gitignore',
  '.dockerignore',
  '.nvmrc',
  '.github/',
  '.claude/',
  // The rules file the template ships, not all of .cursor/: an editor's local
  // config there (an MCP server list, say) can hold tokens.
  '.cursor/rules/',
  '.windsurfrules',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'package-lock.json',
  'bun.lock',
  'bun.lockb',
  'biome.json',
  'tsconfig.json',
  'tsconfig.server.json',
  'tsconfig.test.json',
  'vite.config.ts',
  'drizzle.config.ts',
  'vitest.config.ts',
  'components.json',
  // Docker
  'Dockerfile',
  'docker-entrypoint.sh',
  'docker-compose.yml',
  'docker-compose.prod.yml',
  'docker-compose.override.yml',
  'docker-compose.metabase.yml',
  'docker-compose.metabase.prod.yml',
  'docker-compose.metabase.override.yml',
  'docker-compose.n8n.yml',
  'docker-compose.n8n.prod.yml',
  'docker-compose.n8n.override.yml',
  'docker-compose.observability.yml',
  'docker-compose.observability.prod.yml',
  'docker-compose.observability.override.yml',
  // Source
  'src/',
  'tests/',
  'scripts/',
  'content/',
  'backup/',
  'ha/',
  'k8s/',
  'db/',
  'cloud-init/',
  'volumes/',
  // Docs and metadata
  'README.md',
  'LICENSE',
  'AGENTS.md',
  'CLAUDE.md',
  'DEVELOPMENT.md',
  'PRODUCTION.md',
  'TESTING.md',
  'CHANGELOG.md',
];

/**
 * Taken back out of whatever the allowlist names. The list holds whole
 * directories (src/, tests/, volumes/), and the project's .gitignore is not
 * enough to keep an env file inside one unstaged: it does not cover every
 * name (.env.e2e, .env.production), and it can be missing (deleted, or a
 * project created without git before create wrote it in that case too).
 * Matches at any depth.
 */
const PROJECT_GIT_ADD_EXCLUDES = [':(exclude,glob)**/.env*'];

/**
 * Build a `git add` argv limited to template-known paths that exist.
 * The first 3 tokens ('git', 'add', '--') are always included; the rest
 * are filtered by existsSync so missing optional paths don't error.
 *
 * If NO allowlisted path exists in cwd, the result is ['git', 'add', '--']
 * with no trailing paths — git will exit 0 with a "nothing added" message
 * on stderr. Callers pass silent:true + ignoreError:true to make this a no-op.
 *
 * It takes no extra paths on purpose: a caller that passed one file here
 * staged the whole allowlist with it. To stage named files alone, use
 * buildGitAddNamedArgv.
 *
 * @param {string} [cwd] - Working directory (defaults to process.cwd())
 * @returns {string[]} argv array safe to pass to runCommand
 */
export function buildGitAddArgv(cwd = process.cwd()) {
  const paths = PROJECT_GIT_ADD_ALLOWLIST.filter((p) => existsSync(join(cwd, p)));
  // Never with no path before it: git reads an exclusion on its own as
  // "everything but this", which would stage the whole project.
  if (paths.length === 0) return ['git', 'add', '--'];
  return ['git', 'add', '--', ...paths, ...PROJECT_GIT_ADD_EXCLUDES];
}

/**
 * Build a `git add` argv that stages only the files named, for a command that
 * wrote one file and means to stage that file alone. buildGitAddArgv is the
 * wrong tool there: it stages the whole allowlist, so every edit the operator
 * has in progress under src/, k8s/ or package.json lands in the index too.
 *
 * Names that do not exist are dropped, and the same `.env*` exclusion applies,
 * so a caller can never stage an env file through here, even by naming one.
 * With nothing left to stage the result is ['git', 'add', '--'], which git
 * treats as a no-op.
 *
 * @param {string} cwd - Working directory the names are relative to
 * @param {string[]} names - Paths to stage, relative to cwd
 * @returns {string[]} argv array safe to pass to runCommand
 */
export function buildGitAddNamedArgv(cwd, names) {
  const paths = names.filter((p) => existsSync(join(cwd, p)));
  // Never with no path before it: see buildGitAddArgv.
  if (paths.length === 0) return ['git', 'add', '--'];
  return ['git', 'add', '--', ...paths, ...PROJECT_GIT_ADD_EXCLUDES];
}

// ============================================================================
// GITIGNORE VALIDATION
// ============================================================================

/**
 * Check that a .gitignore file contains the required security patterns.
 * Returns an array of missing patterns (empty array on success).
 *
 * @param {string} gitignorePath - Absolute path to the .gitignore file
 * @returns {string[]} Array of missing patterns
 */
export function validateGitignore(gitignorePath) {
  let content;
  try {
    content = readFileSync(gitignorePath, 'utf-8');
  } catch {
    return ['.gitignore is missing'];
  }
  const lines = content
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  const required = [
    '.carbon8/',
    '.env',
    '.env.local',
    '.env.*.local',
    '*.pem',
    '*.key',
    '*.tfstate',
    '*.tfstate.*',
  ];
  return required.filter((r) => !lines.includes(r));
}
