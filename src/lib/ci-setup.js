/**
 * CI-first image setup for `vibecarbon deploy`.
 *
 * The deploy command doesn't build images locally — CI (GitHub Actions) does,
 * publishing to GitHub Container Registry. This module bootstraps that pipeline
 * on first deploy and verifies the expected image tag is available before we
 * touch any infrastructure.
 *
 * Contract: `ensureCIImageReady()` returns `{ imageTag, githubOwner, repoName }`.
 * If any step fails irrecoverably the caller should abort the deploy: there's
 * no image to pull. What a server pulls that image with is not decided here:
 * a compose deploy resolves a read:packages pull token for it
 * (deploy/ghcr-pull.js, deploy/compose/ghcr-login.js). The operator's gh token
 * stays on this machine, for the probes below.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';
import { exitCancelled } from './cli/exit-guard.js';
import { spinner } from './cli/progress.js';
import { checkDependency, gitSafeEnv, runCommand } from './command.js';
import { loadProjectConfig } from './config.js';
import { isK8sTier, tierOrNull } from './deploy/tier-registry.js';
import {
  commitThroughHooks,
  currentBranch,
  GitStepError,
  hooksSkippedNote,
  originRelation,
  pushThroughHooks,
} from './project-git.js';
import { GITHUB_REF_FILES, recordInstalledFile, writeGitHubRefs } from './template-edits.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Path to the bundled workflow template that ships with the CLI.
// Note: carbon/ is copied into user projects by `vibecarbon create`, but the
// workflow may be missing or out-of-date on existing projects — we copy-on-demand
// from here so the shipped CLI version is always authoritative.
const WORKFLOW_TEMPLATE_PATH = join(
  __dirname,
  '..',
  '..',
  'carbon',
  '.github',
  'workflows',
  'vibecarbon-build.yml',
);

const PROJECT_WORKFLOW_PATH = '.github/workflows/vibecarbon-build.yml';

/**
 * The workflows `configure cicd` installs into a project (create does not):
 * the build workflow only. Nothing at GitHub deploys to a k8s cluster, which
 * pulls with Flux. Before their checksums were recorded at install, upgrade
 * read every one of them as yours; it replaces one that has none, keeping a
 * backup.
 */
export const CICD_WORKFLOW_FILES = Object.freeze([PROJECT_WORKFLOW_PATH]);

// The build workflow resolves its Node version from the project's `.nvmrc`
// (`node-version-file`), so that file is a hard prerequisite — setup-node
// fails the run outright if the path doesn't exist. `vibecarbon create`
// writes it, but projects scaffolded before it existed have none, and the
// workflow is copy-on-demand from the shipped CLI. Install both together or
// the first CI run after an upgrade dies on a missing file.
const NODE_VERSION_TEMPLATE_PATH = join(__dirname, '..', '..', 'carbon', '.nvmrc');
const PROJECT_NODE_VERSION_PATH = '.nvmrc';

/**
 * Check whether CI/CD is configured for the project.
 *
 * Authoritative signal: `.vibecarbon.json` has `cicdEnabled: true`, set by
 * `vibecarbon configure` → CI/CD. Anything else returns false — direct
 * deploy is the default, CI/CD is an explicit opt-in.
 *
 * Goes through loadProjectConfig rather than reading a path itself. The first
 * cut hand-rolled `join(cwd, 'vibecarbon.json')` and missed the leading dot,
 * so the file never existed, this always returned false, resolveBuildMode()
 * could never return 'push', and the CI branch in deploy/prompts.js was
 * unreachable. Nothing failed loudly — the push path just silently never ran.
 */
export function ciAvailable(cwd = process.cwd()) {
  try {
    return loadProjectConfig(cwd)?.cicdEnabled === true;
  } catch {
    return false;
  }
}

/**
 * Resolve the build mode for a deploy.
 *
 * Returns one of: 'local' | 'direct' | 'push'.
 *
 *   - 'local'  — k3s + compose default: build the image on the operator's
 *                machine and ship it to the server directly (compose: the
 *                layer delta, deploy/layer-delta.js, into the server or the
 *                k3s master's registry). No
 *                registry round-trip. Compose runs the
 *                local build in parallel with `iac.upStack` (Pulumi VPS
 *                provisioning) so the build cost is hidden behind the
 *                ~109s VM-provisioning window.
 *   - 'direct' — compose legacy: build over `DOCKER_HOST=ssh://` against
 *                the new VPS. Slower (sequential after upStack) but works
 *                when the operator has no local Docker. Selected via
 *                `--direct`, or auto-fallback when `docker` is missing.
 *   - 'push'   - compose: GitHub Actions builds the image (a push to main
 *                triggers it), and the deploy has the server pull it from
 *                ghcr.io. The workflow never deploys. Default when CI/CD is
 *                configured.
 *
 * K8s/k8s-ha is always 'local'. `vibecarbon configure cicd <env>` hands a
 * running cluster to Flux, which pulls k8s/ from the repo; that doesn't go
 * through this function.
 *
 * Compose modes auto-detect the default. The interactive compose prompt
 * (lib/deploy/prompts.js) lets the operator override by mutating
 * args.direct or args.push when CI/CD is configured; this function
 * honors that mutation. --yes deploys take the auto-detected default.
 *
 * Pre-PR-5 (2026-04-25 spec): five flags (`--direct`/`--push`/`--build-local`/
 * `--gitops`/`--no-gitops`) gated this with a precedence ladder. PR 5
 * collapsed them to one default per mode. The `--gitops` path moved
 * to a new `vibecarbon configure cicd <env>` subcommand (PR 7).
 */
export function resolveBuildMode(args = {}, cwd = process.cwd(), deployMode = null) {
  // The deployMode the record holds, read through the tier registry.
  if (isK8sTier(tierOrNull({ deployMode }))) return 'local';
  if (args.direct && args.push) {
    throw new Error('Cannot pass both direct and push build modes. Pick one.');
  }
  if (args.push) return 'push';
  if (args.direct) return 'direct';
  if (ciAvailable(cwd)) return 'push';
  // Compose default: prefer 'local' when the operator has docker so we can
  // run buildLocalImage in parallel with iac.upStack (saves ~30-40s off
  // cold deploy by hiding the build behind VPS provisioning). Fall back to
  // 'direct' (build over DOCKER_HOST=ssh://) when docker is missing —
  // legacy behavior, no operator-side dependencies.
  return checkDependency('docker') ? 'local' : 'direct';
}

/**
 * Resolve the short git SHA for the current HEAD. Falls back to 'latest' if
 * the project isn't a git repo.
 */
function getImageTag(cwd = process.cwd()) {
  try {
    const sha = runCommand(['git', 'rev-parse', '--short', 'HEAD'], {
      silent: true,
      returnOutput: true,
      cwd,
      cleanEnv: true,
    })
      ?.toString()
      .trim();
    return sha || 'latest';
  } catch {
    return 'latest';
  }
}

/**
 * Resolve the GitHub owner/repo pair for the current working directory.
 * Uses `gh repo view` — returns null if no gh remote is configured.
 */
export function getGitHubRepo(cwd = process.cwd()) {
  try {
    const out = runCommand(['gh', 'repo', 'view', '--json', 'owner,name'], {
      cleanEnv: true,
      silent: true,
      returnOutput: true,
      cwd,
    });
    const parsed = JSON.parse(out.toString());
    return { owner: parsed.owner?.login || null, name: parsed.name || null };
  } catch {
    return { owner: null, name: null };
  }
}

/**
 * Get a GHCR-authenticated token using `gh auth token`. Returns null if gh
 * isn't authenticated. Works for both public and private packages.
 *
 * For probes from this machine only (waitForGhcrManifest): the token can push
 * to every repo the operator can, so no value it returns may reach a server
 * (tests/unit/deploy/ghcr-server-login-census.test.ts).
 */
function getGHCRToken() {
  try {
    const token = runCommand(['gh', 'auth', 'token'], {
      cleanEnv: true,
      silent: true,
      returnOutput: true,
      secret: true,
    })
      ?.toString()
      .trim();
    return token || null;
  } catch {
    return null;
  }
}

/**
 * Check whether a specific tag exists in ghcr.io. Uses the GitHub packages API
 * via `gh api` (inherits auth), so this works for private packages.
 *
 * Missing `read:packages` scope causes a 403 here — we surface that as a
 * thrown error rather than swallowing it as "tag not found", because the
 * symptom (deploy waits 15m for an image CI already published) is miserable
 * to debug otherwise.
 */
async function ghcrTagExists(owner, repo, tag) {
  try {
    const out = runCommand(
      [
        'gh',
        'api',
        `/users/${owner}/packages/container/${repo}/versions?per_page=100`,
        '--jq',
        `.[].metadata.container.tags[] | select(. == "${tag}")`,
        // Every page: one page is the newest versions only, and a build that
        // is still HEAD's can be older than those.
        '--paginate',
      ],
      { cleanEnv: true, silent: true, returnOutput: true },
    );
    return Boolean(out?.toString().trim());
  } catch (err) {
    const stderr = (err?.stderr ?? '').toString();
    if (/You need at least read:packages scope/.test(stderr)) {
      throw new Error(
        'gh token missing `read:packages` scope. Run `gh auth refresh -h github.com -s read:packages` and retry.',
      );
    }
    if (/HTTP 401|HTTP 403/.test(stderr)) {
      throw new Error(`gh api for ghcr package versions failed: ${stderr.trim()}`);
    }
    // 404 on first poll (package doesn't exist yet) is legitimate "tag not found".
    return false;
  }
}

/**
 * Commit + push any pending changes, then wait for the build workflow to
 * publish the expected tag. Returns when the tag is available in ghcr.io.
 *
 * Poll cadence: fast (2s) for the first 60s while CI is nearly done on
 * redeploys with layer cache; slow (10s) after so we don't hammer the
 * GitHub API during genuine cold builds.
 */
async function waitForCIImage(owner, repo, tag, options = {}) {
  // 35-min budget — first deploy on a fresh repo cold-builds npm ci,
  // runs lint+typecheck+test, then docker buildx + GHCR push. Empirically:
  //   - 12-18 min on a warm runner with primed buildx cache
  //   - 25-30 min on a cold fresh-repo path (no cache, full deps install,
  //     full Vite build, full Docker build)
  // An earlier 25-min cap tripped both compose scenarios on a cold
  // e2e run; they failed at the cap with no inline diagnostic
  // surfaced. 35 min covers the cold tail; the lifecycle
  // deploy step's overall timeout (40 min in
  // tests/e2e/scenarios/_run-lifecycle.ts) bounds this with 5 min
  // for the actual deploy after the image is ready (compose pulls + ups
  // in ~2 min normally).
  const { tracker, timeoutMs = 2_100_000 } = options;
  // Use the caller's tracker spinner when provided; otherwise a registered
  // spinner() so any concurrent retry loggers route through it, not over it.
  const spin = tracker ? tracker.spinner() : spinner();
  spin.start(`Waiting for CI to publish ghcr.io/${owner}/${repo}:${tag}...`);
  const start = Date.now();
  const deadline = start + timeoutMs;
  while (Date.now() < deadline) {
    if (await ghcrTagExists(owner, repo, tag)) {
      spin.stop(`Image published: ghcr.io/${owner}/${repo}:${tag}`);
      return true;
    }
    const elapsed = Date.now() - start;
    const intervalMs = elapsed < 60_000 ? 2_000 : 10_000;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  spin.stop('CI build did not publish image within timeout');
  return false;
}

/**
 * Exchange a GitHub PAT for a short-lived GHCR pull token.
 *
 * GHCR implements the OCI Distribution Spec: unauthenticated requests to
 * `/v2/...` return 401 with a `WWW-Authenticate: Bearer realm=...` challenge,
 * and the realm is `https://ghcr.io/token`. We exchange our PAT for a
 * pull-scoped token there using Basic auth, then use that token as Bearer
 * against the manifests endpoint.
 *
 * Returns the pull token, or null if exchange fails.
 */
async function getGhcrPullToken(owner, repo, pat) {
  try {
    const res = await fetch(`https://ghcr.io/token?scope=repository:${owner}/${repo}:pull`, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${owner}:${pat}`).toString('base64')}`,
      },
    });
    if (!res.ok) return null;
    const body = await res.json();
    return body.token || body.access_token || null;
  } catch {
    return null;
  }
}

/**
 * Wait for a manifest to be pullable from ghcr.io.
 *
 * `ghcrTagExists` (GH packages API) can report a tag present while the OCI
 * manifests endpoint (what kubelet / docker actually hit on pull) still
 * returns 404 for a few seconds. Polling the manifests endpoint directly
 * closes that race without the old blanket 30s sleep.
 *
 * The OCI registry auth dance: exchange our PAT for a pull-scoped token
 * against ghcr.io/token (Basic auth), then HEAD the manifest with Bearer.
 * The earlier version bearer-encoded the PAT directly — GHCR rejected
 * that with 401, so every probe timed out and we fell back to "proceed
 * anyway" after 30s. Proper exchange makes the probe actually work.
 *
 * Poll every 2s, cap at `timeoutMs` (default 30s). Returns true on first
 * HTTP 2xx; false on timeout (caller logs a warning but proceeds — the
 * probe is best-effort).
 */
export async function waitForGhcrManifest(owner, repo, tag, options = {}) {
  const { timeoutMs = 30_000, intervalMs = 2_000 } = options;
  const pat = getGHCRToken();
  if (!pat) return false;
  const pullToken = await getGhcrPullToken(owner, repo, pat);
  if (!pullToken) return false;
  const url = `https://ghcr.io/v2/${owner}/${repo}/manifests/${tag}`;
  const headers = {
    Authorization: `Bearer ${pullToken}`,
    Accept:
      'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
  };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { method: 'HEAD', headers });
      if (res.ok) return true;
    } catch {
      // Network hiccup — keep polling until the deadline.
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

/**
 * Install `.nvmrc` into the project if missing, from the CLI-bundled template.
 *
 * Separate from installWorkflowFile so it runs even when the workflow is
 * already present: a project created before `.nvmrc` shipped has the old
 * workflow (literal `node-version`), and `vibecarbon upgrade` will replace
 * that workflow with the `node-version-file` one. Without this the upgraded
 * workflow would reference a file that was never written.
 *
 * Returns true if newly installed, false if already present (idempotent).
 */
export function installNodeVersionFile(cwd = process.cwd()) {
  const target = join(cwd, PROJECT_NODE_VERSION_PATH);
  if (existsSync(target)) return false;
  if (!existsSync(NODE_VERSION_TEMPLATE_PATH)) {
    throw new Error(
      `Node version template not found at ${NODE_VERSION_TEMPLATE_PATH}, vibecarbon install is incomplete`,
    );
  }
  const content = readFileSync(NODE_VERSION_TEMPLATE_PATH, 'utf-8');
  writeFileSync(target, content);
  recordInstalledFile(cwd, PROJECT_NODE_VERSION_PATH, content);
  return true;
}

/**
 * Install the vibecarbon build workflow into the project if missing.
 * Returns true if THE WORKFLOW was newly created — not whether anything was
 * written. `vibecarbon configure` → CI/CD reports on the workflow specifically
 * and then tells the operator to stage both files by hand, so it wants exactly
 * this signal.
 *
 * Always ensures `.nvmrc` too — the workflow reads it via `node-version-file`
 * and setup-node hard-fails on a missing path. Callers that AUTO-COMMIT must
 * use installCiFiles() instead, which reports that write as well; see there.
 */
export function installWorkflowFile(cwd = process.cwd()) {
  installNodeVersionFile(cwd);
  const target = join(cwd, PROJECT_WORKFLOW_PATH);
  if (existsSync(target)) return false;
  if (!existsSync(WORKFLOW_TEMPLATE_PATH)) {
    throw new Error(
      `Workflow template not found at ${WORKFLOW_TEMPLATE_PATH}, vibecarbon install is incomplete`,
    );
  }
  const content = readFileSync(WORKFLOW_TEMPLATE_PATH, 'utf-8');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  recordInstalledFile(cwd, PROJECT_WORKFLOW_PATH, content);
  return true;
}

/**
 * Install every file CI needs, reporting which ones were actually written.
 *
 * Returns `{ workflow, nodeVersion, needsCommit }`.
 *
 * `needsCommit` is the whole point. A project scaffolded before `.nvmrc`
 * shipped already has the workflow, so installWorkflowFile() returns false
 * there — but `.nvmrc` still gets written. Gating the commit on the workflow
 * alone would leave that file untracked in the operator's working tree: an
 * unrequested mutation, in a module whose commit path deliberately stages only
 * its own files ("don't sweep the user's working tree"). Worse, the next
 * `vibecarbon upgrade` swaps in the node-version-file workflow, and CI then
 * dies at setup-node on a path that was never committed.
 *
 * Anything this function writes must end up in the commit. ensureCIImageReady
 * calls it only when CI has no image for HEAD, and then commits whichever CI
 * file HEAD lacks, read from git rather than from these flags (ciFilesPlan),
 * so a file written here, or one a hook-stopped run left staged, is committed
 * whichever run gets there.
 */
export function installCiFiles(cwd = process.cwd()) {
  // Order matters: installWorkflowFile() also ensures .nvmrc, so calling it
  // first would swallow the nodeVersion signal (its inner call would write the
  // file and this one would then report false).
  const nodeVersion = installNodeVersionFile(cwd);
  const workflow = installWorkflowFile(cwd);
  return { workflow, nodeVersion, needsCommit: workflow || nodeVersion };
}

/**
 * Point the Docker/K8s image refs and the Flux GitRepository URLs at the real
 * GitHub owner and repo. At `vibecarbon create` time GITHUB_OWNER defaults
 * to the project name (see create.js); `configure` → CI/CD learns the real
 * pair from `gh repo view` (or the operator-supplied owner) and rewrites
 * every place that baked in the wrong one:
 *   - `ghcr.io/<wrong>/<project>` (app image refs in docker-compose, the k8s
 *     Deployment, the backup CronJob and the production overlay)
 *   - `github.com/<wrong>/<project>` (the Flux GitRepository source URL in
 *     both cluster files)
 *
 * The Flux URL rewrite was missing before 2026-04-22 and caused the
 * GitRepository to fail with "authentication required": the URL owner was
 * the project name, the auth token was scoped to the real repo, so
 * source-controller's git clone 403'd and deploy.yml's `kubectl wait` for
 * vibecarbon-base hit its 10m timeout.
 *
 * One writer with the GitOps deploy's rewrite (writeGitHubRefs,
 * lib/template-edits.js), which also records the pair so `upgrade` keeps it
 * on every file it replaces and reads these edits as the CLI's, not yours.
 *
 * @param {string} projectName
 * @param {string} githubOwner
 * @param {string} [cwd]
 * @param {string} [repoName] - the GitHub repo (and ghcr package) name
 * @returns {string[]} the files whose content changed
 */
export function updateImageReferences(
  projectName,
  githubOwner,
  cwd = process.cwd(),
  repoName = projectName,
) {
  return writeGitHubRefs(cwd, { projectName, owner: githubOwner, repo: repoName });
}

/**
 * Detect GitHub username from gh CLI (authenticated user). Returns null if
 * gh is not installed/authenticated or the API call fails.
 */
export function detectGitHubUsername() {
  return (
    runCommand('gh api user -q .login', {
      cleanEnv: true,
      silent: true,
      ignoreError: true,
    })?.trim() || null
  );
}

/** The files the build workflow needs on GitHub: the workflow and the .nvmrc it reads. */
const CI_FILES = [PROJECT_WORKFLOW_PATH, PROJECT_NODE_VERSION_PATH];

/**
 * The project files `configure cicd` may write besides .vibecarbon.json: the
 * GitHub refs in compose and k8s, and the build workflow with its .nvmrc.
 * Its end names those it changed and left uncommitted
 * (uncommitted-changes.js).
 */
export const CICD_WRITTEN_FILES = Object.freeze([...GITHUB_REF_FILES, ...CI_FILES]);

/**
 * The branch CI builds images from. The shipped build workflow runs on a push
 * to main (`on.push.branches: [main]`, pinned by
 * tests/unit/lib/ci-setup-workflow-push.test.ts), and the dispatch in
 * ensureCIImageReady runs it on main, so a push anywhere else builds nothing.
 */
const CI_BUILD_BRANCH = 'main';

/**
 * What it takes for CI to build HEAD's image, once the deploy knows CI has
 * none. Read from git, never from what this run wrote, and never more than
 * that image needs (docs/decisions/2026-11-30-a-project-made-the-default-way-commits-and-pushes-through.md):
 *
 * - commit only a CI file HEAD does not have (the first deploy, or a rerun
 *   after a hook stopped that commit). A CI file the builder edited is
 *   theirs to commit.
 * - push only when origin's branch is behind HEAD or missing, or when the
 *   look at origin failed (then the push decides).
 * - stop, with a line that says what to do, where no push could build HEAD:
 *   HEAD off the branch CI builds, or detached, or behind or diverged from
 *   origin's (git would refuse the push).
 *
 * @param {string} cwd
 * @param {{ tag: string, rerun: string }} o - HEAD's image tag, and the command that does this again
 * @returns {{ missing: string[], commit: string|null, push: boolean }}
 * @throws {Error} the line, where no push could build HEAD's image
 */
function ciFilesPlan(cwd, { tag, rerun }) {
  const main = CI_BUILD_BRANCH;
  const branch = currentBranch(cwd);
  if (branch === null) {
    throw new Error(
      `CI has no image for ${tag}, and HEAD is detached, so there is no branch to push. ` +
        `CI builds images only from pushes to ${main}: check out ${main}, then rerun ${rerun}`,
    );
  }
  if (branch !== main) {
    throw new Error(
      `CI builds images only from pushes to ${main}, so pushing ${branch} would not build one for ${tag}. ` +
        `check out ${main}, merge ${branch}, then rerun ${rerun}`,
    );
  }
  const relation = originRelation(cwd, main);
  if (relation === 'diverged') {
    throw new Error(
      `CI has no image for ${tag}, and this checkout and origin ${main} have diverged, so git would refuse the push. ` +
        `pull origin ${main} (merge or rebase), then rerun ${rerun}`,
    );
  }
  if (relation === 'behind' || relation === 'unknown') {
    throw new Error(
      `CI has no image for ${tag}, and origin ${main} has commits this checkout does not. ` +
        `pull origin ${main}, then rerun ${rerun}`,
    );
  }
  const missing = CI_FILES.filter(
    (path) =>
      runCommand(['git', 'cat-file', '-e', `HEAD:${path}`], {
        cwd,
        cleanEnv: true,
        silent: true,
        ignoreError: true,
      }) === null,
  );
  let commit = null;
  if (missing.includes(PROJECT_WORKFLOW_PATH)) commit = 'chore: add vibecarbon build workflow';
  else if (missing.length > 0) {
    commit = `chore: add ${PROJECT_NODE_VERSION_PATH} for the vibecarbon build workflow`;
  }
  return { missing, commit, push: commit !== null || relation !== 'same' };
}

/**
 * Commit the CI files HEAD lacks, then push HEAD to origin's main, through
 * the project's own hooks (src/lib/project-git.js): what they print is shown
 * only when a step stops, above one line that says which and what to do. A
 * hook that stops the commit stops the deploy here: it used to be ignored,
 * and the push then sent nothing for CI to build.
 *
 * The commit names its paths, so nothing else the builder staged rides
 * along, and it takes the workflow and its .nvmrc together: pushing the
 * workflow without the .nvmrc it reads fails the run at setup-node.
 *
 * @param {string} cwd
 * @param {{ missing: string[], commit: string|null }} plan - from ciFilesPlan
 * @param {string} rerun - the command that does this again
 */
function commitAndPushWorkflow(cwd, plan, rerun) {
  const committed = plan.commit !== null;
  try {
    if (committed) {
      runCommand(['git', 'add', '--', ...plan.missing], { cwd, cleanEnv: true });
      commitThroughHooks(cwd, plan.commit, { rerun, paths: plan.missing });
    }
    pushThroughHooks(cwd, CI_BUILD_BRANCH, { rerun });
  } catch (err) {
    if (err instanceof GitStepError && err.output.trim()) p.log.message(err.output.trimEnd());
    throw err;
  }
  const skipped = hooksSkippedNote(cwd, { committed });
  if (skipped) p.log.warn(skipped);
}

/**
 * Ensure a built image exists in ghcr.io for the current HEAD. Bootstraps CI
 * if needed (first deploy). Returns deploy-time info:
 *   { imageTag, githubOwner, repoName }
 *
 * - `imageTag`: the tag to reference in k8s/compose manifests
 * - `githubOwner`: the GH owner (user/org) for ghcr.io path
 * - `repoName`: the GH repo name (= ghcr package name)
 *
 * No credential: the operator's gh token never goes to a server. A compose
 * deploy resolves the read:packages token its servers pull with itself
 * (orchestrator.js, deploy/compose/ghcr-login.js).
 *
 * @returns {Promise<{ imageTag: string, githubOwner: string, repoName: string }>}
 */
// Per-process cache of `gh auth status` — the call costs ~500ms and the result
// never changes within a single deploy invocation.
let _ghAuthChecked = false;

export async function ensureCIImageReady(options = {}) {
  const {
    yes = false,
    tracker,
    cwd = process.cwd(),
    buildArgs = null,
    rerun = 'vibecarbon deploy',
  } = options;

  if (!checkDependency('gh', 'GitHub CLI')) {
    throw new Error(
      '`gh` CLI is required. Install from https://cli.github.com/ and run `gh auth login`.',
    );
  }
  if (!_ghAuthChecked) {
    // `gh auth status` prints to stderr even on success; return code is the signal.
    try {
      runCommand(['gh', 'auth', 'status'], { cleanEnv: true, silent: true });
      _ghAuthChecked = true;
    } catch {
      throw new Error('`gh` is not authenticated. Run `gh auth login` and re-run deploy.');
    }
  }

  const repo = getGitHubRepo(cwd);
  if (!repo.owner || !repo.name) {
    throw new Error(
      'No GitHub remote detected. Run `gh repo create` (or `gh repo fork`) in this project first.',
    );
  }

  // Seed the VITE_* build args as repo variables BEFORE the workflow runs, so
  // the CI-built image bakes real values instead of empty strings. Must
  // precede commitAndPushWorkflow / workflow dispatch below (both trigger the
  // build). Skipped when the caller passes no buildArgs (e.g. older callers).
  if (buildArgs && Object.keys(buildArgs).length > 0) {
    const { seedBuildVars } = await import('./github-environments.js');
    const applied = await seedBuildVars(buildArgs);
    if (applied.length) p.log.info(`Seeded ${applied.length} VITE build var(s) for CI`);
  }

  // HEAD's image first. When CI has built it, the deploy needs nothing from
  // git and touches nothing: a checkout behind origin, a work-in-progress
  // edit to a CI file, unpushed work on another branch. Only when it has not
  // does the deploy install the CI files, commit the ones HEAD lacks and push,
  // and only as far as that image needs (ciFilesPlan).
  let imageTag = getImageTag(cwd);
  let tagExists = await ghcrTagExists(repo.owner, repo.name, imageTag);
  if (!tagExists) {
    const plan = ciFilesPlan(cwd, { tag: imageTag, rerun });
    // The first deploy, and the pre-.nvmrc project where only the latter is
    // missing: write them, and the plan's commit takes whichever HEAD lacks.
    const { workflow, nodeVersion } = installCiFiles(cwd);
    if (workflow) p.log.info(`Installed ${PROJECT_WORKFLOW_PATH}`);
    if (nodeVersion) p.log.info(`Installed ${PROJECT_NODE_VERSION_PATH}`);
    if (plan.push) {
      const files =
        plan.missing.length === CI_FILES.length
          ? `${PROJECT_WORKFLOW_PATH} and the ${PROJECT_NODE_VERSION_PATH} it reads`
          : plan.missing.join(' and ');
      const what =
        plan.commit !== null
          ? `Commit ${files}, then push ${CI_BUILD_BRANCH} to origin so CI builds this deploy's image?`
          : `Push ${CI_BUILD_BRANCH} to origin so CI builds the image for ${imageTag}?`;
      const shouldPush = yes || (await p.confirm({ message: what, initialValue: true }));
      if (p.isCancel(shouldPush)) {
        exitCancelled();
      }
      if (!shouldPush) {
        p.log.error(
          `Push cancelled. The deploy needs CI's image for this commit, and CI builds it from ${CI_BUILD_BRANCH} on origin.`,
        );
        process.exit(1);
      }
      commitAndPushWorkflow(cwd, plan, rerun);
      imageTag = getImageTag(cwd);
      tagExists = await ghcrTagExists(repo.owner, repo.name, imageTag);
    }
  }

  if (!tagExists) {
    p.log.info(`ghcr.io/${repo.owner}/${repo.name}:${imageTag} not yet built, waiting for CI...`);
    // Brand-new repos don't auto-trigger workflows that were added in the
    // same initial commit (a known GitHub Actions quirk). The push event
    // is delivered before the workflow file is indexed, so the run is
    // silently skipped. A repo that is created and pushed in one shot
    // hits this every time. Explicitly dispatching here is a no-op when the push
    // already triggered it (concurrency group cancels duplicates), and a
    // safety net when the push didn't.
    //
    // Indexing the new workflow file takes 30-60s on GitHub's side; an
    // immediate `gh workflow run` returns 404 "could not find workflow"
    // until then. Retry every 10s for up to 90s — long enough to cover
    // the indexing window, short enough to fail fast if something else
    // is wrong.
    let dispatched = false;
    for (let attempt = 0; attempt < 9; attempt++) {
      try {
        execFileSync('gh', ['workflow', 'run', 'vibecarbon-build.yml', '--ref', CI_BUILD_BRANCH], {
          env: gitSafeEnv(),
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        dispatched = true;
        break;
      } catch {
        // Not yet indexed — wait and retry.
        await new Promise((r) => setTimeout(r, 10_000));
      }
    }
    if (!dispatched) {
      p.log.warn(
        'Could not dispatch vibecarbon-build.yml after 90s, relying on push trigger if it fires.',
      );
    }
    const ok = await waitForCIImage(repo.owner, repo.name, imageTag, { tracker });
    if (!ok) {
      // Inline the build workflow's state so the operator isn't sent to
      // `gh run list` — in e2e-test runs the throwaway repo is
      // deleted seconds after this throws, so post-hoc `gh run view`
      // 404s. Each gh probe is wrapped
      // independently so a single failure (e.g., empty run list) doesn't
      // erase the rest of the diagnostic — the whole point of this block
      // is to ALWAYS leave a trace of why CI didn't publish.
      const safeGhJson = (argv) => {
        try {
          const out = execFileSync('gh', argv, {
            env: gitSafeEnv(),
            cwd,
            encoding: 'utf-8',
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          return { ok: true, value: out, parsed: JSON.parse(out) };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message.split('\n')[0] : String(err),
          };
        }
      };
      const detailLines = [];
      // (1) Did the workflow_dispatch even register?
      detailLines.push(`dispatched=${dispatched ? 'true' : 'false (push fallback only)'}`);
      // (2) Are there any runs at all? List the most-recent build runs.
      const listResult = safeGhJson([
        'run',
        'list',
        '--workflow',
        'vibecarbon-build.yml',
        '--limit',
        '3',
        '--json',
        'databaseId,status,conclusion,url,createdAt,event',
      ]);
      if (!listResult.ok) {
        detailLines.push(`gh run list failed: ${listResult.error}`);
      } else if (!listResult.parsed || listResult.parsed.length === 0) {
        detailLines.push(
          'gh run list returned 0 runs, workflow_dispatch never started a run ' +
            '(workflow file likely not yet indexed when push event fired). ' +
            'Check `gh workflow list` and re-trigger with `gh workflow run vibecarbon-build.yml`.',
        );
      } else {
        for (const run of listResult.parsed) {
          detailLines.push(
            `run ${run.databaseId} event=${run.event} status=${run.status}` +
              `${run.conclusion ? ` conclusion=${run.conclusion}` : ''} created=${run.createdAt} url=${run.url}`,
          );
        }
        // (3) Detail the most-recent run's job/step state.
        const run = listResult.parsed[0];
        if (run.status === 'completed' && run.conclusion !== 'success') {
          const logResult = (() => {
            try {
              const out = execFileSync(
                'gh',
                ['run', 'view', String(run.databaseId), '--log-failed'],
                { env: gitSafeEnv(), cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] },
              );
              return { ok: true, value: out };
            } catch (err) {
              return {
                ok: false,
                error: err instanceof Error ? err.message.split('\n')[0] : String(err),
              };
            }
          })();
          if (logResult.ok) {
            const tail =
              logResult.value.length > 5000
                ? `…\n${logResult.value.slice(-5000)}`
                : logResult.value;
            detailLines.push(`--- build failing-step log (last 5KB) ---\n${tail}`);
          } else {
            detailLines.push(`gh run view --log-failed failed: ${logResult.error}`);
          }
        } else {
          const jobsResult = safeGhJson([
            'run',
            'view',
            String(run.databaseId),
            '--json',
            'status,conclusion,jobs,url',
          ]);
          if (jobsResult.ok) {
            const info = jobsResult.parsed;
            const jobs = (info.jobs ?? [])
              .map((j) => {
                const steps = (j.steps ?? [])
                  .map((s) => `    ${s.conclusion ?? s.status}  ${s.name}`)
                  .join('\n');
                return `  job: ${j.name} [${j.status}${j.conclusion ? `/${j.conclusion}` : ''}]\n${steps}`;
              })
              .join('\n');
            detailLines.push(
              `most-recent run still ${info.status} @ ${info.url}:\n${jobs || '  (no jobs)'}`,
            );
          } else {
            detailLines.push(`gh run view jobs failed: ${jobsResult.error}`);
          }
        }
      }
      const detail = `\n--- waitForCIImage diagnostics ---\n${detailLines.join('\n')}`;
      throw new Error(
        `CI did not publish ghcr.io/${repo.owner}/${repo.name}:${imageTag} in time.${detail}`,
      );
    }
  } else {
    p.log.success(`Using image ghcr.io/${repo.owner}/${repo.name}:${imageTag}`);
  }

  return {
    imageTag,
    githubOwner: repo.owner,
    repoName: repo.name,
  };
}

/**
 * Build the fully-qualified image reference for a ghcr.io-hosted app image.
 */
export function buildImageRef(owner, repo, tag) {
  return `ghcr.io/${owner}/${repo}:${tag}`.toLowerCase();
}
