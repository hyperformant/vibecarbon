/**
 * What an earlier vibecarbon copied to GitHub for its push-model deploy.yml,
 * and its removal.
 *
 * Up to v0.54.1, `configure cicd <env>` seeded a GitHub Environment named for
 * each cluster (`prod`, or `prod-primary` and `prod-standby`) with the app's
 * secrets and settings and the cluster's kubeconfig (KUBECONFIG_B64, admin
 * access to the cluster), and dispatched a deploy.yml that applied them from a
 * runner. CI/CD on k8s is pull only now: Flux reads the repo from inside the
 * cluster, `vibecarbon deploy` applies the secrets from .env.local, and
 * nothing reads those copies. They are stale copies of the app's secrets, and
 * one of them is a cluster-admin credential nothing uses, so
 * `configure cicd` removes them (removeRetiredGitopsCopies), once the run's
 * checks pass. `vibecarbon upgrade` removes the workflow file itself
 * (src/upgrade.js, RETIRED_WORKFLOWS in src/lib/shipped-workflows.js).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { spinner } from '../../cli/progress.js';
import { gitSafeEnv } from '../../command.js';
import {
  deleteEmptyEnvironment,
  deleteEnvironmentEntry,
  environmentHasRules,
  listEnvironmentSecretNames,
  listEnvironmentVariables,
} from '../../github-environments.js';
import { isRetiredWorkflow } from '../../shipped-workflows.js';
import { DEPLOY_BRANCH_ENVIRONMENT } from './deploy-branch-guard.js';

/** Each gh call, at most this long: a stalled gh holds up no handover. */
const GH_TIMEOUT_MS = 20_000;

/**
 * The secret every version of the retired seeding wrote into each
 * Environment it made, with the others (uploadKubeconfig, 32afb12d to
 * deac42c2): admin access to the cluster. An Environment that holds it is
 * one `configure cicd` seeded; one without it is not known to be, so nothing
 * in it is touched (a `prod` Environment of the operator's own may well hold
 * a DB_PASSWORD or SMTP_HOST of its own).
 */
const SIGNATURE = 'KUBECONFIG_B64';

/**
 * Every name the retired GitHub Environment seeding ever wrote for deploy.yml
 * (seedEnvironmentSecrets and uploadKubeconfig, fed by deployK8sGitOps and
 * buildPerEnvSecrets, and the TLS re-seed after a failover): the names
 * removeRetiredGitopsCopies may remove, and no others. A name the seeding
 * never wrote is the operator's own.
 *
 * Read from git history, every version of src/lib/deploy/k8s/gitops-deploy.js
 * and src/lib/github-environments.js from 32afb12d to deac42c2 (v0.54.1 has
 * deac42c2's), with the feature keys of every src/lib/config-registry.js
 * version in that range (32afb12d, 075a91df, 932266fe, 0e327785, 717211ef,
 * c30d120c, 14c0895e, 3a000149, 12c76b22, deac42c2). FROZEN: the seeding is
 * gone, so a key the registry or SECRET_KEYS gains later must never widen
 * this list.
 *
 * Left out: three secrets of the stack before 0e327785 and one feature key of
 * its auth server, whose names the terminology census keeps out of src
 * (tests/unit/lib/terminology-census.test.ts). Any Environment that holds
 * them was seeded before 0e327785, so `gh secret list --env` names them for
 * the operator.
 */
const RETIRED_GITOPS_COPIES = Object.freeze({
  secrets: Object.freeze([
    // Every version, 32afb12d to deac42c2.
    'KUBECONFIG_B64',
    'DB_PASSWORD',
    'ADMIN_EMAIL',
    'ADMIN_PASSWORD',
    // Before the lean stack, 32afb12d to f2058f5d (0e327785 dropped them).
    'DB_ENC_KEY',
    'JWT_SECRET',
    'LOGFLARE_API_KEY',
    'PG_META_CRYPTO_KEY',
    'VAULT_ENC_KEY',
    // From 0e327785.
    'BETTER_AUTH_SECRET',
    'METABASE_DB_PASSWORD',
    'N8N_DB_PASSWORD',
    // From 717211ef: the app's own role and its storage pair.
    'APP_DB_PASSWORD',
    'S3_ACCESS_KEY',
    'S3_SECRET_KEY',
    // From 4b02b38d.
    'N8N_ENCRYPTION_KEY',
    // From 6095af55.
    'VIBECARBON_ENV',
    // The registry's feature keys (featureSecretKeys, featureConfigKeys), the
    // union over every version above.
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'STRIPE_PRICE_STARTER',
    'STRIPE_PRICE_PRO',
    'PADDLE_API_KEY',
    'PADDLE_WEBHOOK_SECRET',
    'PADDLE_ENVIRONMENT',
    'PADDLE_PRICE_STARTER',
    'PADDLE_PRICE_PRO',
    'POLAR_ACCESS_TOKEN',
    'POLAR_WEBHOOK_SECRET',
    'POLAR_ORGANIZATION_ID',
    'POLAR_PRICE_STARTER',
    'POLAR_PRICE_PRO',
    'BILLING_PROVIDER',
    'GOOGLE_ENABLED',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'MICROSOFT_ENABLED',
    'MICROSOFT_CLIENT_ID',
    'MICROSOFT_CLIENT_SECRET',
    'MICROSOFT_TENANT_ID',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASS',
    'SMTP_ADMIN_EMAIL',
    'SMTP_SENDER_NAME',
    // From 932266fe.
    'ACME_CA_SERVER',
    'ALLOWED_SSH_IPS',
  ]),
  vars: Object.freeze([
    // Every version.
    'SITE_URL',
    // 32afb12d to 8b3c41f7 (c30d120c dropped it).
    'DNS_PROVIDER',
    // 32afb12d to c198a4fd (e237e3ea dropped it).
    'HCLOUD_NETWORK_ID',
    // From 63717682.
    'BACKUP_SCHEDULE',
    'BACKUP_RETENTION_DAYS',
    // From 8b3c41f7, also written by the failover re-seed.
    'TLS_SNAPSHOT_S3_PREFIX',
    'TLS_CERT_ISSUER',
    'TLS_CERT_EFFECTIVE_ISSUER',
    'TLS_CERT_DNS_NAMES',
    // From 14c0895e.
    'KUBECTL_IMAGE',
    'TRAEFIK_VERSION',
  ]),
});

/**
 * Every workflow GitHub would run for this project, with its path: each
 * .github/workflows/*.yml or *.yaml in the working tree and in the HEAD
 * commit (what a push sends). A project with no commit, or no workflow
 * directory, has fewer; none is an empty list.
 *
 * @param {string} projectDir
 * @returns {Array<{ path: string, text: string }>} `path` relative to the project
 */
export function workflowFiles(projectDir) {
  const rel = '.github/workflows';
  const dir = join(projectDir, rel);
  const isWorkflow = (name) => /\.ya?ml$/.test(name);
  const files = [];
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).filter(isWorkflow)) {
      try {
        files.push({ path: `${rel}/${name}`, text: readFileSync(join(dir, name), 'utf-8') });
      } catch {
        // A directory named *.yml, say: no workflow.
      }
    }
  }
  const git = (args) =>
    execFileSync('git', args, {
      cwd: projectDir,
      env: gitSafeEnv(),
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  let committed = [];
  try {
    committed = git(['ls-tree', '--name-only', 'HEAD', `${rel}/`])
      .split('\n')
      .filter((path) => isWorkflow(path));
  } catch {
    // No commit yet: the working tree's are all there are.
  }
  for (const path of committed) {
    try {
      files.push({ path, text: git(['show', `HEAD:${path}`]) });
    } catch {
      // A submodule or another entry `git show` can't print as a file.
    }
  }
  return files;
}

/**
 * Whether a workflow's text reads this Actions secret or variable by name,
 * `secrets.NAME` or `secrets['NAME']` (`vars.` for a variable). A whole
 * `toJSON(secrets)` is not a read of one: the retired deploy.yml took the
 * cloud tokens out of it.
 *
 * @param {string} text
 * @param {'secrets'|'vars'} context
 * @param {string} name - an Actions secret or variable name, [A-Z0-9_]
 */
export function readsName(text, context, name) {
  return new RegExp(`\\b${context}\\s*(?:\\.\\s*${name}\\b|\\[\\s*['"]${name}['"]\\s*\\])`).test(
    text,
  );
}

/** What a failed gh call said, on one line: its stderr, else its message. */
function ghSaid(err) {
  const said = String(err?.stderr || err?.message || err).trim();
  return said.split('\n').find((line) => line.trim()) ?? 'no reason given';
}

/** `n word`, with an s past one. */
const counted = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** `a`, `a and b`, `a, b and c`. */
const andList = (items) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/**
 * An Environment's entries as one phrase: KUBECONFIG_B64 by name, the rest
 * counted (`prod's KUBECONFIG_B64, 12 more secrets and 9 variables`).
 *
 * @param {string} envName
 * @param {Array<{ kind: 'secrets'|'variables', name: string }>} entries
 */
function describeEntries(envName, entries) {
  const hasSignature = entries.some((e) => e.kind === 'secrets' && e.name === SIGNATURE);
  const secrets = entries.filter((e) => e.kind === 'secrets' && e.name !== SIGNATURE).length;
  const vars = entries.filter((e) => e.kind === 'variables').length;
  const items = [
    ...(hasSignature ? [SIGNATURE] : []),
    ...(secrets > 0 ? [counted(secrets, hasSignature ? 'more secret' : 'secret')] : []),
    ...(vars > 0 ? [counted(vars, 'variable')] : []),
  ];
  return `${envName}'s ${andList(items)}`;
}

/** The gh command that deletes one entry, or the Environment, by hand. */
function deleteCommand({ envName, kind, name }, repo) {
  if (kind === 'environment') return `gh api -X DELETE repos/${repo}/environments/${envName}`;
  const noun = kind === 'secrets' ? 'secret' : 'variable';
  return `gh ${noun} delete ${name} --env ${envName} --repo ${repo}`;
}

/** The entry an example command names: KUBECONFIG_B64 first, then the first. */
const exampleOf = (entries) =>
  entries.find((e) => e.kind === 'secrets' && e.name === SIGNATURE) ?? entries[0];

/**
 * Remove what an earlier vibecarbon copied to GitHub for its push-model
 * deploy.yml: in each GitHub Environment named for a cluster of this
 * environment (`envNames`: the environment and each side), the secrets and
 * variables its seeding wrote (RETIRED_GITOPS_COPIES), KUBECONFIG_B64 among
 * them, a cluster-admin credential nothing uses now. Then the Environment
 * itself, when it is left empty.
 *
 * What it touches, and why that is safe:
 * - only an Environment that holds KUBECONFIG_B64 (SIGNATURE), which every
 *   seeding wrote with the rest. One without it is not known to be
 *   vibecarbon's, so nothing there is touched. Never the deploy branch
 *   lock's own Environment (DEPLOY_BRANCH_ENVIRONMENT);
 * - only the names the seeding wrote. A name it never wrote is the
 *   operator's own;
 * - never one a workflow still reads (workflowFiles, readsName), other than
 *   a copy of the retired deploy.yml exactly as it shipped, which nothing
 *   dispatches and upgrade removes: that one stays, and is named;
 * - KUBECONFIG_B64 last, so a run cut short leaves the signature and the
 *   next run finishes the job;
 * - the Environment only when `configure cicd` made it (it held the
 *   signature, and its name is a cluster's: v0.54.1 made it with a bare PUT)
 *   and it is then empty: no secret, no variable, no protection rule, no
 *   deployment branch policy. Nothing is lost with it: a workflow that names
 *   it gets it back, as GitHub makes any Environment a job names.
 *
 * A 404 on a delete is a copy already gone (a run beside this one took it).
 * Any other failure, a 403 for a token without admin rights say, is said in
 * one warning with the gh command to finish by hand, and stops nothing: the
 * handover does not need these copies gone.
 *
 * @param {{ projectDir: string, owner: string, repo: string, envNames: string[] }} args
 * @returns {Promise<{
 *   removed: string[],
 *   failed: string[],
 *   kept: string[],
 * }>} each entry as `<env>:<NAME>`, and an Environment removed as `<env>`
 */
export async function removeRetiredGitopsCopies({ projectDir, owner, repo, envNames }) {
  const slug = `${owner}/${repo}`;
  const bound = { timeout: GH_TIMEOUT_MS, repo: slug };
  const result = { removed: [], failed: [], kept: [] };
  /** @type {Array<{ envName: string, entries: Array<{ kind: string, name: string }>, environment: boolean }>} */
  const removed = [];
  /** @type {Array<{ envName: string, kind: string, name: string, reason: string }>} */
  const failed = [];
  /** @type {Array<{ envName: string, kind: string, name: string, by: string }>} */
  const kept = [];
  /** @type {Array<{ envName: string, reason: string }>} */
  const unread = [];

  const s = spinner();
  s.start('Looking for what an earlier vibecarbon copied to github for its old deploy workflow');
  try {
    const readers = workflowFiles(projectDir).filter(
      (file) => !isRetiredWorkflow(file.path, file.text),
    );
    for (const envName of [...new Set(envNames)]) {
      if (envName === DEPLOY_BRANCH_ENVIRONMENT) continue;
      let secrets;
      let vars;
      try {
        [secrets, vars] = await Promise.all([
          listEnvironmentSecretNames(envName, bound),
          listEnvironmentVariables(envName, bound),
        ]);
      } catch (err) {
        unread.push({ envName, reason: ghSaid(err) });
        continue;
      }
      if (!secrets.includes(SIGNATURE)) continue;
      const entries = [
        ...RETIRED_GITOPS_COPIES.secrets
          .filter((name) => name !== SIGNATURE && secrets.includes(name))
          .map((name) => ({ kind: 'secrets', name })),
        ...RETIRED_GITOPS_COPIES.vars
          .filter((name) => vars.includes(name))
          .map((name) => ({ kind: 'variables', name })),
        { kind: 'secrets', name: SIGNATURE },
      ];
      const done = { envName, entries: [], environment: false };
      for (const entry of entries) {
        const reader = readers.find((file) =>
          readsName(file.text, entry.kind === 'secrets' ? 'secrets' : 'vars', entry.name),
        );
        if (reader) {
          kept.push({ envName, ...entry, by: reader.path });
          continue;
        }
        try {
          await deleteEnvironmentEntry({ ...bound, envName, ...entry });
          done.entries.push(entry);
        } catch (err) {
          failed.push({ envName, ...entry, reason: ghSaid(err) });
        }
      }
      const untouched = (list) => !list.some((e) => e.envName === envName);
      if (untouched(failed) && untouched(kept)) {
        try {
          const [left, leftVars] = await Promise.all([
            listEnvironmentSecretNames(envName, bound),
            listEnvironmentVariables(envName, bound),
          ]);
          if (
            left.length === 0 &&
            leftVars.length === 0 &&
            (await environmentHasRules({ ...bound, envName })) === false &&
            (await deleteEmptyEnvironment({ ...bound, envName })) === 'deleted'
          ) {
            done.environment = true;
          }
        } catch (err) {
          failed.push({ envName, kind: 'environment', name: envName, reason: ghSaid(err) });
        }
      }
      if (done.entries.length > 0 || done.environment) removed.push(done);
    }
  } finally {
    s.stop(
      removed.length > 0
        ? 'Removed what the old deploy workflow left at github'
        : 'Checked github for what the old deploy workflow left',
    );
  }

  if (removed.length > 0) {
    const parts = removed.map(({ envName, entries, environment }) => {
      const what = entries.length > 0 ? describeEntries(envName, entries) : null;
      const env = environment ? `the ${envName} environment, left empty` : null;
      return andList([what, env].filter(Boolean));
    });
    const tookSignature = removed.some(({ entries }) => entries.some((e) => e.name === SIGNATURE));
    p.log.info(
      `removed what an earlier vibecarbon copied to github for its old deploy workflow, which ` +
        `nothing reads now: ${parts.join('; ')}.` +
        (tookSignature
          ? ` ${SIGNATURE} was a cluster-admin credential nothing uses any more. removing the ` +
            'copy does not revoke it on the cluster: the configure cicd docs say what to do if ' +
            'you think someone else read it.'
          : ''),
    );
  }
  if (failed.length > 0) {
    const reasons = [...new Set(failed.map((f) => f.reason))].join('; ');
    const byEnv = Object.entries(Object.groupBy(failed, (f) => f.envName));
    const what = byEnv.map(([envName, list]) => {
      const entries = list.filter((f) => f.kind !== 'environment');
      const env = list.some((f) => f.kind === 'environment')
        ? [`the ${envName} environment, left empty`]
        : [];
      return andList([...(entries.length > 0 ? [describeEntries(envName, entries)] : []), ...env]);
    });
    const credential = failed.some((f) => f.name === SIGNATURE)
      ? ` ${SIGNATURE} is a cluster-admin credential nothing uses.`
      : '';
    p.log.warn(
      `could not remove ${what.join('; ')} from github (gh said: ${reasons}), so ` +
        `${failed.length === 1 ? 'it stays' : 'they stay'}.${credential} delete them with gh, ` +
        `for example: ${deleteCommand(exampleOf(failed), slug)}`,
    );
  }
  if (kept.length > 0) {
    const by = [...new Set(kept.map((k) => k.by))];
    const what = Object.entries(Object.groupBy(kept, (k) => k.envName)).map(([envName, list]) =>
      describeEntries(envName, list),
    );
    const credential = kept.some((k) => k.name === SIGNATURE)
      ? ` ${SIGNATURE} is a cluster-admin credential, and nothing vibecarbon runs needs it now.`
      : '';
    p.log.warn(
      `kept ${what.join('; ')} at github, copies an earlier vibecarbon made for its old deploy ` +
        `workflow, since ${andList(by)} ${by.length === 1 ? 'reads' : 'read'} them.${credential} ` +
        `once no workflow reads them, run this again, or delete them with gh, for example: ` +
        deleteCommand(exampleOf(kept), slug),
    );
  }
  if (unread.length > 0) {
    p.log.warn(
      `could not read what the github environment ${andList(unread.map((u) => u.envName))} ` +
        `${unread.length === 1 ? 'holds' : 'hold'} (gh said: ` +
        `${[...new Set(unread.map((u) => u.reason))].join('; ')}), so any copy an earlier ` +
        `vibecarbon made there for its old deploy workflow stays, ${SIGNATURE} among them, a ` +
        `cluster-admin credential. look with: gh secret list --env ${unread[0].envName} --repo ${slug}`,
    );
  }

  result.removed = removed.flatMap(({ envName, entries, environment }) => [
    ...entries.map((e) => `${envName}:${e.name}`),
    ...(environment ? [envName] : []),
  ]);
  result.failed = failed.map((f) =>
    f.kind === 'environment' ? f.envName : `${f.envName}:${f.name}`,
  );
  result.kept = kept.map((k) => `${k.envName}:${k.name}`);
  return result;
}
