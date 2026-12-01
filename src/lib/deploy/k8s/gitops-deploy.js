/**
 * The GitOps layer `vibecarbon configure cicd <env>` puts on a running k8s
 * cluster. It is pull only: nothing at GitHub ever connects to the cluster.
 *
 * stale-deploy-ignore: historical context — describes what this file replaced.
 * It replaced the ~2000 LOC imperative `applyKubernetesManifests`, and then
 * the deploy.yml workflow it seeded GitHub Environments for, with
 * deployK8sGitOps, once per environment:
 *   1. Check every cluster of it, the branch Flux follows and the image it
 *      pins, before the first write at GitHub or on a cluster.
 *   2. Point the customer's k8s/ tree at the real owner and repo, commit it,
 *      lock vibecarbon/deploy to main's builds, and push.
 *   3. Hand each cluster to Flux from this machine (handOverCluster in
 *      ./flux-handover.js): install Flux, give it the cluster's own
 *      read-only deploy key, put the app image's pull Secret in place (a
 *      private package's), apply the root GitRepository and Kustomization,
 *      wait for the first sync. A GitHub runner never could: the k8s API
 *      admits only the operator's addresses.
 *
 * The objects Flux leaves to the CLI (the namespace, the backup CronJob and
 * its settings, the vibecarbon-app-secrets / vibecarbon-infra-secrets
 * Secrets, cert-manager, the Traefik CRDs, the TLS Certificate) are applied by
 * every `vibecarbon deploy <env>`, as on a cluster without GitOps, from the
 * operator's own .env.local. Nothing is copied to GitHub for them, and no
 * cloud provider token goes there: `vibecarbon deploy` hands it to the
 * cluster itself (applyCloudSecrets in ./k3s.js).
 *
 * What an earlier vibecarbon copied to GitHub for its push-model deploy.yml
 * (the secrets and variables it seeded into each cluster's GitHub
 * Environment, KUBECONFIG_B64 among them) is removed once the run's checks
 * pass (removeRetiredGitopsCopies in ./retired-gitops-copies.js); the
 * repo's provider token secret is named once per run (noteUnreadTokenSecrets),
 * and `vibecarbon upgrade` removes the workflow file itself.
 * Flux reconciles the rest from the vibecarbon/deploy branch: main's newest
 * green build, with the app image pinned to the digest it pushed (the build
 * workflow's deploy-branch job). A `vibecarbon deploy` on such a cluster
 * builds no image and applies only what Flux leaves it (gitops-cluster.js).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { spinner } from '../../cli/progress.js';
import { gitSafeEnv } from '../../command.js';
import { environmentForStack } from '../../environment-name.js';
import { listRepoSecretNames } from '../../github-environments.js';
import {
  commitThroughHooks,
  GitStepError,
  hooksSkippedNote,
  originRelation,
  pushThroughHooks,
} from '../../project-git.js';
import { isRetiredWorkflow } from '../../shipped-workflows.js';
import { GITHUB_REF_FILES, originGitHubRepo, writeGitHubRefs } from '../../template-edits.js';
import { resolveGhcrPull } from '../ghcr-pull.js';
import { tierOrNull } from '../tier-registry.js';
import {
  DEPLOY_BRANCH_ENVIRONMENT,
  DEPLOY_BRANCH_KEY_SECRET,
  GUARD_UNKNOWN,
  guardDeployBranch,
  NOT_ADMIN,
  readDeployBranchGuard,
} from './deploy-branch-guard.js';
import { assertReadyForFlux, handOverCluster } from './flux-handover.js';
import {
  assertDeployBranchBuilt,
  assertPinnedImageServed,
  clusterStores,
} from './ghcr-pull-secret.js';
import { readFollowedBranch, readGitOps } from './gitops-cluster.js';
import { runKubectlWithRetry } from './k3s.js';
import { readerOf, removeRetiredGitopsCopies, workflowFiles } from './retired-gitops-copies.js';
import { staleSiteUrlReaders, staleSiteUrlRefusal } from './site-url-readers.js';
import {
  describeFluxPlaceholders,
  FLUX_CLUSTER_FILE,
  FLUX_DEPLOY_BRANCH,
  fluxDeclaredReplicas,
  fluxHttpsSource,
  fluxPlaceholders,
  fluxSourceBranch,
} from './unrendered-placeholders.js';

/**
 * Build the operator-facing warning when observability is installed but this
 * gitops deploy won't reconcile it.
 *
 * H-9 isolation keeps observability OUT of k8s/base (it's applied as a separate
 * isolated kustomization by the direct k3s path — see applyK3sManifests). The
 * gitops/Flux path reconciles ONLY k8s/base and its Flux Kustomization for
 * k8s/base/observability is not wired yet (tracked follow-up). So a gitops deploy
 * would otherwise SILENTLY not ship observability — surface it loudly instead.
 *
 * Pure + exported so it's unit-testable without running a real deploy. Returns
 * the warning text, or null when observability isn't installed.
 *
 * @param {string} projectDir
 * @returns {string | null}
 */
export function observabilityGitopsWarning(projectDir) {
  const installed = existsSync(
    join(projectDir, 'k8s', 'base', 'observability', 'kustomization.yaml'),
  );
  if (!installed) return null;
  return (
    'Observability is installed but will NOT be deployed on the gitops/Flux path. ' +
    'For namespace isolation (H-9) it is kept out of k8s/base, and the Flux ' +
    'Kustomization for k8s/base/observability is not wired yet (tracked follow-up). ' +
    'It deploys only via a direct `vibecarbon deploy` (k3s) today. Grafana/Prometheus/Loki ' +
    'will be absent from this gitops deployment until that wiring lands.'
  );
}

/**
 * Resolve the real `{owner, name}` of the deploy target repo.
 *
 * At `vibecarbon create` time both placeholders bake to `projectName`
 * (see src/create.js), producing `ghcr.io/<project>/<project>` image refs
 * and `github.com/<project>/<project>` Flux URLs. Those paths only match
 * reality once `vibecarbon configure` → CI/CD has rewritten them
 * (updateImageReferences). E2E tests (and any user whose repo slug differs)
 * need the real owner/repo wired in at deploy time, which is what this
 * helper handles.
 */
export function resolveOwnerAndRepo(projectDir) {
  try {
    const out = execFileSync(
      'gh',
      ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'],
      {
        env: gitSafeEnv(),
        cwd: projectDir,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
    const [owner, name] = out.split('/');
    if (owner && name) return { owner, name };
  } catch {}
  const origin = originGitHubRepo(projectDir);
  return origin ? { owner: origin.owner, name: origin.repo } : null;
}

/**
 * The files the GitOps deploy points at the real owner and repo: the
 * GitHub-ref files under k8s/, the tree it commits. docker-compose.prod.yml
 * is configure's alone, and rewriting it here would leave it uncommitted.
 */
const GITOPS_REF_FILES = GITHUB_REF_FILES.filter((rel) => rel.startsWith('k8s/'));

/**
 * Refuse, before anything is written or committed, a tree Flux would apply
 * with a `{{TOKEN}}` still in it: Flux cannot fill one, and it reaches the
 * cluster literally (an image of `{{TRAEFIK_IMAGE}}` is an InvalidImageName
 * rollout). Mostly it is a Flux cluster file older than k8s/base, which the
 * new cluster file fixes; a token no cluster file of ours strips has to be
 * replaced where it is.
 *
 * @param {string} projectDir
 */
function refuseFluxPlaceholders(projectDir) {
  const findings = fluxPlaceholders(projectDir);
  if (findings.length === 0) return;
  const steps = [];
  const upgrade = [...new Set(findings.filter((f) => f.upgradeStrips).map((f) => f.via))];
  if (upgrade.length > 0) {
    steps.push(
      `Your ${upgrade.join(' and ')} is older than k8s/base: the one this vibecarbon ships keeps those objects out of Flux's build. ` +
        `Run vibecarbon upgrade and take the new ${upgrade.join(' and ')} (or apply its .upgrade-new)`,
    );
  }
  for (const f of findings.filter((x) => !x.upgradeStrips)) {
    steps.push(`Put the real value in place of ${f.placeholders.join(', ')} in ${f.file}`);
  }
  throw new Error(
    'GitOps deploy stopped before changing anything: Flux applies the committed k8s/ tree as it is and ' +
      `cannot fill placeholders. ${describeFluxPlaceholders(findings).join('; ')}. ` +
      `${steps.join('. ')}. Then run this again.`,
  );
}

/**
 * Refuse a Deployment Flux applies that declares a pod count
 * (fluxDeclaredReplicas): Flux would put it back on every reconcile, over
 * the autoscaler's count, a k8s-ha standby's zero (the standby would run the
 * app) and a restore's scale-down.
 *
 * @param {string} projectDir
 */
function refuseFluxDeclaredReplicas(projectDir) {
  const declared = fluxDeclaredReplicas(projectDir);
  if (declared.length === 0) return;
  const named = declared.map(({ file, name }) => `${name} (${file})`).join(', ');
  throw new Error(
    `${named} ${declared.length === 1 ? 'declares' : 'declare'} replicas:, and flux would put ` +
      'that count back every minute, over the autoscaler, a standby at zero and a restore. ' +
      'vibecarbon writes each count itself: remove the replicas: line, commit it, then run this again',
  );
}

/**
 * Refuse, before anything is written or committed, a Flux cluster file that
 * still clones the repo over https. Its Secret held the deploy workflow's
 * GITHUB_TOKEN, which GitHub revokes when the job ends; the cluster file this
 * vibecarbon ships clones over ssh with the cluster's own deploy key. Only
 * the url differs, so the refusal names the ssh url to put there, and the new
 * cluster file `upgrade -y` saves beside a changed one.
 *
 * @param {string} projectDir
 * @param {string} environment - the cluster (`prod`, `prod-standby`)
 */
function refuseHttpsFluxSource(projectDir, environment) {
  const https = fluxHttpsSource(projectDir);
  if (!https) return;
  throw new Error(
    `${FLUX_CLUSTER_FILE} still has flux read your repo over https, which needs a token github ` +
      `takes back after every workflow run. changing its url: to ${https.ssh} is enough. the new ` +
      'cluster file has that url too: take it with vibecarbon upgrade (upgrade -y may have left it ' +
      `beside yours as ${FLUX_CLUSTER_FILE}.upgrade-new). ` +
      `then rerun vibecarbon configure cicd ${environmentForStack(environment)}`,
  );
}

/**
 * Refuse, before anything is written or committed, a Flux cluster file whose
 * GitRepository follows a branch other than FLUX_DEPLOY_BRANCH. Only that
 * branch carries the app image pinned to the digest of a green build of
 * main: on main the image line names a tag every node resolves from its own
 * cache, so a new build would reach only the nodes that never pulled one.
 * A project with no cluster file is refused elsewhere (applyFluxRoot).
 *
 * @param {string} projectDir
 * @param {string} environment - the cluster (`prod`, `prod-standby`)
 */
function refuseOffBranchFluxSource(projectDir, environment) {
  const branch = fluxSourceBranch(projectDir);
  if (branch === undefined || branch === FLUX_DEPLOY_BRANCH) return;
  throw new Error(
    `${FLUX_CLUSTER_FILE} has flux follow ${branch ? `the ${branch} branch` : 'no branch'}, but your ` +
      `app reaches a cluster through ${FLUX_DEPLOY_BRANCH}: the build of main pins each new image ` +
      `there. set its ref to branch: ${FLUX_DEPLOY_BRANCH}, or take the new cluster file, which ` +
      'has that branch, with vibecarbon upgrade (upgrade -y may have left it beside yours as ' +
      `${FLUX_CLUSTER_FILE}.upgrade-new). ` +
      `then rerun vibecarbon configure cicd ${environmentForStack(environment)}`,
  );
}

/**
 * The build workflow `configure cicd` installs, as the project has it (one
 * of ci-setup.js's CICD_WORKFLOW_FILES, pinned equal in
 * gitops-handover.test.ts; not imported, so this module stays clear of
 * ci-setup's own imports).
 */
export const BUILD_WORKFLOW = '.github/workflows/vibecarbon-build.yml';

/**
 * Refuse, before anything is written or committed, a build workflow with no
 * job that moves FLUX_DEPLOY_BRANCH: one stage 1 installed before that job
 * existed (stage 1 never replaces a workflow that is there), or one changed
 * by hand that `upgrade` left beside a new copy. Its green builds would never
 * make the branch, so the handover's "push to main, wait for the build, run
 * this again" would stop the same way on every rerun. So is one whose job
 * still pushes with the run's GITHUB_TOKEN instead of the key in the
 * DEPLOY_BRANCH_ENVIRONMENT environment: the ruleset this run puts on the
 * branch (deploy-branch-guard.js) refuses that push. A missing workflow is
 * refused too: stage 1 installs it before this runs.
 *
 * @param {string} projectDir
 * @param {string} environment - the cluster (`prod`, `prod-standby`)
 */
function refuseStaleBuildWorkflow(projectDir, environment) {
  const path = join(projectDir, BUILD_WORKFLOW);
  const text = existsSync(path) ? readFileSync(path, 'utf-8').replace(/\r\n/g, '\n') : null;
  const branchLine = new RegExp(
    `^[ \\t]+BRANCH:[ \\t]*["']?${FLUX_DEPLOY_BRANCH}["']?[ \\t]*$`,
    'm',
  );
  const moves = text !== null && /^ {2}deploy-branch:[ \t]*$/m.test(text) && branchLine.test(text);
  const keyed =
    moves &&
    new RegExp(`^ {4}environment:[ \\t]*["']?${DEPLOY_BRANCH_ENVIRONMENT}["']?[ \\t]*$`, 'm').test(
      text,
    ) &&
    text.includes(`secrets.${DEPLOY_BRANCH_KEY_SECRET}`);
  if (keyed) return;
  if (moves) {
    throw new Error(
      `${BUILD_WORKFLOW}'s deploy-branch job pushes ${FLUX_DEPLOY_BRANCH} with the run's ` +
        `GITHUB_TOKEN, which the lock this command puts on that branch refuses, so a green build ` +
        'of main would never move it. take the new workflow, which pushes with a key only a ' +
        'build of main can read, with vibecarbon upgrade (if you changed yours, upgrade -y ' +
        `leaves the new one beside it as ${BUILD_WORKFLOW}.upgrade-new to merge), then commit ` +
        `and push it to main. then rerun vibecarbon configure cicd ${environmentForStack(environment)}`,
    );
  }
  // Gone altogether, upgrade does not bring it back to a project whose
  // manifest never turned CI/CD on: configure cicd is what installs it.
  if (text === null) {
    throw new Error(
      `${BUILD_WORKFLOW} is missing, so a green build of main never moves ` +
        `${FLUX_DEPLOY_BRANCH} and flux would have nothing to run. configure cicd installs it ` +
        'again and names what to commit and push to main: ' +
        `vibecarbon configure cicd ${environmentForStack(environment)}`,
    );
  }
  throw new Error(
    `${BUILD_WORKFLOW} has no deploy-branch job, so a green ` +
      `build of main never moves ${FLUX_DEPLOY_BRANCH} and flux would have nothing to run. take ` +
      'the new workflow with vibecarbon upgrade (if you changed yours, upgrade -y leaves the new ' +
      `one beside it as ${BUILD_WORKFLOW}.upgrade-new to merge), then commit and push it to main. ` +
      `then rerun vibecarbon configure cicd ${environmentForStack(environment)}`,
  );
}

/**
 * Refuse, before anything is written, committed or asked for, a project Flux
 * could not run as it is: a tree it would apply with a `{{TOKEN}}` still in
 * it (refuseFluxPlaceholders), one that still reads the app's address from
 * the shared ConfigMap (site-url-readers.js), a Deployment that declares a
 * pod count Flux would keep putting back, a cluster file that still clones over https
 * (refuseHttpsFluxSource), a build workflow that never moves
 * FLUX_DEPLOY_BRANCH (refuseStaleBuildWorkflow), or a cluster file that
 * follows another branch (refuseOffBranchFluxSource). All read local files only
 * and change nothing, so `configure cicd <env>` runs this before the
 * firewall gate and the pull token ask, and deployK8sGitOps runs it again
 * first thing for any other caller.
 *
 * @param {string} projectDir
 * @param {{ environment: string }} opts - the cluster or the environment
 *   (`prod`, `prod-standby`), named in the rerun command
 */
export function refuseUnreadyGitopsProject(projectDir, { environment }) {
  refuseFluxPlaceholders(projectDir);
  // Flux applies k8s/base from the branch as it is: one that still reads
  // the app's address from the shared ConfigMap would start the app on the
  // placeholder there.
  const staleAddress = staleSiteUrlRefusal(staleSiteUrlReaders(join(projectDir, 'k8s', 'base')));
  if (staleAddress) throw new Error(staleAddress);
  refuseFluxDeclaredReplicas(projectDir);
  refuseHttpsFluxSource(projectDir, environment);
  refuseStaleBuildWorkflow(projectDir, environment);
  refuseOffBranchFluxSource(projectDir, environment);
}

/**
 * Commit the k8s/ tree, through the project's own hooks
 * (src/lib/project-git.js): what they print stays off the spinner and is
 * shown only if the commit stops. Local only; the push sends it.
 *
 * @param {string} cwd - the project
 * @param {string} message - the commit message
 * @param {string} rerun - the command that does this again
 * @returns {{ committed: boolean,
 *   relation: ReturnType<typeof originRelation> }} whether a new commit was
 *   made, and where origin's main stands against HEAD after it
 *   (originRelation): `same` needs no push, and `behind`, `diverged` or
 *   `unknown` would have the push refused
 * @throws {GitStepError} when the commit stopped
 */
function commitManifests(cwd, message, rerun) {
  // Stage and commit only k8s/: anything else the builder has staged stays
  // staged and out of the deploy commit.
  execFileSync('git', ['add', 'k8s/'], { cwd, env: gitSafeEnv() });

  // `git diff --cached --quiet` exits 0 if nothing under k8s/ is staged, 1 if
  // something is.
  const committed = (() => {
    try {
      execFileSync('git', ['diff', '--cached', '--quiet', '--', 'k8s/'], {
        cwd,
        env: gitSafeEnv(),
      });
      return false;
    } catch {
      return true;
    }
  })();

  if (committed) commitThroughHooks(cwd, message, { rerun, paths: ['k8s/'] });
  // With no new commit, HEAD may still be ahead of origin (a commit an
  // earlier run made and could not push), so look before skipping. A rerun
  // that changed nothing pushes nothing once origin's main is HEAD already,
  // so it does not sit through the pre-push test suite again. A look that
  // fails (null) leaves it to the push.
  return { committed, relation: originRelation(cwd, 'main') };
}

/** Where origin's main stands that a push of HEAD would be refused. */
const PUSH_REFUSED = new Set(['behind', 'diverged', 'unknown']);

/** The full sha of the project's HEAD. */
const headOf = (cwd) =>
  execFileSync('git', ['rev-parse', 'HEAD'], { cwd, env: gitSafeEnv(), encoding: 'utf-8' }).trim();

/**
 * The repo-level Actions secrets an earlier deployK8sGitOps wrote for its
 * push-model deploy workflow (seedOrgSecrets), v0.39.15 to v0.50.1: the
 * operator's HETZNER_API_TOKEN, each DNS_PROVIDERS row's token, and the
 * object-storage pair as S3_ACCESS_KEY and S3_SECRET_KEY, a key that reaches
 * the backups and state buckets. v0.51 and v0.52 wrote HETZNER_API_TOKEN
 * alone. FROZEN, read from those tags: the seeding is gone, so a provider
 * added later never widens it. They may also be names an operator set for a
 * workflow of their own, so they are only ever named, never deleted.
 */
const RETIRED_REPO_SECRETS = Object.freeze([
  'HETZNER_API_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'DIGITALOCEAN_API_TOKEN',
  'LINODE_API_TOKEN',
  'VULTR_API_TOKEN',
  'SCALEWAY_SECRET_KEY',
  'S3_ACCESS_KEY',
  'S3_SECRET_KEY',
]);

/** Each gh call a note makes, at most this long: a stalled gh holds up no setup for advice. */
const NOTE_GH_TIMEOUT_MS = 20_000;

/**
 * Say once, without deleting anything, which token and key secrets the repo
 * still holds at GitHub that no workflow reads: RETIRED_REPO_SECRETS, which
 * an earlier vibecarbon wrote there, and the environment's own token
 * variable (ProviderClass.TOKEN_ENV), should one be there. A secret a
 * workflow still reads (workflowFiles, readerOf: by name, or every name at
 * once) is not named: that one is the operator's own. A copy of the retired
 * deploy.yml exactly as it shipped reads nothing, as for the removal of the
 * Environment copies: nothing dispatches it, and upgrade removes it, so the
 * secrets are named even before that removal is committed. Names only:
 * `gh secret list` returns no value. A list that fails says nothing, since
 * the note is only advice.
 *
 * @param {{
 *   projectDir: string,
 *   ProviderClass: typeof import('../../providers/base.js').BaseProvider,
 * }} args
 * @returns {Promise<string[]>} the secrets it named
 */
export async function noteUnreadTokenSecrets({ projectDir, ProviderClass }) {
  const candidates = [
    ...new Set([...RETIRED_REPO_SECRETS, ProviderClass.TOKEN_ENV].filter(Boolean)),
  ];
  let listed;
  try {
    listed = await listRepoSecretNames({ timeout: NOTE_GH_TIMEOUT_MS });
  } catch {
    return [];
  }
  const readers = workflowFiles(projectDir).filter(
    (file) => !isRetiredWorkflow(file.path, file.text),
  );
  const unread = candidates.filter(
    (name) => listed.includes(name) && !readerOf(readers, { kind: 'secrets', name }),
  );
  if (unread.length === 0) return [];
  const one = unread.length === 1;
  const it = one ? 'it' : 'them';
  p.log.info(
    [
      `your repo still has ${one ? `a ${unread[0]} actions secret` : `${andList(unread)} actions secrets`}, ` +
        `and no workflow in .github/workflows reads ${it}. an earlier vibecarbon copied ` +
        `${one ? 'one by that name' : 'ones by those names'} there for its old deploy workflow; ` +
        '`vibecarbon deploy` hands your cloud API token to the cluster itself and puts no copy at ' +
        `github any more, so ${one ? 'that copy is' : 'those copies are'} one more place a ` +
        `token or key lives, and nothing keeps ${it} current. ${one ? 'it' : 'they'} may also ` +
        `be ${one ? 'a name' : 'names'} you set yourself, so this command leaves ${it} alone. ` +
        `delete ${it} when you like with:`,
      ...unread.map((name) => `gh secret delete ${name}`),
    ].join('\n'),
  );
  return unread;
}

/** `a`, `a and b`, `a, b and c`. */
const andList = (items) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/**
 * The branch each side Flux already runs follows (readFollowedBranch), keyed
 * by stack; a side Flux does not run is absent, and one whose branch could
 * not be read is null.
 *
 * @typedef {Map<string, string | null>} FluxRuns
 */

/**
 * "<names> <verb> <branch> there", one clause per branch the sides follow,
 * so a cluster an older vibecarbon handed over (following main) is never
 * said to follow vibecarbon/deploy.
 *
 * @param {string[]} names - sides Flux already runs
 * @param {FluxRuns} fluxRuns
 * @param {(names: string, branch: string) => string} clause
 * @returns {string[]}
 */
function followingClauses(names, fluxRuns, clause) {
  /** @type {Map<string, string[]>} */
  const byBranch = new Map();
  for (const name of names) {
    const branch = fluxRuns.get(name) ?? 'the branch it had';
    byBranch.set(branch, [...(byBranch.get(branch) ?? []), name]);
  }
  return [...byBranch].map(([branch, group]) => clause(andList(group), branch));
}

/**
 * The first line of a refusal that stops deployK8sGitOps before any cluster
 * write: what it left on each cluster, which is nothing, and which of them
 * Flux already runs from an earlier handover, with the branch it keeps
 * following there. The reason comes on the next line, so its command still
 * ends its line.
 *
 * @param {Array<{ envName: string }>} sides
 * @param {FluxRuns} fluxRuns
 * @returns {string}
 */
function clustersUnchangedLine(sides, fluxRuns) {
  const running = sides.filter((side) => fluxRuns.has(side.envName)).map((s) => s.envName);
  const fresh = sides.filter((side) => !fluxRuns.has(side.envName)).map((s) => s.envName);
  const parts = [
    ...followingClauses(
      running,
      fluxRuns,
      (names, branch) =>
        `flux already runs ${names} from an earlier handover and keeps following ${branch} there`,
    ),
    ...(fresh.length > 0
      ? [`${andList(fresh)} ${fresh.length === 1 ? 'is' : 'are'} not handed to flux yet`]
      : []),
  ];
  const where = sides.length === 1 ? sides[0].envName : 'either cluster';
  return `nothing on ${where} changed: ${parts.join(', and ')}.`;
}

/**
 * The first line of a handover that stopped part way: each side's state.
 * The sides handed over already run FLUX_DEPLOY_BRANCH; the one that failed
 * is said by the step it stopped at (handOverCluster's `handoverStep`) and
 * whether Flux ran it before; the sides after it were not touched.
 *
 * @param {{ sides: Array<{ envName: string }>, handed: string[], failed: string,
 *   step: string | undefined, fluxRuns: FluxRuns }} args
 * @returns {string}
 */
function handoverStopLine({ sides, handed, failed, step, fluxRuns }) {
  const sentences = [];
  if (handed.length > 0) {
    sentences.push(`flux has ${andList(handed)} and runs ${FLUX_DEPLOY_BRANCH} there.`);
  }
  const ran = fluxRuns.has(failed);
  const was = fluxRuns.get(failed) ?? 'the branch it had';
  const states = {
    install: ran
      ? `flux on ${failed} keeps following ${was} with the key it had`
      : `${failed} is not handed to flux yet, though flux may be partly installed there`,
    key: ran
      ? `flux on ${failed} keeps following ${was}, with the key it had or its new one`
      : `flux is installed on ${failed} but not handed the app yet`,
    pull: ran
      ? `flux on ${failed} has its new key and keeps following ${was}`
      : `flux is installed on ${failed} with its key but not handed the app yet`,
    root: `flux on ${failed} has its new key, and may already follow ${FLUX_DEPLOY_BRANCH} there`,
    sync:
      `flux on ${failed} has its new key and follows ${FLUX_DEPLOY_BRANCH}, but has not ` +
      'finished applying it',
    counts:
      `flux has ${failed} and runs ${FLUX_DEPLOY_BRANCH}, but the pod counts vibecarbon keeps ` +
      'were not put back there',
  };
  sentences.push(`${states[step] ?? `${failed} may be partly handed to flux`}.`);
  const after = sides.slice(sides.findIndex((side) => side.envName === failed) + 1);
  const running = after.filter((side) => fluxRuns.has(side.envName)).map((s) => s.envName);
  const fresh = after.filter((side) => !fluxRuns.has(side.envName)).map((s) => s.envName);
  sentences.push(
    ...followingClauses(
      running,
      fluxRuns,
      (names, branch) =>
        `${names} ${names.includes(' and ') ? 'were' : 'was'} not touched: flux keeps ` +
        `following ${branch} there.`,
    ),
  );
  if (fresh.length > 0) {
    sentences.push(
      `${andList(fresh)} ${fresh.length === 1 ? 'is' : 'are'} not handed to flux yet.`,
    );
  }
  return sentences.join(' ');
}

/**
 * GitOps on an environment's running clusters: point k8s/ at the real owner
 * and repo, commit and push it, lock FLUX_DEPLOY_BRANCH to main's builds,
 * then hand each cluster (one, or a k8s-ha pair, primary first) to Flux and
 * wait for its first sync.
 *
 * Every check that can refuse the run comes before the first write at GitHub
 * or on any cluster, for every side at once:
 *   1. the project (refuseUnreadyGitopsProject): local files only;
 *   2. each cluster, read only: deployed by this version (assertReadyForFlux),
 *      and whether Flux already runs it (readGitOps) and on which branch
 *      (readFollowedBranch), for what a refusal says;
 *   3. the deploy commit, made here and not pushed, and origin's main: one
 *      with commits this checkout lacks would refuse the push, so it is
 *      refused here;
 *   4. whether the build already has its key (readDeployBranchGuard);
 *   5. when main already has the commit, the branch: there, made by the
 *      build, from main's commit or a later one (assertDeployBranchBuilt);
 *      then the pull credential (resolveGhcrPull: each cluster's stored
 *      token, or an ask), and the image the branch pins, served to it
 *      (assertPinnedImageServed).
 * Then the writes: the lock (guardDeployBranch), the push, and each cluster
 * (handOverCluster). Between the push and the first cluster, the branch and
 * its image are checked once more: the one check that can only run after
 * GitHub changed, since the push's own build is what makes the branch (and
 * the run that first locks it deletes one no build made). On a run that
 * pushes, the pull credential is asked for there, after the branch is read:
 * that run usually stops at the branch until the build is green, so asking
 * before it would ask twice. It still runs before any cluster write.
 *
 * A stop before any cluster write starts with what each cluster holds
 * (clustersUnchangedLine), never "not handed to flux" for a side Flux already
 * runs; one during the handovers says each side's state (handoverStopLine).
 *
 * A refusal at 5 sets the lock up first only when the read at 4 said, for
 * certain, that the key is not there: the build the refusal says to wait for
 * needs it. With the key in place, a refused run changes nothing at GitHub,
 * and the lock on a run that goes on keeps that key, so a build running now
 * still moves the branch. A read GitHub could not answer refuses, with
 * nothing changed, and says to run again.
 *
 * @param {object} args
 * @param {string} args.projectDir - customer repo root
 * @param {string} args.environment - the environment ("prod"), named in the
 *   rerun commands and the deploy commit
 * @param {string} args.projectName
 * @param {Array<{ envName: string, kubeconfigPath: string, role?: 'primary' | 'standby' }>} args.sides -
 *   each cluster to hand over: its stack ("prod", or "prod-primary" /
 *   "prod-standby"), the kubeconfig fetched from it, and its role in a k8s-ha
 *   pair (gitopsTargets; a standby's counts are held at zero after the
 *   handover). Handed over by role, the primary first.
 * @param {string} [args.githubOwner] - the repo's owner, when origin cannot say
 * @param {string} [args.githubRepo] - the repo's name, when origin cannot say
 * @param {boolean} [args.skipCi] - mark the deploy commit [skip ci]
 * @param {string | null} [args.domain] - the environment's domain: the app on
 *   each cluster must have `https://<domain>` as its address before Flux takes
 *   it over (assertReadyForFlux)
 * @returns {Promise<{ committed: boolean, pushed: boolean, handed: string[] }>} whether
 *   a new deploy commit was made, whether a push went to origin (a rerun can
 *   push a commit an earlier run made), and each side Flux now has. A stop
 *   during the handovers carries `handed` too: the sides done before it.
 */
export async function deployK8sGitOps(args) {
  const { projectDir, environment, projectName, skipCi = false, domain = null } = args;
  const rerun = `vibecarbon configure cicd ${environment}`;
  // The primary first, whatever order the stacks come in: after a failover
  // the `-standby` stack is the primary.
  const sides = [...args.sides].sort(
    (a, b) => Number(a.role === 'standby') - Number(b.role === 'standby'),
  );

  // 1. Before anything is written or committed: a tree Flux would apply with
  // a token in it, and a cluster file that clones over https or follows
  // another branch, fail here.
  refuseUnreadyGitopsProject(projectDir, { environment });

  // H-9: loudly warn (before any spinner) if observability is installed — the
  // gitops path won't reconcile it until its Flux wiring lands (tracked follow-up).
  const obsWarning = observabilityGitopsWarning(projectDir);
  if (obsWarning) {
    p.log.warn(obsWarning);
  }

  // Flux GitRepository URL + every ghcr.io image ref bakes in owner/repo at
  // create time as <project>/<project>. Rewrite to the real pair before we
  // commit, otherwise Flux source-controller 403s cloning the nonexistent
  // github.com/<project>/<project> and Kustomizations never reconcile.
  const resolvedRepo = args.githubOwner && args.githubRepo ? null : resolveOwnerAndRepo(projectDir);
  const owner = args.githubOwner || resolvedRepo?.owner;
  const repo = args.githubRepo || resolvedRepo?.name || projectName;
  if (!owner) {
    throw new Error(
      `GitOps deploy: could not resolve GitHub owner for ${projectDir}. ` +
        `Run 'gh repo view' or 'git remote get-url origin' and ensure origin points at github.com.`,
    );
  }

  const s = spinner();
  const names = andList(sides.map((side) => side.envName));

  // 2. Every cluster, read only, before any is touched: one an older deploy
  // left would start the app on the wrong address under Flux, and which ones
  // Flux already runs, and on which branch, is what a stop below must say.
  /** @type {FluxRuns} */
  const fluxRuns = new Map();
  s.start(`Checking that ${names} can go to flux`);
  for (const side of sides) {
    try {
      await assertReadyForFlux({
        envName: side.envName,
        kubeconfigPath: side.kubeconfigPath,
        domain,
      });
      const env = { ...process.env, KUBECONFIG: side.kubeconfigPath };
      if (await readGitOps({ env, kubectl: runKubectlWithRetry })) {
        fluxRuns.set(side.envName, await readFollowedBranch({ env, kubectl: runKubectlWithRetry }));
      }
    } catch (err) {
      s.error(`${side.envName} cannot go to flux yet`);
      throw err;
    }
  }
  s.stop('Deployed by this version, ready for flux');
  /** A stop before any cluster write, with what each cluster holds said first. */
  const refused = (err) =>
    Object.assign(new Error(`${clustersUnchangedLine(sides, fluxRuns)}\n${err.message}`), {
      cause: err,
    });

  // 3. Point the repo's k8s/ at the real owner and repo, and commit it here.
  // The image itself is the build workflow's to pin: its deploy-branch job
  // writes the digest of each green build of main into FLUX_DEPLOY_BRANCH,
  // which Flux follows. The db StatefulSet is NOT rendered here: its values
  // are per-cluster, so it stays with the CLI's deploy and the Flux base
  // Kustomization drops it from its build (k8s/flux/clusters/*/vibecarbon.yaml).
  s.start('Rendering manifests for GitOps deploy');
  writeGitHubRefs(projectDir, { projectName, owner, repo, files: GITOPS_REF_FILES });
  s.stop('Manifests rendered');
  // git runs synchronously here, so the spinner holds still while the
  // project's pre-commit hook runs: the line says so up front. What git and
  // the hooks print is shown only when a step stops, above the line that
  // says which one and what to do.
  s.start('Committing the k8s/ tree (your git hooks run first: lint)');
  const skipCiStr = skipCi ? ' [skip ci]' : '';
  const commitMsg = `deploy(${environment}): k8s/ for flux @ ${new Date().toISOString()}${skipCiStr}`;
  let made;
  try {
    made = commitManifests(projectDir, commitMsg, rerun);
  } catch (err) {
    if (!(err instanceof GitStepError)) throw err;
    s.error('the k8s/ tree was not committed');
    if (err.output.trim()) p.log.message(err.output.trimEnd());
    throw refused(err);
  }
  const needsPush = made.relation !== 'same';
  if (made.committed) s.stop('Committed the k8s/ tree');
  else if (needsPush) s.stop('Tree already clean, with a commit origin does not have yet');
  else s.stop('Tree already clean, and origin main has it, nothing to push');
  // Origin's main has commits this checkout lacks: the push would be
  // refused, after the lock. Said now, before any write, and with no lock:
  // there is no build to wait for until the push goes through.
  if (PUSH_REFUSED.has(made.relation)) {
    throw refused(
      new Error(
        "origin's main has commits this checkout does not, so the push of the k8s/ tree would " +
          'be refused. pull them first, then run this again:\n' +
          `git pull --rebase origin main\n${rerun}`,
      ),
    );
  }
  // A look that failed (null: it would have had to ask for a login, it
  // timed out, or no network) is not refused: the look never asks, and the
  // push does, as it always did (project-git.js noPromptVars). A push that
  // then fails stops with its own line; the lock and the copies removed
  // before it are what every later run wants anyway.
  // What origin's main will have: the branch Flux follows must be built from
  // it or a later commit, never from main's older k8s/.
  const pushed = headOf(projectDir);

  // 4. Whether the build already has its key, read before any write: a
  // refusal below sets the lock up only where it is certainly missing, and
  // the lock keeps a key a running build holds.
  let guard;
  try {
    guard = await readDeployBranchGuard({ owner, repo, environment });
  } catch (err) {
    // Someone without admin rights: asking an admin is the way on, and a
    // rerun would stop here again.
    if (err?.code === NOT_ADMIN) throw refused(err);
    if (err?.code !== GUARD_UNKNOWN) throw err;
    throw refused(
      new Error(
        `${err.message}, so nothing changed at github either. try again in a minute: ${rerun}`,
        { cause: err },
      ),
    );
  }
  const keep = guard.inPlace ? { store: guard.store, keyId: guard.keyId } : null;

  /**
   * Stop on a refusal from a check before the writes. The build the refusal
   * waits for needs the lock's key, so where the read found none it is set
   * up first; otherwise nothing at GitHub changes. A lock that stops too
   * keeps the refusal's reason, with its own after it.
   */
  const refuseBeforeWrites = async (err) => {
    if (!guard.inPlace) {
      try {
        await lockDeployBranch({ owner, repo, environment, keep: null });
      } catch (lockErr) {
        throw refused(
          new Error(
            `${err.message}\nthe lock on ${FLUX_DEPLOY_BRANCH} that the build needs for that ` +
              `stopped too: ${lockErr.message}`,
            { cause: err },
          ),
        );
      }
    }
    throw refused(err);
  };
  /**
   * What the clusters pull a private app image with, once for every side:
   * both sides of k8s-ha get the same token, so the operator is asked at
   * most once, and not at all for a public package or a token a cluster
   * already holds that still passes the checks. The handover stores it on
   * each cluster, so a later run asks nothing.
   */
  const resolvePull = async () => {
    try {
      return await resolveGhcrPull({
        owner,
        repo,
        projectName,
        envName: environment,
        stores: clusterStores(
          sides.map(({ envName, kubeconfigPath }) => ({ envName, kubeconfigPath })),
        ),
        keptAs: 'in the cluster as ghcr-pull-secret',
      });
    } catch (err) {
      throw refused(err);
    }
  };
  /** The image the branch pins, asked with the pull credential. */
  const checkImage = async (pull, digest, stop) => {
    s.start('Checking that ghcr.io serves the image it pins');
    try {
      await assertPinnedImageServed({ owner, repo, pull, environment, digest });
    } catch (err) {
      s.error(`ghcr.io does not serve the image ${FLUX_DEPLOY_BRANCH} pins`);
      await stop(err);
    }
    s.stop('ghcr.io serves it');
  };

  // 5. With nothing new for main, the branch, the credential and the image
  // can all be checked now, before any write: a build from this commit or a
  // later one may have made the branch already.
  let ghcrPull = null;
  if (!needsPush) {
    s.start(`Reading ${FLUX_DEPLOY_BRANCH} on ${owner}/${repo}`);
    let built;
    try {
      built = await assertDeployBranchBuilt({ owner, repo, environment, pushed });
    } catch (err) {
      s.error(`${FLUX_DEPLOY_BRANCH} is not ready for flux`);
      await refuseBeforeWrites(err);
    }
    s.stop(`${FLUX_DEPLOY_BRANCH} is built from ${pushed.slice(0, 7)} or later`);
    ghcrPull = await resolvePull();
    await checkImage(ghcrPull, built.digest, refuseBeforeWrites);
  }

  // The writes. First the lock, before the push: the build that push starts
  // needs its key to make the branch. A key the build has already is kept.
  try {
    await lockDeployBranch({ owner, repo, environment, keep });
  } catch (err) {
    throw refused(err);
  }

  // What an earlier vibecarbon copied to GitHub for its push-model deploy
  // workflow, a cluster-admin kubeconfig among it: nothing reads it now.
  // Here, with the other writes at GitHub, so a refused run leaves it too;
  // a failure is said and stops nothing.
  await removeRetiredGitopsCopies({
    projectDir,
    owner,
    repo,
    envNames: [environment, ...sides.map((side) => side.envName)],
    rerun,
  });

  if (needsPush) {
    s.start('Pushing the k8s/ tree (your pre-push hook runs first: your tests)');
    try {
      pushThroughHooks(projectDir, 'main', { rerun });
    } catch (err) {
      if (!(err instanceof GitStepError)) throw err;
      s.error('the k8s/ tree did not reach origin');
      if (err.output.trim()) p.log.message(err.output.trimEnd());
      throw refused(err);
    }
    s.stop(made.committed ? 'Pushed new deploy commit' : 'Pushed what origin did not have');
  }
  const skipped =
    made.committed || needsPush
      ? hooksSkippedNote(projectDir, { committed: made.committed })
      : null;
  if (skipped) p.log.warn(skipped);

  // The branch and its image once more, after the lock and the push, before
  // any cluster: the push's build is what makes the branch from this commit,
  // so a run that pushed stops here until it is green. That run asks for the
  // pull credential only once the branch is there.
  s.start(`Checking ${FLUX_DEPLOY_BRANCH} once more`);
  let built;
  try {
    built = await assertDeployBranchBuilt({ owner, repo, environment, pushed });
  } catch (err) {
    s.error(`${FLUX_DEPLOY_BRANCH} is not ready for flux`);
    throw refused(err);
  }
  s.stop(`${FLUX_DEPLOY_BRANCH} is built from ${pushed.slice(0, 7)} or later`);
  ghcrPull ??= await resolvePull();
  await checkImage(ghcrPull, built.digest, (err) => {
    throw refused(err);
  });

  // Each cluster handed to Flux from here, the primary first. The firewall
  // admits the operator's address, so this machine reaches the k8s API where
  // a GitHub runner never could. Flux clones the repo the refs were just
  // pointed at, with a deploy key on that repo. What a step warns of and
  // carries on past is printed once the spinner is done, so no line lands
  // under it.
  const handed = [];
  for (const side of sides) {
    const warnings = [];
    const sayWarnings = () => {
      for (const line of warnings) p.log.warn(line);
    };
    s.start(`handing ${side.envName} to flux`);
    try {
      await handOverCluster({
        projectDir,
        envName: side.envName,
        kubeconfigPath: side.kubeconfigPath,
        owner,
        repo,
        ghcrPull,
        role: side.role ?? 'primary',
        warn: (line) => warnings.push(line),
      });
    } catch (err) {
      s.error(`flux has not finished taking over ${side.envName}`);
      sayWarnings();
      const state = handoverStopLine({
        sides,
        handed,
        failed: side.envName,
        step: err?.handoverStep,
        fluxRuns,
      });
      throw Object.assign(new Error(`${state}\n${err?.message ?? err}`), {
        cause: err,
        handed: [...handed],
      });
    }
    handed.push(side.envName);
    s.stop(
      `flux has ${side.envName} and runs ${FLUX_DEPLOY_BRANCH}, so from here on a push to main deploys once its build is green`,
    );
    sayWarnings();
  }

  return { committed: made.committed, pushed: needsPush, handed };
}

/** What a bug in the code throws: a crash, unlike every stop deployK8sGitOps explains. */
const BUG_ERRORS = [TypeError, ReferenceError, SyntaxError, RangeError];

/**
 * Whether an error deployK8sGitOps threw is one of its stops: a refusal, or a
 * failure it says the cause and the next step of (each cluster's state
 * first). The caller prints it and exits 1; it is not a crash, and a crash
 * report would carry the domain, the app's address and the cluster names in
 * its message. An error a bug threw, here or as the cause of one, is a crash.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isGitopsStop(err) {
  let e = err;
  for (let depth = 0; e && depth < 8; depth++) {
    if (BUG_ERRORS.some((Bug) => e instanceof Bug)) return false;
    e = /** @type {{ cause?: unknown }} */ (e).cause;
  }
  return err instanceof Error;
}

/**
 * The error a crash report gets for one that is not a stop (isGitopsStop):
 * the innermost bug in its cause chain, never the stop that wraps it, whose
 * message names each cluster's stack (`prod-primary`) and may name the
 * domain. A bug thrown bare is itself; anything else is passed on as it is.
 *
 * @param {unknown} err
 * @returns {unknown}
 */
export function gitopsBug(err) {
  let bug = null;
  let e = err;
  for (let depth = 0; e && depth < 8; depth++) {
    if (BUG_ERRORS.some((Bug) => e instanceof Bug)) bug = e;
    e = /** @type {{ cause?: unknown }} */ (e).cause;
  }
  return bug ?? err;
}

/**
 * The lock on FLUX_DEPLOY_BRANCH (guardDeployBranch), with its spinner: what
 * it says is printed once the spinner is done. A lock that stops throws, and
 * nothing after it runs.
 *
 * @param {{ owner: string, repo: string, environment: string,
 *   keep: { store: 'environment'|'repository', keyId: number } | null }} args - keep: the
 *   build's key, found in place before any write (readDeployBranchGuard)
 */
async function lockDeployBranch({ owner, repo, environment, keep }) {
  const lines = [];
  const sayLines = () => {
    for (const [level, line] of lines) p.log[level](line);
  };
  const s = spinner();
  s.start(`Locking ${FLUX_DEPLOY_BRANCH} on ${owner}/${repo} to builds of main`);
  let guarded;
  try {
    guarded = await guardDeployBranch({
      owner,
      repo,
      environment,
      keep,
      info: (line) => lines.push(['info', line]),
      warn: (line) => lines.push(['warn', line]),
    });
  } catch (err) {
    s.error(`${FLUX_DEPLOY_BRANCH} was not locked`);
    sayLines();
    throw err;
  }
  const key = guarded.kept ? 'the key it has' : 'a new key';
  s.stop(
    guarded.locked
      ? `Only a build of main can move ${FLUX_DEPLOY_BRANCH}, with ${key}`
      : `The build has ${key}, but ${FLUX_DEPLOY_BRANCH} is not locked here (below)`,
  );
  sayLines();
}

/**
 * The clusters of an environment, by stack name, each with its CURRENT role:
 * a k8s-ha env has `<env>-primary` and `<env>-standby`, and a failover swaps
 * which stack is primary (envConfig.ha.primary.stack); any other env has
 * one, the primary. The names are the GitHub Environments an earlier
 * vibecarbon seeded for its deploy.yml, too (noteLeftoverGitopsCopies).
 *
 * @param {string} envName
 * @param {object} envConfig
 * @returns {Array<{ suffix: 'primary'|'standby'|null, envName: string, role: 'primary'|'standby' }>}
 */
export function gitopsTargets(envName, envConfig) {
  // The recorded shape (`kubernetes` plus `ha.enabled`), read through the
  // tier registry: a literal mode here once missed every real k8s-ha record.
  if (tierOrNull(envConfig) !== 'k8s-ha') return [{ suffix: null, envName, role: 'primary' }];
  const primaryStack = envConfig.ha?.primary?.stack ?? `${envName}-primary`;
  const roleOf = (stack) => (stack === primaryStack ? 'primary' : 'standby');
  return ['primary', 'standby'].map((suffix) => ({
    suffix,
    envName: `${envName}-${suffix}`,
    role: roleOf(`${envName}-${suffix}`),
  }));
}
