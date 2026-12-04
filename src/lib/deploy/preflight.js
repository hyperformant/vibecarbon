import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkDependency, runCommand } from '../command.js';
import { checkOperatorConfig } from '../operator-env.js';
import { readProjectEnvFiles } from '../project.js';
import {
  compareVersions,
  judgeVersion,
  rowFor,
  tooOldMessage,
  unreadableMessage,
} from '../runtime-floors.js';
import { isK8sTier } from './tier-registry.js';

/**
 * The Pulumi release that taught the DIY S3 backend to accept
 * `request_checksum_calculation` in the backend URL. The number and its source
 * live in the floors table.
 *
 * Below this, a provider that PINS a checksum mode hands Pulumi a URL it does
 * not understand and every state operation dies at the very first one:
 *
 *   error: unable to open bucket s3://…?…&request_checksum_calculation=when_supported:
 *          unknown query parameter "request_checksum_calculation"
 *
 * That message names neither Pulumi nor a version, and it surfaces from
 * `pulumi stack select` before a single line of provider code runs — so the
 * operator sees a bucket error and goes looking at their object storage
 * credentials.
 */
export const PULUMI_MIN_VERSION_FOR_BACKEND_CHECKSUM = rowFor('pulumi-backend-checksum').min;

/**
 * Read the installed Pulumi CLI version as `major.minor.patch`, or null when
 * it cannot be determined. Never throws: an unreadable version must not be a
 * deploy blocker — the guard below simply declines to assert.
 *
 * @param {{ run?: typeof runCommand }} [deps]
 * @returns {string|null}
 */
export function readPulumiVersion({ run = runCommand } = {}) {
  try {
    const out = run(['pulumi', 'version'], { silent: true });
    const text = typeof out === 'string' ? out : (out?.stdout ?? '');
    const m = /v?(\d+)\.(\d+)\.(\d+)/.exec(text);
    return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
  } catch {
    return null;
  }
}

/**
 * Refuse a deploy from a laptop whose OpenSSH is under the floor; warn and
 * continue on one it cannot read. Only a version it read and knows is too old
 * stops anyone.
 *
 * @param {string | null} raw - what `ssh -V` printed
 * @param {(message: string) => void} warn
 * @throws when the client is under the floor
 */
function assertOpenSshFloor(raw, warn) {
  const { verdict, found, floor } = judgeVersion('openssh', 'laptop', raw);
  if (verdict === 'unreadable') warn(unreadableMessage({ tool: 'openssh', raw }));
  if (verdict !== 'too-old' || !found || !floor) return;
  throw new Error(
    tooOldMessage({
      tool: 'openssh',
      found,
      floor,
      fix: 'Update OpenSSH (`sudo apt install openssh-client` on Debian and Ubuntu, `brew install openssh` on macOS), then deploy again.',
    }),
  );
}

/**
 * Refuse to start a deploy whose provider pins a state-backend checksum mode
 * on a Pulumi too old to parse it.
 *
 * Only fires for providers that actually pin one (today: Scaleway). Silence
 * from a provider means "Pulumi's default is fine here", and those deploys
 * are unaffected by the CLI's age — so this must not become a blanket
 * minimum-version gate. An unreadable version is not an error either: better
 * to let the deploy proceed and fail with Pulumi's own message than to block
 * on a version probe that could not run.
 *
 * @param {{ STATE_BACKEND_CHECKSUM_CALCULATION?: string }|null} ProviderClass
 * @param {string|null} installed - `major.minor.patch`, or null if unknown
 * @throws when the provider pins a mode and the CLI predates support for it
 */
export function assertPulumiSupportsBackendOptions(ProviderClass, installed) {
  const mode = ProviderClass?.STATE_BACKEND_CHECKSUM_CALCULATION;
  if (!mode) return;
  if (!installed) return;
  if (compareVersions(installed, PULUMI_MIN_VERSION_FOR_BACKEND_CHECKSUM) >= 0) return;
  throw new Error(
    `Pulumi ${installed} is too old for this provider's state backend.\n\n` +
      `  This provider pins \`request_checksum_calculation=${mode}\` on the Pulumi state\n` +
      `  backend URL, which Pulumi only understands from v${PULUMI_MIN_VERSION_FOR_BACKEND_CHECKSUM}.\n` +
      `  On ${installed} every state operation fails at the first one with\n` +
      `  \`unknown query parameter "request_checksum_calculation"\`, a bucket error\n` +
      '  that looks like an object-storage credential problem but is not.\n\n' +
      '  Upgrade:  curl -fsSL https://get.pulumi.com | sh\n' +
      '  Then reopen your shell and re-run.',
  );
}

/**
 * The oldest Pulumi CLI a k8s deploy may run on: static k8s workers ignore
 * their user data and are rebuilt by a `replacementTrigger` holding their
 * join target (src/lib/iac/create-timeout.js workerResourceOptions). An older
 * CLI drops the option without a word, so a replaced master would leave the
 * static workers joining one that is gone. The number and its source live in
 * the floors table.
 */
export const PULUMI_MIN_VERSION_FOR_WORKER_JOIN_TRIGGER = rowFor('pulumi-worker-trigger').min;

/**
 * Refuse a k8s or k8s-ha deploy on a Pulumi CLI too old to honor the workers'
 * `replacementTrigger`. Compose tiers have no workers and are not gated. An
 * unreadable version is let through, like the backend guard above: better
 * Pulumi's own behavior than a block on a probe that could not run.
 *
 * @param {string} tier
 * @param {string|null} installed - `major.minor.patch`, or null if unknown
 * @throws when the tier has workers and the CLI predates the trigger
 */
export function assertPulumiSupportsWorkerJoinTrigger(tier, installed) {
  if (!isK8sTier(tier)) return;
  if (!installed) return;
  if (compareVersions(installed, PULUMI_MIN_VERSION_FOR_WORKER_JOIN_TRIGGER) >= 0) return;
  throw new Error(
    `Pulumi ${installed} is too old for a Kubernetes deploy.\n\n` +
      `  Kubernetes workers rejoin a replaced master through a Pulumi option that\n` +
      `  works from v${PULUMI_MIN_VERSION_FOR_WORKER_JOIN_TRIGGER}. On ${installed} Pulumi skips it without a\n` +
      '  warning, and a replaced master would leave your workers joining one that\n' +
      '  is gone.\n\n' +
      '  Upgrade:  curl -fsSL https://get.pulumi.com | sh\n' +
      '  Then reopen your shell and re-run.',
  );
}

/**
 * The one escape hatch out of the shape gate. A tight registry regex is a
 * bet that the vendor's documented format stays the only accepted one; if a
 * provider changes its token format between CLI releases, an operator must
 * be able to deploy today, not wait for a patch. Set to exactly `1`, SHAPE
 * problems ("looks wrong") are printed as warnings instead of refusing.
 * PRESENCE problems ("is not set") are untouched — a missing required value
 * has nothing to do with a format change. Documented in the refusal footer
 * and in carbon/.env.local.example's header; read straight from the process
 * env (not the injectable `env` bag, which is the operator's config under
 * test) and registered as RUNTIME_DETECTION in the operator-env census.
 */
const SKIP_CONFIG_SHAPES_HINT =
  'Set VIBECARBON_SKIP_CONFIG_SHAPES=1 to downgrade shape problems to warnings if a provider changed its token format.';

/**
 * What `checkOperatorConfig` accepts as `env`: one bag, or the ordered array
 * (`operatorCheckEnvs`'s `[fileEnv, effectiveEnv, shellEnv]`) whose elements may carry a
 * `where` restriction — see checkOperatorConfig's doc in operator-env.js.
 * @typedef {Record<string, string|undefined>} EnvBag
 * @typedef {{ values: EnvBag, where?: import('../config-registry.js').ConfigWhere[] }} ScopedEnv
 * @typedef {EnvBag | Array<EnvBag | ScopedEnv>} CheckEnv
 */

/**
 * The env bags every file-aware operator-config gate checks, in order:
 * `[fileEnv, effectiveEnv, shellEnv]`, one per way a registry `where` reaches
 * its consumer:
 *   - `where: '.env'`: the server reads the shipped file, so check the merged
 *     project files and the shell; a valid shell value never masks a bad file.
 *   - `where: '.env.local'`: the runtime value is shell over file, so check
 *     that; a stale token a valid export overrides is not refused.
 *   - `operator shell` and `tests/.env.e2e`: the shell bag only.
 * Lives here, not in the dependency-free operator-env.js, because it needs
 * project.js. Every gate (deploy.js, the orchestrator, both `status` passes)
 * uses it, so a value is never accepted by one and refused by another.
 *
 * @param {string} cwd - the project directory whose env files to read
 * @param {EnvBag} [env] - the shell env (injectable for testing; defaults to
 *   `process.env`)
 * @returns {[ScopedEnv, ScopedEnv, EnvBag]}
 */
export function operatorCheckEnvs(cwd, env = process.env) {
  const file = readProjectEnvFiles(cwd);
  /** @type {Record<string, string>} */
  const effective = { ...file };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) effective[key] = value;
  }
  return [{ values: file, where: ['.env'] }, { values: effective, where: ['.env.local'] }, env];
}

/**
 * Throw the one "Configuration problems" refusal for every malformed (or,
 * under `presence: true`, missing) value in `scopes` + `keys`; a no-op when
 * nothing is wrong. Every gate calls this, so they print identical output.
 * Options go verbatim to `checkOperatorConfig`; `env` may be the
 * `operatorCheckEnvs` array. A caller before an interactive prompt passes
 * `presence: false`.
 *
 * Under `VIBECARBON_SKIP_CONFIG_SHAPES=1` shape problems only `console.warn`
 * (this module stays free of @clack/prompts); presence problems still throw.
 *
 * @param {Iterable<string>} scopes - config-registry.js scopes to validate.
 * @param {{ env?: CheckEnv, presence?: boolean, keys?: string[] }} [opts]
 * @throws when `checkOperatorConfig` reports any problem
 */
export function assertOperatorConfig(
  scopes,
  { env = process.env, presence = true, keys = [] } = {},
) {
  let { problems } = checkOperatorConfig(scopes, { env, presence, keys });
  if (problems.length === 0) return;

  if (process.env.VIBECARBON_SKIP_CONFIG_SHAPES === '1') {
    // `checkOperatorConfig` messages are exactly `<KEY> is not set` or
    // `<KEY> looks wrong: …` (see readOperatorVar/validateOperatorValue) —
    // the latter is the shape class this hatch downgrades.
    const shape = problems.filter((p) => p.includes(' looks wrong: '));
    problems = problems.filter((p) => !p.includes(' looks wrong: '));
    if (shape.length > 0) {
      console.warn(
        [
          'Configuration shape problems ignored (VIBECARBON_SKIP_CONFIG_SHAPES=1):',
          ...shape.map((p) => `  - ${p}`),
        ].join('\n'),
      );
    }
    if (problems.length === 0) return;
  }

  throw new Error(
    [
      'Configuration problems (nothing was provisioned):',
      ...problems.map((p) => `  - ${p}`),
      "Set them in .env.local (never committed; see .env.local.example for each variable's format).",
      SKIP_CONFIG_SHAPES_HINT,
    ].join('\n'),
  );
}

/**
 * Host-side tools every deploy needs, checked before any Pulumi or SSH work.
 *
 * `pulumi` (the CLI is not an npm dependency, so a fresh user would hit a raw
 * ENOENT mid-deploy) and `ssh` are required in every mode, and pulumi must be
 * new enough for this provider's state backend. k8s checks docker/kubectl in
 * its own preflight; compose's local docker stays optional.
 *
 * Also validates the operator config in `operatorScopes`/`operatorKeys`,
 * all problems in one throw, before a server is paid for or DNS changes. This
 * is the last of the gates (Gate 1 in src/deploy.js, Gates 2a/2b in
 * prompts.js) and catches scopes they never see (registry, state). Both
 * default to `[]`: callers with no operator config stay side-effect-free.
 *
 * @param {string} tier - 'compose' | 'compose-ha' | 'k8s' | 'k8s-ha'
 * @param {object} [deps] - injectable for testing
 * @param {(bin: string) => boolean} [deps.has]
 * @param {object} [deps.ProviderClass] - the provider this deploy targets
 * @param {() => string|null} [deps.pulumiVersion]
 * @param {(() => string|null) | null} [deps.sshVersion] - reads `ssh -V`.
 *   Default null skips the check, the same deliberate opt-out as
 *   `operatorScopes`: the deploy path passes readSshVersion, and no unit test
 *   shells out.
 * @param {(message: string) => void} [deps.warn] - unreadable versions
 * @param {string[]} [deps.operatorScopes] - config-registry.js scopes to
 *   validate for this deploy (default: `[]`, i.e. skip the check — see the
 *   opt-out note above).
 * @param {string[]} [deps.operatorKeys] - individual registered keys to
 *   validate alongside `operatorScopes` (default: `[]`) — see
 *   `assertOperatorConfig`'s `keys` option.
 * @param {CheckEnv} [deps.env] -
 *   injectable for testing; defaults to `process.env`. The orchestrator
 *   passes `operatorCheckEnvs(process.cwd())` so the project's
 *   `.env`/`.env.local` are checked alongside the shell.
 * @throws if a required tool is not on PATH, is unusable for this provider,
 *   or an in-scope operator config value is malformed or missing.
 */
export function checkDeployPrerequisites(
  tier,
  {
    has = checkDependency,
    ProviderClass = null,
    pulumiVersion = readPulumiVersion,
    sshVersion = null,
    warn = console.warn,
    operatorScopes = [],
    operatorKeys = [],
    env = process.env,
  } = {},
) {
  const hints = {
    pulumi:
      'pulumi: install with `curl -fsSL https://get.pulumi.com | sh` (no sudo; drops the binary in ~/.pulumi/bin), then reopen your shell',
    ssh: 'ssh: install OpenSSH (bundled on macOS; `sudo apt install openssh-client` on Debian/Ubuntu)',
  };
  const required = ['pulumi', 'ssh'];
  const missing = required.filter((bin) => !has(bin));
  if (missing.length > 0) {
    throw new Error(
      `Missing host-side tools required to deploy:\n  - ${missing.map((b) => hints[b] ?? b).join('\n  - ')}`,
    );
  }
  if (sshVersion) assertOpenSshFloor(sshVersion(), warn);
  // LAZY on purpose: reading the version shells out to `pulumi version`, and
  // only a provider that PINS a checksum mode can fail this check. Calling it
  // unconditionally made a pure-unit preflight test do real subprocess I/O and
  // time out in CI, where pulumi is not on the unit job's PATH (CI l2, PR #284
  // — green locally because pulumi IS on a dev PATH, which is exactly how a
  // probe like this hides). Do not hoist it back out.
  // Same laziness, one probe at most: only a k8s tier or a provider that
  // pins a checksum mode reads the version.
  const k8sTier = isK8sTier(tier);
  if (k8sTier || ProviderClass?.STATE_BACKEND_CHECKSUM_CALCULATION) {
    const installed = pulumiVersion();
    if (!installed) warn(unreadableMessage({ tool: 'pulumi' }));
    assertPulumiSupportsWorkerJoinTrigger(tier, installed);
    assertPulumiSupportsBackendOptions(ProviderClass, installed);
  }

  // Operator config gate — AFTER host tools (a missing `pulumi`/`ssh` is a
  // machine problem the operator fixes once; a malformed credential is a
  // config problem they fix in .env.local, and hearing about every one of
  // them at once beats a live 401 five minutes into provisioning). `presence:
  // true` (the default): this is the last stop before real provisioning, so
  // a MISSING value is exactly as much a stop-ship as a malformed one — Gate
  // 1/2a/2b upstream are the ones that tolerate "not set yet, a prompt is
  // coming".
  assertOperatorConfig(operatorScopes, { env, keys: operatorKeys });
}

/**
 * Why this project cannot be deployed until `vibecarbon upgrade` restores
 * its files, or null when it can: it lacks a file the deploy cannot run
 * without. docker-compose.yml, which every project ships whatever its deploy
 * mode: the bundle copies only the files it finds, so a compose deploy
 * would start a server with no stack to run. On a k8s tier also the db
 * StatefulSet: the render reads it after the cluster is provisioned, where a
 * missing file is a raw ENOENT on servers already paid for.
 *
 * @param {string} cwd
 * @param {{ read?: (path: string) => string | null, tier?: string | null }} [deps] - `tier`
 *   once it is known (the first call, at deploy's entry, has none)
 * @returns {string | null}
 */
export function projectUpgradeProblem(cwd, { read = readFileOrNull, tier = null } = {}) {
  const needed = [
    'docker-compose.yml',
    ...(isK8sTier(tier) ? ['k8s/base/db/statefulset.yaml'] : []),
  ];
  const missing = needed.find((rel) => read(join(cwd, rel)) === null);
  if (!missing) return null;
  return (
    `This project has no ${missing}, which every vibecarbon project ships. ` +
    'Run `vibecarbon upgrade` first to restore the project files, then deploy again.'
  );
}

/** @param {string} path */
function readFileOrNull(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}
