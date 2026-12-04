/**
 * The cluster's pull credential for a private app image: the
 * `ghcr-pull-secret` the app's ServiceAccount names
 * (carbon/k8s/base/app/rbac.yaml), only in the `vibecarbon` namespace. Resolved
 * once by resolveGhcrPull (../ghcr-pull.js, which holds the token rules) and
 * written per cluster by ensureGhcrPullSecretOn; a package gone public
 * deletes it. assertDeployBranchBuilt and assertPinnedImageServed check the
 * branch and its image before any handover, read only.
 *
 * The token goes only into Authorization headers and the Secret's manifest
 * on kubectl's stdin: never a URL, argv, file, log or error.
 */

import { runCommandAsync } from '../../command.js';
import { fetchWithRetry } from '../../fetch-retry.js';
import { ghcrBearer, ghcrEndpoints, MANIFEST_TYPES } from '../ghcr-pull.js';
import { replaceWholeSecret } from './flux-bootstrap.js';
import { runKubectlWithRetry } from './k3s.js';
import { secretManifest } from './secret-apply.js';
import { FLUX_DEPLOY_BRANCH } from './unrendered-placeholders.js';

/** The Secret the app's ServiceAccount pulls with. */
export const GHCR_PULL_SECRET = 'ghcr-pull-secret';

const NAMESPACE = 'vibecarbon';

/** How long one gh call may take before it counts as hung. */
const GH_TIMEOUT_MS = 60_000;

/** gh, quiet and with a clean env, for the repo's API. */
const ghApi = (args) =>
  runCommandAsync(['gh', ...args], { cleanEnv: true, silent: true, timeout: GH_TIMEOUT_MS });

/** A pinned app image: `ghcr.io/<owner>/<repo>@sha256:<64 hex>`. */
const PINNED_IMAGE = /^(ghcr\.io\/[a-z0-9._/-]+)@(sha256:[0-9a-f]{64})$/;

/** A trailer's value in a commit message (its last paragraph), or null. */
function trailer(message, key) {
  const last =
    String(message ?? '')
      .trim()
      .split(/\n\s*\n/)
      .pop() ?? '';
  const m = last.match(new RegExp(`^${key}:[ \\t]*(\\S+)[ \\t]*$`, 'm'));
  return m ? m[1] : null;
}

/**
 * The commit FLUX_DEPLOY_BRANCH points at, read through gh (the repo's API,
 * which configure cicd already uses for the deploy key): its sha, and the
 * main commit and pinned image its trailers record (`Vibecarbon-Source:`,
 * `Vibecarbon-Image:`, written by the build workflow's deploy-branch job).
 * Null when the branch does not exist: GitHub answers 404 for a ref it does
 * not have, and the repo itself is there: configure cicd reads the branch
 * before its writes only once origin's main already has HEAD, and after them
 * only once its push went through. Any other gh failure is thrown.
 *
 * @param {{ owner: string, repo: string,
 *   gh?: (args: string[]) => Promise<string | undefined> }} args
 * @returns {Promise<{ sha: string, source: string | null, image: string | null } | null>}
 */
export async function readDeployBranch({ owner, repo, gh = ghApi }) {
  let sha;
  try {
    sha = String(
      (await gh([
        'api',
        `repos/${owner}/${repo}/git/ref/heads/${FLUX_DEPLOY_BRANCH}`,
        '--jq',
        '.object.sha',
      ])) ?? '',
    ).trim();
  } catch (err) {
    if (/HTTP 404/.test(String(err?.stderr ?? ''))) return null;
    throw err;
  }
  const message = await gh([
    'api',
    `repos/${owner}/${repo}/git/commits/${sha}`,
    '--jq',
    '.message',
  ]);
  return {
    sha,
    source: trailer(message, 'Vibecarbon-Source'),
    image: trailer(message, 'Vibecarbon-Image'),
  };
}

/**
 * Whether `source` is `pushed` or a commit after it, asked of GitHub (the
 * compare API, `git log pushed..source` there): `identical` or `ahead` is
 * yes; `behind` (source is older) or `diverged` (a source a reset of main
 * left behind) is no. A commit GitHub does not have (404) is no too; any
 * other gh failure is thrown. GitHub, not the local clone: a newer push by
 * someone else is a commit this machine may never have fetched.
 *
 * @param {{ owner: string, repo: string, source: string, pushed: string,
 *   gh?: (args: string[]) => Promise<string | undefined> }} args
 * @returns {Promise<boolean>}
 */
export async function builtFromPushOrLater({ owner, repo, source, pushed, gh = ghApi }) {
  if (source === pushed) return true;
  let status;
  try {
    status = String(
      (await gh([
        'api',
        `repos/${owner}/${repo}/compare/${pushed}...${source}?per_page=1`,
        '--jq',
        '.status',
      ])) ?? '',
    ).trim();
  } catch (err) {
    if (/HTTP 404/.test(String(err?.stderr ?? ''))) return false;
    throw err;
  }
  return status === 'identical' || status === 'ahead';
}

/** The build workflow's file name, as GitHub's workflow-runs API names it. */
const BUILD_WORKFLOW_FILE = 'vibecarbon-build.yml';

/**
 * The build of main that is queued or running now on the repo, read only:
 * GitHub's list of the build workflow's runs on main (the newest first), the
 * first one not completed. Its status and the page that shows it, or null
 * when none is, and when GitHub gives no answer (the refusal that asks for
 * it then says what it always said).
 *
 * @param {{ owner: string, repo: string,
 *   gh?: (args: string[]) => Promise<string | undefined> }} args
 * @returns {Promise<{ status: string, url: string } | null>}
 */
export async function readRunningBuild({ owner, repo, gh = ghApi }) {
  let out;
  try {
    out = await gh([
      'api',
      `repos/${owner}/${repo}/actions/workflows/${BUILD_WORKFLOW_FILE}/runs?branch=main&per_page=20`,
      '--jq',
      '.workflow_runs[] | select(.status != "completed") | "\\(.status) \\(.html_url)"',
    ]);
  } catch {
    return null;
  }
  const first = String(out ?? '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  const m = /^(\S+) (https:\/\/\S+)$/.exec(first ?? '');
  return m ? { status: m[1], url: m[2] } : null;
}

/**
 * What to say instead of "run the build" while a build of main is already
 * queued or running (proof run 3: a rerun during the build it had just been
 * told to start was told to start it again): that it is, where to watch it,
 * and to run this again once it finishes.
 *
 * @param {{ status: string, url: string }} build - readRunningBuild's
 * @param {string} rerun
 */
function waitForRunningBuild(build, rerun) {
  const state = build.status === 'in_progress' ? 'running' : 'queued';
  return (
    `a build of main is ${state} now, and it makes that branch once its tests pass and the ` +
    `image is pushed. watch it at ${build.url}, and when it finishes, run this again: ${rerun}`
  );
}

/**
 * Refuse to give an environment's clusters to Flux before the build workflow
 * has made FLUX_DEPLOY_BRANCH from `pushed` or a later commit (its
 * `Vibecarbon-Source:` trailer, builtFromPushOrLater). With no branch the
 * first sync would only time out; an older one carries main's older k8s/,
 * which Flux would run until the next build. Both refuse with what to wait
 * for (a queued or running build, readRunningBuild, is named) rather than
 * wait here: the build takes minutes and can fail, and a rerun passes once
 * it is green. Read only; the caller says what a refusal left behind.
 *
 * @param {{ owner: string, repo: string, environment: string, pushed: string,
 *   deployBranch?: typeof readDeployBranch, builtFrom?: typeof builtFromPushOrLater,
 *   runningBuild?: typeof readRunningBuild }} args -
 *   environment is the one the rerun command names (`prod`); pushed is the full sha of the
 *   commit on origin's main the branch must be built from or after
 * @returns {Promise<{ sha: string, source: string, digest: string }>} the branch, and the
 *   digest of the image it pins
 */
export async function assertDeployBranchBuilt({
  owner,
  repo,
  environment,
  pushed,
  deployBranch = readDeployBranch,
  builtFrom = builtFromPushOrLater,
  runningBuild = readRunningBuild,
}) {
  const { image } = ghcrEndpoints(owner, repo);
  const rerun = `vibecarbon configure cicd ${environment}`;
  const branch = await deployBranch({ owner, repo });
  if (!branch) {
    const running = await runningBuild({ owner, repo });
    if (running) {
      throw new Error(
        `${owner}/${repo} has no ${FLUX_DEPLOY_BRANCH} branch yet, and that branch is what flux ` +
          `runs. ${waitForRunningBuild(running, rerun)}`,
      );
    }
    throw new Error(
      `${owner}/${repo} has no ${FLUX_DEPLOY_BRANCH} branch yet, and that branch is what flux ` +
        `runs: the build workflow makes it on main once the tests pass and the image is pushed, ` +
        'with the image pinned to that build. on a first run this is expected: the push to main ' +
        'starts that build once .github/workflows/vibecarbon-build.yml is committed (commit and ' +
        'push it if it is not). a build that ran before this command gave it its key could not ' +
        'make the branch, so with nothing new to push, run the build workflow on main from the ' +
        'actions tab. if this command just locked the branch, it deleted the one that was there, so flux ' +
        'keeps running what it has and only its source reports an error until a build makes the branch ' +
        `again. wait for the build to go green in the actions tab, then run this again: ${rerun}`,
    );
  }
  const pinned = PINNED_IMAGE.exec(branch.image ?? '');
  if (!pinned || pinned[1] !== image || !branch.source) {
    throw new Error(
      `the ${FLUX_DEPLOY_BRANCH} branch (${branch.sha.slice(0, 7)}) does not say which ${image} ` +
        'build it runs, so it was not made by the build workflow, and flux would run whatever ' +
        'it holds. the next green build of main replaces it: push to main, wait for the build ' +
        `to go green in the actions tab, then run this again: ${rerun}`,
    );
  }
  if (!(await builtFrom({ owner, repo, source: branch.source, pushed }))) {
    const at = pushed.slice(0, 7);
    const running = await runningBuild({ owner, repo });
    if (running) {
      throw new Error(
        `the ${FLUX_DEPLOY_BRANCH} branch was built from ${branch.source.slice(0, 7)}, not from ` +
          `${at} (the commit on main with your k8s/) or a commit after it, so flux would run ` +
          `that older build. ${waitForRunningBuild(running, rerun)}`,
      );
    }
    throw new Error(
      `the ${FLUX_DEPLOY_BRANCH} branch was built from ${branch.source.slice(0, 7)}, not from ` +
        `${at} (the commit on main with your k8s/) or a commit after it. handed over now, flux ` +
        "would run that older build's k8s/ and app until the next build. wait for the build of " +
        `${at} to go green in the actions tab (if it fails, fix it and push), then run this ` +
        `again: ${rerun}`,
    );
  }
  return { sha: branch.sha, source: branch.source, digest: pinned[2] };
}

/**
 * Refuse an image ghcr does not serve to the clusters' credential: the one
 * FLUX_DEPLOY_BRANCH pins (its `Vibecarbon-Image:` trailer, by digest), or
 * the app's pods would sit in ImagePullBackOff.
 *
 * Asked with the credential the clusters pull with: anonymously for a public
 * package, through the token's Basic exchange (ghcrBearer) otherwise, then a
 * HEAD of the digest's manifest. 200 is there; 404, or a 401 to an anonymous
 * probe (a package not published), is not, and refuses; 5xx or 429 says to
 * try again. The token goes only into the exchange's Authorization header,
 * never a URL or an error. Read only.
 *
 * @param {{ owner: string, repo: string, pull: import('../ghcr-pull.js').GhcrPull,
 *   environment: string, digest: string, fetcher?: typeof fetchWithRetry }} args -
 *   pull is resolveGhcrPull's; digest is assertDeployBranchBuilt's
 */
export async function assertPinnedImageServed({
  owner,
  repo,
  pull,
  environment,
  digest,
  fetcher = fetchWithRetry,
}) {
  const { image, manifest } = ghcrEndpoints(owner, repo);
  const rerun = `vibecarbon configure cicd ${environment}`;
  const ref = `${image}@${digest}`;
  const anonymous = pull?.mode === 'public';
  const basic = anonymous
    ? undefined
    : Buffer.from(`${pull.username}:${pull.token}`).toString('base64');
  const bearer = await ghcrBearer({ owner, repo, fetcher, basic });
  const status =
    bearer === null
      ? null
      : (
          await fetcher(manifest(digest), {
            method: 'HEAD',
            headers: { Authorization: `Bearer ${bearer}`, Accept: MANIFEST_TYPES },
            label: 'ghcr.io',
          })
        ).status;
  if (status === 200) return;
  if (anonymous && (status === null || status === 401)) {
    // Public mode means an anonymous pull of this package worked earlier in
    // this run, so a refusal now is the package turning private, not a
    // missing build.
    throw new Error(
      `ghcr.io no longer lets anyone pull ${image}, so it may have turned private since this run ` +
        `began. a rerun asks for a pull token if it needs one: ${rerun}`,
    );
  }
  if (status === 404) {
    throw new Error(
      `the image ${FLUX_DEPLOY_BRANCH} pins, ${ref}, is not in ghcr.io, so flux would roll the ` +
        'app to an image that does not exist. push to main, wait for its build to go green in ' +
        `the actions tab, then run this again: ${rerun}`,
    );
  }
  if (status === 429 || status >= 500) {
    throw new Error(
      `ghcr.io answered ${status} when asked whether ${ref} is built. try again in a minute.`,
    );
  }
  if (!anonymous && (status === null || status === 401 || status === 403)) {
    // A token this run asked for is stored only by the handover, after this
    // check, so the rerun asks for it again; a stored one it checks again.
    throw new Error(
      `ghcr.io turned down the pull token when asked whether ${ref} is built. ` +
        (pull.stored
          ? 'a rerun checks the stored token again and asks for a new one if ghcr still turns ' +
            `it down: ${rerun}`
          : `it was not stored, so a rerun asks for it again: ${rerun}`),
    );
  }
  throw new Error(
    `ghcr.io answered ${status} when asked whether ${ref} is built, which says neither yes nor ` +
      'no. try again in a minute.',
  );
}

/**
 * The pull Secret: a dockerconfigjson for ghcr.io, in the namespace the app
 * runs in.
 *
 * @param {{ username: string, token: string }} args
 * @returns {string}
 */
export function ghcrPullSecretManifest({ username, token }) {
  const auth = Buffer.from(`${username}:${token}`).toString('base64');
  return secretManifest(
    GHCR_PULL_SECRET,
    {
      '.dockerconfigjson': JSON.stringify({
        auths: { 'ghcr.io': { username, password: token, auth } },
      }),
    },
    NAMESPACE,
    'kubernetes.io/dockerconfigjson',
  );
}

/**
 * The ghcr.io pair the cluster's pull Secret holds, or null when there is no
 * Secret or it holds no such pair. Missing is an empty answer
 * (`--ignore-not-found`), so a first handover prints no NotFound error; a
 * cluster kubectl cannot reach throws. Read with captureStdout: nothing is
 * printed.
 *
 * @param {{ env: NodeJS.ProcessEnv }} args - env carries the cluster's KUBECONFIG
 * @returns {Promise<{ username: string, token: string } | null>}
 */
export async function readGhcrPullSecret({ env }) {
  const out = await runKubectlWithRetry(
    [
      'get',
      'secret',
      GHCR_PULL_SECRET,
      '-n',
      NAMESPACE,
      '--ignore-not-found',
      '-o',
      'jsonpath={.data.\\.dockerconfigjson}',
    ],
    {
      env,
      captureStdout: true,
      secret: true,
      description: `read Secret ${NAMESPACE}/${GHCR_PULL_SECRET}`,
    },
  );
  const data = String(out ?? '').trim();
  if (!data) return null;
  let entry;
  try {
    entry = JSON.parse(Buffer.from(data, 'base64').toString('utf-8'))?.auths?.['ghcr.io'];
  } catch {
    // Not the JSON a dockerconfigjson holds: there is no pair to reuse.
    return null;
  }
  const { username, password } = entry ?? {};
  if (typeof username !== 'string' || !username || typeof password !== 'string' || !password) {
    return null;
  }
  return { username, token: password };
}

/**
 * Put the pull credential in one cluster: for a public package, no Secret
 * (one an earlier run stored is deleted: no later run would check its
 * scopes, and a missing Secret the ServiceAccount names only makes kubelet
 * pull anonymously); nothing when the Secret already holds this pair; else
 * the Secret written whole, its manifest on kubectl's stdin.
 *
 * @param {{ env: NodeJS.ProcessEnv, pull: import('../ghcr-pull.js').GhcrPull }} args - env carries the
 *   cluster's KUBECONFIG; pull is resolveGhcrPull's
 * @returns {Promise<'public' | 'kept' | 'stored'>}
 */
export async function ensureGhcrPullSecretOn({ env, pull }) {
  if (pull?.mode === 'public') {
    await runKubectlWithRetry(
      ['delete', 'secret', GHCR_PULL_SECRET, '-n', NAMESPACE, '--ignore-not-found'],
      {
        env,
        captureStdout: true,
        description: `delete Secret ${NAMESPACE}/${GHCR_PULL_SECRET} (the image is public)`,
      },
    );
    return 'public';
  }
  if (pull?.mode !== 'token') {
    throw new TypeError(
      'ensureGhcrPullSecretOn needs the pull credential resolveGhcrPull resolved',
    );
  }
  const stored = await readGhcrPullSecret({ env });
  if (stored?.username === pull.username && stored?.token === pull.token) return 'kept';
  await replaceWholeSecret({
    env,
    namespace: NAMESPACE,
    name: GHCR_PULL_SECRET,
    manifest: ghcrPullSecretManifest(pull),
  });
  return 'stored';
}

/**
 * The clusters of an environment as places a pull token may be stored: each
 * is read with its own kubeconfig.
 *
 * @param {Array<{ envName: string, kubeconfigPath: string }>} clusters
 * @returns {import('../ghcr-pull.js').PullStore[]}
 */
export function clusterStores(clusters) {
  return clusters.map(({ envName, kubeconfigPath }) => ({
    name: `in ${envName}'s cluster`,
    read: () => readGhcrPullSecret({ env: { ...process.env, KUBECONFIG: kubeconfigPath } }),
  }));
}
