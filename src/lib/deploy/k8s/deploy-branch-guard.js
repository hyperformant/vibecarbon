/**
 * Who can move vibecarbon/deploy, the branch Flux applies: only a build of
 * main. `configure cicd <env>` sets this up once per run (guardDeployBranch),
 * after every check that can refuse the run and before its push to main, so
 * the build that push starts can make the branch the handover waits for.
 *
 * Three things at GitHub, each made or put right on every run:
 * - a write deploy key titled DEPLOY_BRANCH_KEY_TITLE, new every run. Its
 *   private half goes only into the Actions secret DEPLOY_BRANCH_KEY_SECRET
 *   of the environment DEPLOY_BRANCH_ENVIRONMENT, and it reaches gh on
 *   stdin, never argv or disk; this process keeps no copy. Then every other
 *   key with that title is removed, as rotateFluxDeployKey does for Flux's.
 * - that environment, which only main may deploy to: custom branch policies,
 *   one policy, `main`, of type branch. The build workflow's deploy-branch
 *   job names it, so only a run on main gets the key.
 * - a repository ruleset on refs/heads/vibecarbon/deploy (creation, update,
 *   deletion, non_fast_forward) whose only bypass is a deploy key. Found by
 *   its name and updated in place, never made twice.
 *
 * Why a GITHUB_TOKEN can't be the gate: anyone with write access gets one
 * with `contents: write` by pushing a workflow on a branch of their own, and
 * every GITHUB_TOKEN push is the same GitHub Actions actor. A ruleset that
 * lets that actor through lets every writer through. A deploy key can't be
 * had that way: its private half sits in an environment only main reaches.
 * (The `DeployKey` bypass covers every write deploy key on the repo, so one
 * that isn't ours is named once.)
 *
 * Where GitHub won't lock the branch (a private repo on the free plan gets
 * neither rulesets nor environments), main can't be protected either, so
 * nothing is lost: the run says so in one line and goes on, with the key in
 * a repo secret, the one place a job there can read it. The workflow is the
 * same everywhere: it reads the secret by name, and an environment's copy
 * wins over the repo's. Where main IS protected and the lock can't be made,
 * the run stops instead of leaving a way around main's review.
 */

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import * as p from '@clack/prompts';
import { runCommandAsync } from '../../command.js';
import { addDeployKey, listDeployKeys, sshField } from './flux-deploy-key.js';
import { FLUX_DEPLOY_BRANCH } from './unrendered-placeholders.js';

/** The Actions environment that holds the key; only main may deploy to it. */
export const DEPLOY_BRANCH_ENVIRONMENT = 'vibecarbon-deploy';

/** The secret the deploy-branch job pushes with (the private half). */
export const DEPLOY_BRANCH_KEY_SECRET = 'VIBECARBON_DEPLOY_KEY';

/** The title that marks a deploy key as this one, apart from Flux's `vibecarbon flux <cluster>`. */
export const DEPLOY_BRANCH_KEY_TITLE = 'vibecarbon deploy branch';

/** The ruleset's name, the one thing that finds it again on a rerun. */
export const DEPLOY_BRANCH_RULESET = 'vibecarbon deploy branch';

/** The one branch whose builds may move FLUX_DEPLOY_BRANCH. */
const SOURCE_BRANCH = 'main';

/** How long one gh call may take before it counts as hung. */
const GH_TIMEOUT_MS = 60_000;

/**
 * @param {string[]} args
 * @param {string} [input] - stdin: a request body, or the secret's value
 */
const gh = (args, input) =>
  runCommandAsync(['gh', ...args], {
    cleanEnv: true,
    silent: true,
    timeout: GH_TIMEOUT_MS,
    ...(input !== undefined && { input }),
  });

/** What a failed gh call said, on one line: its stderr, else its message. */
function why(err) {
  const said = String(err?.stderr || err?.message || err).trim();
  return said.split('\n').find((line) => line.trim()) ?? 'no reason given';
}

/** Whether a failed gh call was GitHub answering one of these HTTP statuses. */
const answered = (err, ...codes) =>
  codes.some((code) => new RegExp(`HTTP ${code}\\b`).test(String(err?.stderr ?? '')));

/** gh `--jq '... | @json'` output, one JSON object per line. */
function jsonLines(out, what) {
  return String(out ?? '')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`gh did not answer with ${what}`);
      }
    });
}

/** A uint32, big-endian, as the OpenSSH key format writes counts. */
function uint32(n) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n);
  return out;
}

/**
 * A new ed25519 pair for the deploy-branch job. The private half is in
 * OpenSSH's own format (`openssh-key-v1`, no passphrase), because the
 * runner's ssh reads no other format of an ed25519 key: OpenSSH 9.6 refuses
 * the PKCS8 PEM Flux's key uses ("invalid format"). The public half is the
 * OpenSSH line GitHub takes.
 *
 * @returns {{ privateKey: string, publicKey: string }}
 */
export function generateDeployBranchKeyPair() {
  const { privateKey } = generateKeyPairSync('ed25519');
  const { d, x } = privateKey.export({ format: 'jwk' });
  const seed = Buffer.from(String(d), 'base64url');
  const pub = Buffer.from(String(x), 'base64url');
  const type = Buffer.from('ssh-ed25519');
  const publicBlob = Buffer.concat([sshField(type), sshField(pub)]);
  // The private section: a check number twice, the key, and the comment,
  // padded 1, 2, 3... to the cipher's block size (8 with no cipher).
  const check = randomBytes(4);
  const unpadded = Buffer.concat([
    check,
    check,
    sshField(type),
    sshField(pub),
    sshField(Buffer.concat([seed, pub])),
    sshField(Buffer.from(DEPLOY_BRANCH_KEY_TITLE)),
  ]);
  const padding = Buffer.from(
    Array.from({ length: (8 - (unpadded.length % 8)) % 8 }, (_, i) => i + 1),
  );
  const none = Buffer.from('none');
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    sshField(none),
    sshField(none),
    sshField(Buffer.alloc(0)),
    uint32(1),
    sshField(publicBlob),
    sshField(Buffer.concat([unpadded, padding])),
  ]);
  const lines = body.toString('base64').match(/.{1,70}/g) ?? [];
  return {
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicKey: `ssh-ed25519 ${publicBlob.toString('base64')}`,
  };
}

/**
 * The ruleset: nobody creates, moves, force-pushes or deletes
 * FLUX_DEPLOY_BRANCH, but a deploy key may. `actor_id` is null because
 * GitHub takes no id for a DeployKey bypass: it covers every write deploy
 * key on the repo.
 */
export function deployBranchRuleset() {
  return {
    name: DEPLOY_BRANCH_RULESET,
    target: 'branch',
    enforcement: 'active',
    conditions: { ref_name: { include: [`refs/heads/${FLUX_DEPLOY_BRANCH}`], exclude: [] } },
    rules: [
      { type: 'creation' },
      { type: 'update' },
      { type: 'deletion' },
      { type: 'non_fast_forward' },
    ],
    bypass_actors: [{ actor_id: null, actor_type: 'DeployKey', bypass_mode: 'always' }],
  };
}

/**
 * Stop a run by someone who can't manage the repo before it changes
 * anything: the deploy key, the environment and the ruleset all need admin.
 * An answer that says nothing either way goes on, and the first write says.
 *
 * @param {{ owner: string, repo: string, rerun: string }} args
 */
async function assertRepoAdmin({ owner, repo, rerun }) {
  let admin;
  try {
    admin = String(
      (await gh(['api', `repos/${owner}/${repo}`, '--jq', '.permissions.admin'])) ?? '',
    ).trim();
  } catch (err) {
    throw new Error(
      `github would not say what you may change on ${owner}/${repo} (${why(err)}), so nothing ` +
        `was changed there or handed to flux. try again in a minute: ${rerun}`,
    );
  }
  if (admin === 'false') {
    throw new Error(
      `keeping ${FLUX_DEPLOY_BRANCH} to main's builds needs admin rights on ${owner}/${repo}: ` +
        'it adds a deploy key, an environment and a ruleset there. ask an admin to give you ' +
        `admin, or to run ${rerun}`,
    );
  }
}

/**
 * The environment, with exactly one deployment branch policy: `main`, of
 * type branch. Any other policy on it is removed, so no other branch can
 * reach the key. Throws when GitHub won't keep the policy.
 *
 * @param {{ owner: string, repo: string }} args
 */
async function ensureDeployEnvironment({ owner, repo }) {
  const path = `repos/${owner}/${repo}/environments/${DEPLOY_BRANCH_ENVIRONMENT}`;
  const custom = String(
    (await gh(
      [
        'api',
        '-X',
        'PUT',
        path,
        '--input',
        '-',
        '--jq',
        '.deployment_branch_policy.custom_branch_policies',
      ],
      JSON.stringify({
        deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      }),
    )) ?? '',
  ).trim();
  if (custom !== 'true') throw new Error('github kept no branch policy on it');
  const policies = jsonLines(
    await gh([
      'api',
      `${path}/deployment-branch-policies`,
      '--paginate',
      '--jq',
      '.branch_policies[] | {id, name, type} | @json',
    ]),
    'its branch policies',
  );
  let kept = false;
  for (const policy of policies) {
    const isMain = policy?.name === SOURCE_BRANCH && (policy.type ?? 'branch') === 'branch';
    if (isMain && !kept) {
      kept = true;
      continue;
    }
    if (!Number.isSafeInteger(policy?.id))
      throw new Error('gh did not answer with its branch policies');
    await gh(['api', '-X', 'DELETE', `${path}/deployment-branch-policies/${policy.id}`]);
  }
  if (!kept) {
    await gh([
      'api',
      '-X',
      'POST',
      `${path}/deployment-branch-policies`,
      '-f',
      `name=${SOURCE_BRANCH}`,
      '-f',
      'type=branch',
      '--jq',
      '.id',
    ]);
  }
}

/**
 * The ruleset, found by its name among the repo's own (an organization's
 * are listed too, and left alone) and updated in place, or made once.
 *
 * @param {{ owner: string, repo: string }} args
 * @returns {Promise<{ id: number, created: boolean }>}
 */
async function ensureDeployRuleset({ owner, repo }) {
  const listed = jsonLines(
    await gh([
      'api',
      `repos/${owner}/${repo}/rulesets`,
      '--paginate',
      '--jq',
      '.[] | {id, name, source_type} | @json',
    ]),
    'its rulesets',
  );
  const ours = listed.find(
    (r) => r?.source_type === 'Repository' && r.name === DEPLOY_BRANCH_RULESET,
  );
  const body = JSON.stringify(deployBranchRuleset());
  const out = ours
    ? await gh(
        [
          'api',
          '-X',
          'PUT',
          `repos/${owner}/${repo}/rulesets/${ours.id}`,
          '--input',
          '-',
          '--jq',
          '.id',
        ],
        body,
      )
    : await gh(
        ['api', '-X', 'POST', `repos/${owner}/${repo}/rulesets`, '--input', '-', '--jq', '.id'],
        body,
      );
  const id = Number(String(out ?? '').trim());
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('github did not answer with its id');
  return { id, created: !ours };
}

/**
 * Whether main is protected: classic branch protection, or any active rule
 * from a ruleset (the repo's or its organization's). A main that doesn't
 * exist yet has no classic protection; a read that fails otherwise throws.
 *
 * @param {{ owner: string, repo: string }} args
 * @returns {Promise<boolean>}
 */
async function readMainProtected({ owner, repo }) {
  try {
    const classic = String(
      (await gh([
        'api',
        `repos/${owner}/${repo}/branches/${SOURCE_BRANCH}`,
        '--jq',
        '.protected',
      ])) ?? '',
    ).trim();
    if (classic === 'true') return true;
  } catch (err) {
    if (!answered(err, 404)) throw err;
  }
  const rules = String(
    (await gh([
      'api',
      `repos/${owner}/${repo}/rules/branches/${SOURCE_BRANCH}`,
      '--paginate',
      '--jq',
      '.[] | .type',
    ])) ?? '',
  )
    .split('\n')
    .filter((line) => line.trim());
  return rules.length > 0;
}

/**
 * `gh secret` argv for the key's secret: the environment's, or the repo's.
 *
 * @param {'set'|'delete'} verb
 * @param {{ owner: string, repo: string, store: 'environment'|'repository' }} args
 */
const secretArgv = (verb, { owner, repo, store }) => [
  'secret',
  verb,
  DEPLOY_BRANCH_KEY_SECRET,
  '--repo',
  `${owner}/${repo}`,
  ...(store === 'environment' ? ['--env', DEPLOY_BRANCH_ENVIRONMENT] : []),
];

/**
 * Make sure only a build of main can move FLUX_DEPLOY_BRANCH (see the
 * header), and give that build a new key. Nothing here touches a cluster.
 *
 * Order: admin first, so a run that can't finish changes nothing. Then the
 * environment and the ruleset, and only then, when either could not be
 * made, main's protection decides: protected stops before any key exists;
 * unprotected says why in one line (`info`) and goes on with the key in a
 * repo secret. Then the key: added, its secret written, and the copy in the
 * other place removed; then every other key with its title, as Flux's
 * rotation does. A removal that fails only warns: the secret already holds
 * the new key, and the old private half is no longer kept. With the branch
 * locked, any other write deploy key is named once (`warn`): GitHub lets it
 * move the branch too.
 *
 * @param {{ owner: string, repo: string, environment: string,
 *   info?: (line: string) => void, warn?: (line: string) => void }} args -
 *   environment is the one named in the rerun command (`prod`)
 * @returns {Promise<{ locked: boolean, store: 'environment'|'repository',
 *   keyId: number, removed: number[] }>}
 */
export async function guardDeployBranch({
  owner,
  repo,
  environment,
  info = (line) => p.log.info(line),
  warn = (line) => p.log.warn(line),
}) {
  const slug = `${owner}/${repo}`;
  const rerun = `vibecarbon configure cicd ${environment}`;
  await assertRepoAdmin({ owner, repo, rerun });

  const failed = [];
  try {
    await ensureDeployEnvironment({ owner, repo });
  } catch (err) {
    failed.push(`the ${DEPLOY_BRANCH_ENVIRONMENT} environment (${why(err)})`);
  }
  try {
    await ensureDeployRuleset({ owner, repo });
  } catch (err) {
    failed.push(`the ruleset on ${FLUX_DEPLOY_BRANCH} (${why(err)})`);
  }
  const locked = failed.length === 0;
  if (!locked) {
    const missing = failed.join(' or ');
    const keep = failed.length === 1 ? 'keeps' : 'keep';
    let mainProtected;
    try {
      mainProtected = await readMainProtected({ owner, repo });
    } catch (err) {
      throw new Error(
        `github would not set up ${missing}, which ${keep} ${FLUX_DEPLOY_BRANCH} to main's builds, ` +
          `and could not say whether main is protected on ${slug} (${why(err)}). so nothing was ` +
          `handed to flux, rather than leave that branch open. try again in a minute: ${rerun}`,
      );
    }
    if (mainProtected) {
      throw new Error(
        `main is protected on ${slug}, but github would not set up ${missing}, which ${keep} ` +
          `${FLUX_DEPLOY_BRANCH} to main's builds. without ${failed.length === 1 ? 'it' : 'them'} ` +
          'anyone who can push a branch ' +
          "could change what flux runs and skip main's review, so nothing was handed to flux. " +
          `fix what github said, then run this again: ${rerun}`,
      );
    }
    info(
      `${FLUX_DEPLOY_BRANCH} is not locked to main's builds on ${slug}: github would not set up ` +
        `${missing}. main is not protected either, so anyone who can push to main can already ` +
        'change what flux runs, and nothing is lost. the build keeps its key in a repo secret ' +
        'here. a private repo gets rulesets and environments on github pro, team or ' +
        `enterprise, and a public one on any plan. to lock both, protect main there, then run ${rerun}`,
    );
  }

  const store = locked ? 'environment' : 'repository';
  const { privateKey, publicKey } = generateDeployBranchKeyPair();
  let keyId;
  try {
    keyId = await addDeployKey({
      owner,
      repo,
      title: DEPLOY_BRANCH_KEY_TITLE,
      publicKey,
      readOnly: false,
    });
  } catch (err) {
    // GitHub answers 404, not 403, to a user who may not manage the repo's keys.
    if (answered(err, 404)) {
      throw new Error(
        `adding a deploy key to ${slug} needs admin rights on the repo. ` +
          `ask an admin to give you admin, or to run ${rerun}`,
      );
    }
    throw new Error(
      `github would not add the "${DEPLOY_BRANCH_KEY_TITLE}" deploy key to ${slug} ` +
        `(${why(err)}), so ${FLUX_DEPLOY_BRANCH} still moves with the key it had, if any, and ` +
        `nothing was handed to flux. run this again: ${rerun}`,
    );
  }
  try {
    await gh(secretArgv('set', { owner, repo, store }), privateKey);
  } catch (err) {
    throw new Error(
      `github took the new "${DEPLOY_BRANCH_KEY_TITLE}" deploy key on ${slug} but not the ` +
        `secret that holds it (${why(err)}), so ${FLUX_DEPLOY_BRANCH} still moves with the key ` +
        `it had, if any. the next run replaces both: ${rerun}`,
    );
  }

  // One copy only: the environment's would win over a stale repo one, and a
  // repo one would be readable from every branch. Where GitHub won't do
  // environments here (403) or there is none (404), there is no copy to
  // remove, and none a job could read.
  const other = locked ? 'repository' : 'environment';
  try {
    await gh(secretArgv('delete', { owner, repo, store: other }));
  } catch (err) {
    if (!answered(err, 404, ...(other === 'environment' ? [403] : []))) {
      const where =
        other === 'environment' ? `the ${DEPLOY_BRANCH_ENVIRONMENT} environment` : 'the repo';
      warn(
        `the build has its new key, but an older copy of ${DEPLOY_BRANCH_KEY_SECRET} in ${where} ` +
          `on ${slug} was not removed (${why(err)}). remove it with: gh secret delete ` +
          `${DEPLOY_BRANCH_KEY_SECRET} --repo ${slug}` +
          (other === 'environment' ? ` --env ${DEPLOY_BRANCH_ENVIRONMENT}` : ''),
      );
    }
  }

  const removed = [];
  let keys;
  try {
    keys = await listDeployKeys({ owner, repo, access: true });
  } catch (err) {
    warn(
      `the build has its new deploy key, but the deploy keys on ${slug} could not be listed ` +
        `(${why(err)}), so any old "${DEPLOY_BRANCH_KEY_TITLE}" key is still there. it opens ` +
        'nothing now that the secret holds the new one, and the next configure cicd removes it. ' +
        'to remove it now, find its id with gh repo deploy-key list',
    );
    return { locked, store, keyId, removed };
  }
  const failedRemovals = [];
  for (const key of keys) {
    if (key.title !== DEPLOY_BRANCH_KEY_TITLE || key.id === keyId) continue;
    try {
      await gh(['api', '-X', 'DELETE', `repos/${owner}/${repo}/keys/${key.id}`]);
      removed.push(key.id);
    } catch (err) {
      failedRemovals.push(why(err));
    }
  }
  if (failedRemovals.length > 0) {
    warn(
      `the build has its new deploy key, but an old "${DEPLOY_BRANCH_KEY_TITLE}" key on ${slug} ` +
        `was not removed (${[...new Set(failedRemovals)].join('; ')}). it opens nothing now that ` +
        'the secret holds the new one, and the next configure cicd removes it. to remove it now, ' +
        'find its id with gh repo deploy-key list',
    );
  }
  const writers = keys.filter(
    (key) => key.title !== DEPLOY_BRANCH_KEY_TITLE && key.readOnly === false,
  );
  if (locked && writers.length > 0) {
    const one = writers.length === 1;
    warn(
      `github lets every deploy key with write access move ${FLUX_DEPLOY_BRANCH}, and ${slug} ` +
        `has ${one ? 'one more' : `${writers.length} more`}: ` +
        `${writers.map((key) => `${JSON.stringify(key.title)} (id ${key.id})`).join(', ')}. ` +
        `${one ? 'it' : 'each'} can change what flux runs without a build of main, so remove ` +
        `any you do not need: gh repo deploy-key delete <id>`,
    );
  }
  return { locked, store, keyId, removed };
}
