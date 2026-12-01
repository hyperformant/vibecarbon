/**
 * Who can move vibecarbon/deploy, the branch Flux applies: only a build of
 * main. `configure cicd <env>` reads first whether the build already has its
 * key (readDeployBranchGuard), before any write. It sets the lock up once per
 * run (guardDeployBranch), after every check that can refuse the run and
 * before its push to main, so the build that push starts can make the branch
 * the handover waits for. A run refused before then sets it up only when the
 * read said, for certain, that the key is not in place, since the build the
 * refusal says to wait for needs it; with it in place, a refused run changes
 * nothing here, and a read GitHub could not answer refuses with nothing
 * changed.
 *
 * Four things at GitHub, each made or put right on every run:
 * - a write deploy key titled DEPLOY_BRANCH_KEY_TITLE. A run whose read found
 *   it in place, the one key with that title, keeps it: a build already
 *   running holds it, and a new key would leave that build unable to move
 *   the branch. Two or more with that title (one a failed or raced earlier
 *   run left) can each move the branch, and which one the secret holds can't
 *   be read, so that run, like one that found none, makes a new one:
 *   its private half goes only into the Actions secret
 *   DEPLOY_BRANCH_KEY_SECRET of the environment DEPLOY_BRANCH_ENVIRONMENT,
 *   and it reaches gh on stdin, never argv or disk; this process keeps no
 *   copy. Then every other key with that title is removed, as
 *   rotateFluxDeployKey does for Flux's.
 * - that environment, which only main may deploy to: custom branch policies,
 *   one policy, `main`, of type branch. The build workflow's deploy-branch
 *   job names it, so only a run on main gets the key.
 * - a repository ruleset on refs/heads/vibecarbon/deploy (creation, update,
 *   deletion, non_fast_forward) whose only bypass is a deploy key. Found by
 *   its name and updated in place, never made twice. The run that first
 *   makes it deletes the branch first; unless GitHub then confirms the
 *   branch is gone (a 404), it takes the ruleset off again and stops:
 *   before the key exists no build can make that branch, so one already
 *   there was pushed by someone else, and Flux must never be handed it.
 * - the repo variable DEPLOY_BRANCH_GATE_VARIABLE, which turns the build's
 *   deploy-branch job on, so a project that never ran `configure cicd` (a
 *   compose one) names no environment and pushes no branch.
 *
 * Why a GITHUB_TOKEN can't be the gate: anyone with write access gets one
 * with `contents: write` by pushing a workflow on a branch of their own, and
 * every GITHUB_TOKEN push is the same GitHub Actions actor. A ruleset that
 * lets that actor through lets every writer through. A deploy key can't be
 * had that way: its private half sits in an environment only main reaches.
 * (The `DeployKey` bypass covers every write deploy key on the repo, so one
 * that isn't ours is named once.)
 *
 * Where the repo's plan lacks a part, GitHub says so with a 403 asking to
 * "Upgrade to GitHub Pro or make this repository public" (planRefused). A
 * private repo on GitHub Free answers that to rulesets and to branch
 * protection, though it has environments (probed live on an organization's
 * repo, 2026-12-01): the branch can't be locked there, and neither can main,
 * so nothing is lost. The run says so in one line and goes on, with the key
 * still in the environment, so only main's build holds it. Only when the
 * plan refuses the environment itself does the key go into a repo secret
 * of the same name, the one place a job there can read it; the workflow is
 * the same everywhere, since it reads the secret by name and an
 * environment's copy wins over the repo's. Where main IS protected and the
 * plan refuses a part, the run stops instead of leaving a way around main's
 * review. Any other failure stops the run too: a busy GitHub must never move
 * the key out of the environment.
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

/**
 * The repo variable that turns the build's deploy-branch job on (`'true'`):
 * only a repo `configure cicd` set up runs the job.
 */
export const DEPLOY_BRANCH_GATE_VARIABLE = 'VIBECARBON_GITOPS';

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

/**
 * Whether a failed gh call was GitHub saying this repo's plan lacks the
 * feature: 403, "Upgrade to GitHub Pro or make this repository public to
 * enable this feature." Told apart from every other 403, which stops.
 */
const planRefused = (err) =>
  answered(err, 403) &&
  /upgrade to github pro|make this repository public/i.test(String(err?.stderr ?? ''));

/** The error for a vibecarbon/deploy the first lock could not confirm gone. */
const RACED = 'DEPLOY_BRANCH_RACED';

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

/** The error code of a run by someone without admin rights on the repo. */
export const NOT_ADMIN = 'DEPLOY_BRANCH_NOT_ADMIN';

/** `.permissions.admin` for the signed-in user, as gh prints it: `true`, `false` or nothing. */
const readRepoAdmin = async ({ owner, repo }) =>
  String((await gh(['api', `repos/${owner}/${repo}`, '--jq', '.permissions.admin'])) ?? '').trim();

/** Why a run by someone without admin rights stops, and who can finish it. */
const notAdmin = ({ owner, repo, rerun }) =>
  Object.assign(
    new Error(
      `keeping ${FLUX_DEPLOY_BRANCH} to main's builds needs admin rights on ${owner}/${repo}: ` +
        'it adds a deploy key, an environment and a ruleset there. ask an admin to give you ' +
        `admin, or to run ${rerun}`,
    ),
    { code: NOT_ADMIN },
  );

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
    admin = await readRepoAdmin({ owner, repo });
  } catch (err) {
    throw new Error(
      `github would not say what you may change on ${owner}/${repo} (${why(err)}), so nothing ` +
        `was changed there or handed to flux. try again in a minute: ${rerun}`,
    );
  }
  if (admin === 'false') throw notAdmin({ owner, repo, rerun });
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

/** The git ref API path of FLUX_DEPLOY_BRANCH. */
const deployRef = (owner, repo, kind) =>
  `repos/${owner}/${repo}/git/${kind}/heads/${FLUX_DEPLOY_BRANCH}`;

/** The repo's own rulesets, as id, name and source_type. */
async function listRulesets({ owner, repo }) {
  return jsonLines(
    await gh([
      'api',
      `repos/${owner}/${repo}/rulesets`,
      '--paginate',
      '--jq',
      '.[] | {id, name, source_type} | @json',
    ]),
    'its rulesets',
  );
}

/** Whether a listed ruleset is ours: the repo's own, by its name. */
const isOurs = (r) => r?.source_type === 'Repository' && r.name === DEPLOY_BRANCH_RULESET;

/** A ruleset id gh printed, or null when it printed none that can be used. */
function rulesetId(out) {
  const id = Number(String(out ?? '').trim());
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * The ruleset, found by its name among the repo's own (an organization's
 * are listed too, and left alone) and updated in place, or made once.
 *
 * The run that makes it deletes FLUX_DEPLOY_BRANCH first (gone already, a
 * 404 or 422, is fine): no build of main can make that branch before this
 * run gives it a key, so one that is there was pushed by a writer, or by an
 * older workflow, and the handover would give it to Flux. Before the
 * ruleset, because its deletion rule binds admins too. Then the branch is
 * read once more, and only a 404 counts as gone. Back means something else
 * can push it (another write deploy key, or a push at that very moment); a
 * read that fails otherwise, or a POST that names no ruleset id, leaves it
 * unchecked. Either way the ruleset just made comes off again (by its id,
 * or by its name when GitHub named no id), so the next run takes this path
 * once more and deletes the branch first, rather than finding the ruleset
 * and keeping the branch; then the run stops (an error with code RACED). If
 * that delete fails, the stop says to delete the ruleset by hand, and why.
 *
 * @param {{ owner: string, repo: string, rerun: string }} args
 * @returns {Promise<{ id: number, created: boolean }>}
 */
async function ensureDeployRuleset({ owner, repo, rerun }) {
  const slug = `${owner}/${repo}`;
  const ours = (await listRulesets({ owner, repo })).find(isOurs);
  const body = JSON.stringify(deployBranchRuleset());
  if (ours) {
    const id = rulesetId(
      await gh(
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
      ),
    );
    if (id === null) throw new Error('github did not answer with its id');
    return { id, created: false };
  }

  try {
    await gh(['api', '-X', 'DELETE', deployRef(owner, repo, 'refs')]);
  } catch (err) {
    if (!answered(err, 404, 422)) throw err;
  }
  const id = rulesetId(
    await gh(
      ['api', '-X', 'POST', `repos/${owner}/${repo}/rulesets`, '--input', '-', '--jq', '.id'],
      body,
    ),
  );
  // Only a 404 says the branch is gone; anything else leaves it in doubt.
  let doubt = null;
  let back = false;
  if (id === null) {
    doubt =
      `github made the lock on ${FLUX_DEPLOY_BRANCH} on ${slug} without saying which ruleset ` +
      'it is, so the branch could not be checked, and nothing was handed to flux';
  } else {
    try {
      await gh(['api', deployRef(owner, repo, 'ref'), '--jq', '.ref']);
      back = true;
      doubt =
        `${FLUX_DEPLOY_BRANCH} came back on ${slug} the moment its lock was made, so something ` +
        'else can push it: another deploy key with write access, or someone pushing at that ' +
        'very moment. nothing was handed to flux';
    } catch (err) {
      if (!answered(err, 404)) {
        doubt =
          `github did not confirm that ${FLUX_DEPLOY_BRANCH} was gone on ${slug} once its lock ` +
          `was made (${why(err)}), so nothing was handed to flux`;
      }
    }
  }
  if (doubt === null) return { id, created: true };

  let message;
  try {
    const made =
      id !== null ? [id] : (await listRulesets({ owner, repo })).filter(isOurs).map((r) => r.id);
    for (const rid of made) {
      await gh(['api', '-X', 'DELETE', `repos/${owner}/${repo}/rulesets/${rid}`]);
    }
    message = back
      ? `${doubt}, and the lock was taken off again, so the next run starts clean and deletes ` +
        'the branch before it locks it. check the deploy keys on the repo (gh repo ' +
        `deploy-key list), then run this again: ${rerun}`
      : `${doubt}. the lock was taken off again, since a branch github did not confirm was gone ` +
        'must not stay behind it, so the next run starts clean and deletes the branch before ' +
        `it locks it. run this again: ${rerun}`;
  } catch (err) {
    message =
      `${doubt}. the lock could not be taken off again (${why(err)}), and while it stays, ` +
      'the next run keeps that branch instead of deleting it first. delete the ' +
      `"${DEPLOY_BRANCH_RULESET}" ruleset in the repo's settings, check the deploy keys on ` +
      `the repo (gh repo deploy-key list), then run this again: ${rerun}`;
  }
  throw Object.assign(new Error(message), { code: RACED });
}

/**
 * Whether main is protected: classic branch protection, or any active rule
 * from a ruleset (the repo's or its organization's). A main that doesn't
 * exist yet has no classic protection, and a plan that refuses rulesets
 * (planRefused) has no rules on main; a read that fails otherwise throws.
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
    if (!answered(err, 404) && !planRefused(err)) throw err;
  }
  let rules;
  try {
    rules = String(
      (await gh([
        'api',
        `repos/${owner}/${repo}/rules/branches/${SOURCE_BRANCH}`,
        '--paginate',
        '--jq',
        '.[] | .type',
      ])) ?? '',
    );
  } catch (err) {
    if (!planRefused(err)) throw err;
    return false;
  }
  return rules.split('\n').some((line) => line.trim());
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
 * The one line for a repo whose plan lacks part of the lock, while main is
 * not protected either: what is open, why that loses nothing, where the key
 * is, and what would lock both.
 *
 * @param {{ slug: string, rerun: string, envOk: boolean, rulesetOk: boolean }} args
 */
function unlockedLine({ slug, rerun, envOk, rulesetOk }) {
  const open = rulesetOk
    ? `${FLUX_DEPLOY_BRANCH} has its ruleset on ${slug}, but this repo's github plan offers no ` +
      'environments, so the build keeps its key in a repo secret, which a workflow on any ' +
      `branch can read, and with it move ${FLUX_DEPLOY_BRANCH}.`
    : `${FLUX_DEPLOY_BRANCH} is not locked to main's builds on ${slug}: this repo's github plan ` +
      'offers no rulesets or branch protection, so anyone who can push a branch can push it.';
  const key = rulesetOk
    ? ''
    : envOk
      ? " the key the build pushes with is still main's alone, in the " +
        `${DEPLOY_BRANCH_ENVIRONMENT} environment.`
      : ' it offers no environments either, so the build keeps its key in a repo secret, which a ' +
        'workflow on any branch can read.';
  const lacks = [...(rulesetOk ? [] : ['rulesets']), ...(envOk ? [] : ['environments'])];
  return (
    `${open}${key} main is not protected either, so anyone who can push to main can already ` +
    `change what flux runs, and nothing is lost. a private repo gets ${lacks.join(' and ')} on ` +
    'github pro, team or enterprise, and a public one on any plan. to lock both, protect main ' +
    `there, then run ${rerun}`
  );
}

/** The error code of a read GitHub could not answer (readDeployBranchGuard). */
export const GUARD_UNKNOWN = 'DEPLOY_BRANCH_GUARD_UNKNOWN';

/**
 * Whether a build of main can already move FLUX_DEPLOY_BRANCH without this
 * run, and where its key's secret is: the gate variable reads `true`, the
 * key's secret is there (in the environment, or the repo where the plan
 * offers no environments), and exactly one deploy key has
 * DEPLOY_BRANCH_KEY_TITLE, with write access. Two or more with that title is
 * not in place: each can move the branch, and GitHub never says which public
 * key the secret's private half matches, so only a new key leaves one known
 * key. Read only: GETs of names and flags, never a secret's value (GitHub
 * returns none).
 *
 * Whether the signed-in user may manage the repo is read first: the lock
 * needs admin on every run, and GitHub hides the deploy keys from anyone
 * else (a 404), so a teammate with write access is told to ask an admin,
 * never to try again. A run whose `admin` reads `false` throws with `code`
 * NOT_ADMIN; one GitHub says nothing of goes on, as assertRepoAdmin does.
 *
 * Only a definite answer counts. A 404 is "not there". The environment's
 * secret answering the plan's 403 (planRefused) is no environment, as the
 * guard's own delete treats it, so the repo secret is read next. Any other
 * failure (a 5xx, a 403 of another kind, a timeout) is no answer: thrown,
 * with `code` GUARD_UNKNOWN, so the caller refuses with nothing changed
 * rather than set the lock up again, which would replace a key a running
 * build holds, or skip it, which would leave the operator waiting for a
 * branch no build can make.
 *
 * @param {{ owner: string, repo: string, environment: string }} args -
 *   environment is the one named in the rerun command (`prod`)
 * @returns {Promise<{ inPlace: true, store: 'environment'|'repository', keyId: number }
 *   | { inPlace: false }>} keyId: the one key with the title
 * @throws {Error & { code: string }} when GitHub gave no definite answer, or
 *   the user has no admin rights on the repo
 */
export async function readDeployBranchGuard({ owner, repo, environment }) {
  const slug = `repos/${owner}/${repo}`;
  const unknown = (what, err) =>
    Object.assign(
      new Error(`github could not say whether ${what} on ${owner}/${repo} (${why(err)})`),
      { code: GUARD_UNKNOWN, cause: err },
    );
  let admin;
  try {
    admin = await readRepoAdmin({ owner, repo });
  } catch (err) {
    throw unknown('you have admin rights', err);
  }
  if (admin === 'false') {
    throw notAdmin({ owner, repo, rerun: `vibecarbon configure cicd ${environment}` });
  }
  let gate;
  try {
    gate = String(
      (await gh([
        'api',
        `${slug}/actions/variables/${DEPLOY_BRANCH_GATE_VARIABLE}`,
        '--jq',
        '.value',
      ])) ?? '',
    ).trim();
  } catch (err) {
    if (!answered(err, 404)) throw unknown(`${DEPLOY_BRANCH_GATE_VARIABLE} is set`, err);
    gate = null;
  }
  if (gate !== 'true') return { inPlace: false };
  /** @type {'environment'|'repository'|null} */
  let store = null;
  try {
    await gh([
      'api',
      `${slug}/environments/${DEPLOY_BRANCH_ENVIRONMENT}/secrets/${DEPLOY_BRANCH_KEY_SECRET}`,
      '--jq',
      '.name',
    ]);
    store = 'environment';
  } catch (err) {
    if (!answered(err, 404) && !planRefused(err)) {
      throw unknown(`the build's key is in the ${DEPLOY_BRANCH_ENVIRONMENT} environment`, err);
    }
  }
  if (!store) {
    try {
      await gh(['api', `${slug}/actions/secrets/${DEPLOY_BRANCH_KEY_SECRET}`, '--jq', '.name']);
      store = 'repository';
    } catch (err) {
      if (!answered(err, 404)) throw unknown("the build's key is in a repo secret", err);
    }
  }
  if (!store) return { inPlace: false };
  let keys;
  try {
    keys = await listDeployKeys({ owner, repo, access: true });
  } catch (err) {
    throw unknown(`the "${DEPLOY_BRANCH_KEY_TITLE}" deploy key is there`, err);
  }
  const only = onlyBranchKey(keys);
  return only ? { inPlace: true, store, keyId: only.id } : { inPlace: false };
}

/**
 * The one deploy key titled DEPLOY_BRANCH_KEY_TITLE, when it is the only key
 * with that title and has write access; else null.
 *
 * @param {Array<{ id: number, title: string, readOnly: boolean }>} keys
 */
function onlyBranchKey(keys) {
  const titled = keys.filter((key) => key.title === DEPLOY_BRANCH_KEY_TITLE);
  return titled.length === 1 && titled[0].readOnly === false ? titled[0] : null;
}

/**
 * Make sure only a build of main can move FLUX_DEPLOY_BRANCH (see the
 * header), and give that build a key: the one it has (`keep`, from
 * readDeployBranchGuard) when that is in the store this run picks and is
 * still, listed again here, the one key with its title, else a new one. A
 * list that fails here makes a new one too: by now every check has passed,
 * and a new key, with every other key of that title removed, is the one
 * state known to leave a single key that can move the branch. Nothing here
 * touches a cluster.
 *
 * Order: admin first, so a run that can't finish changes nothing. Then the
 * environment and the ruleset. A part this repo's plan lacks (planRefused)
 * is noted; any other failure stops before a key exists, so a busy GitHub
 * never moves the key. When the plan lacked a part, main's protection
 * decides: protected stops; unprotected says why in one line (`info`) and
 * goes on. The key's store follows the environment alone: its secret
 * whenever the environment is there, a repo secret only when the plan
 * refused the environment. Then the key: kept where `keep` names that store
 * (a build running now holds it, and keeps working), else added, its secret
 * written; either way the gate variable set and the copy in the other store
 * removed; and, with a new key, every other key with its title, as Flux's
 * rotation does. A key kept in a store the plan no longer needs (a repo
 * secret, where the environment now works) is replaced: a repo secret is
 * readable from every branch, and the only way to move a key is a new one. A
 * removal that fails
 * only warns: the secret already holds the new key, and the old private half
 * is no longer kept. With the ruleset in place, any other write deploy key
 * is named once (`warn`): GitHub lets it move the branch too.
 *
 * @param {{ owner: string, repo: string, environment: string,
 *   keep?: { store: 'environment'|'repository', keyId: number } | null,
 *   info?: (line: string) => void, warn?: (line: string) => void }} args -
 *   environment is the one named in the rerun command (`prod`)
 * @returns {Promise<{ locked: boolean, store: 'environment'|'repository',
 *   keyId: number | null, removed: number[], kept: boolean }>} keyId is the
 *   new key's, null when the build's key was kept
 */
export async function guardDeployBranch({
  owner,
  repo,
  environment,
  keep = null,
  info = (line) => p.log.info(line),
  warn = (line) => p.log.warn(line),
}) {
  const slug = `${owner}/${repo}`;
  const rerun = `vibecarbon configure cicd ${environment}`;
  await assertRepoAdmin({ owner, repo, rerun });

  let envOk = true;
  try {
    await ensureDeployEnvironment({ owner, repo });
  } catch (err) {
    if (!planRefused(err)) {
      throw new Error(
        `github would not set up the ${DEPLOY_BRANCH_ENVIRONMENT} environment on ${slug} ` +
          `(${why(err)}), which keeps the build's key from every branch but main, so nothing was ` +
          `handed to flux, and the key the build had still works. try again in a minute: ${rerun}`,
      );
    }
    envOk = false;
  }
  let rulesetOk = true;
  try {
    await ensureDeployRuleset({ owner, repo, rerun });
  } catch (err) {
    if (err?.code === RACED) throw err;
    if (!planRefused(err)) {
      throw new Error(
        `github would not set up the ruleset on ${FLUX_DEPLOY_BRANCH} on ${slug} (${why(err)}), ` +
          `which lets only a deploy key move it, so nothing was handed to flux, and the key the ` +
          `build had still works. try again in a minute: ${rerun}`,
      );
    }
    rulesetOk = false;
  }
  const locked = envOk && rulesetOk;
  if (!locked) {
    const lacks = [...(rulesetOk ? [] : ['rulesets']), ...(envOk ? [] : ['environments'])].join(
      ' or ',
    );
    let mainProtected;
    try {
      mainProtected = await readMainProtected({ owner, repo });
    } catch (err) {
      throw new Error(
        `this repo's github plan offers no ${lacks}, and github could not say whether main is ` +
          `protected on ${slug} (${why(err)}), so nothing was handed to flux, rather than leave ` +
          `${FLUX_DEPLOY_BRANCH} open. try again in a minute: ${rerun}`,
      );
    }
    if (mainProtected) {
      throw new Error(
        `main is protected on ${slug}, but this repo's github plan offers no ${lacks}, which ` +
          `keep ${FLUX_DEPLOY_BRANCH} to main's builds. without them anyone who can push a branch ` +
          "could change what flux runs and skip main's review, so nothing was handed to flux. a " +
          'private repo gets them on github pro, team or enterprise, and a public one on any ' +
          `plan. once it has them, run this again: ${rerun}`,
      );
    }
    info(unlockedLine({ slug, rerun, envOk, rulesetOk }));
  }

  const store = envOk ? 'environment' : 'repository';
  if (keep?.store === store) {
    const keys = await listKeysOrNull({ owner, repo });
    if (keys && onlyBranchKey(keys)?.id === keep.keyId) {
      await setGateVariable({ owner, repo, rerun, kept: true });
      await removeOtherCopy({ owner, repo, envOk, warn });
      warnOtherWriters({ slug, rulesetOk, keys, ours: keep.keyId, warn });
      return { locked, store, keyId: null, removed: [], kept: true };
    }
  }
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
  await setGateVariable({ owner, repo, rerun, kept: false });
  await removeOtherCopy({ owner, repo, envOk, warn });

  const removed = [];
  let keys;
  try {
    keys = await listDeployKeys({ owner, repo, access: true });
  } catch (err) {
    warn(
      `the build has its new deploy key, but the deploy keys on ${slug} could not be listed ` +
        `(${why(err)}), so any old "${DEPLOY_BRANCH_KEY_TITLE}" key is still there, and can ` +
        'still move the branch, though nothing keeps its private half. the next configure cicd ' +
        'removes it. to remove it now, find its id with gh repo deploy-key list',
    );
    return { locked, store, keyId, removed, kept: false };
  }
  /** @type {Array<{ id: number, reason: string }>} */
  const failedRemovals = [];
  for (const key of keys) {
    if (key.title !== DEPLOY_BRANCH_KEY_TITLE || key.id === keyId) continue;
    try {
      await gh(['api', '-X', 'DELETE', `repos/${owner}/${repo}/keys/${key.id}`]);
      removed.push(key.id);
    } catch (err) {
      failedRemovals.push({ id: key.id, reason: why(err) });
    }
  }
  // Said whenever an older key with the title was there (proof run 3: a
  // rotation that removed the operator's spare key said only "The build has
  // a new key"). A first setup finds none and says nothing more.
  const found = removed.length + failedRemovals.length;
  if (found > 0) {
    info(rotatedKeysLine({ slug, found, removed: removed.length }));
  }
  if (failedRemovals.length > 0) {
    const one = failedRemovals.length === 1;
    warn(
      [
        `the build has its new deploy key, but ${one ? 'an old' : 'old'} ` +
          `"${DEPLOY_BRANCH_KEY_TITLE}" ${one ? 'key' : 'keys'} on ${slug} ` +
          `${one ? 'was' : 'were'} not removed ` +
          `(${[...new Set(failedRemovals.map((f) => f.reason))].join('; ')}). ` +
          `${one ? 'it' : 'each'} can still move ${FLUX_DEPLOY_BRANCH}, though the secret no ` +
          `longer holds ${one ? 'its' : 'their'} private half, and the next configure cicd ` +
          `removes ${one ? 'it' : 'them'}. to remove ${one ? 'it' : 'them'} now:`,
        ...failedRemovals.map((f) => `gh repo deploy-key delete ${f.id} --repo ${slug}`),
      ].join('\n'),
    );
  }
  warnOtherWriters({
    slug,
    rulesetOk,
    keys: keys.filter((key) => !removed.includes(key.id)),
    ours: keyId,
    said: failedRemovals.map((f) => f.id),
    warn,
  });
  return { locked, store, keyId, removed, kept: false };
}

/**
 * What a rotation did to the older keys with DEPLOY_BRANCH_KEY_TITLE: how
 * many it found beside the new one, how many it removed, and why. One key
 * with that title is kept, the new one whose private half only the build's
 * secret holds, so no other copy (a spare someone added, a key an earlier
 * run made) can move the branch. A removal that failed is the warning after
 * this line, with its own command.
 *
 * @param {{ slug: string, found: number, removed: number }} args
 * @returns {string}
 */
function rotatedKeysLine({ slug, found, removed }) {
  const keys = found === 1 ? 'key' : 'keys';
  const them = found === 1 ? 'it' : 'them';
  const gone =
    removed === found
      ? found === 1
        ? 'removed it'
        : `removed all ${found}`
      : removed === 0
        ? `could not remove ${them} (below)`
        : `removed ${removed} of them (the rest below)`;
  return (
    `found ${found} older "${DEPLOY_BRANCH_KEY_TITLE}" ${keys} on ${slug} and ${gone}: ` +
    'vibecarbon keeps exactly one key with that title, the new one only the build holds, so ' +
    `no other copy can move ${FLUX_DEPLOY_BRANCH}`
  );
}

/**
 * Set the gate variable that turns the build's deploy-branch job on: a
 * project that never ran configure cicd names no environment.
 *
 * @param {{ owner: string, repo: string, rerun: string, kept: boolean }} args
 */
async function setGateVariable({ owner, repo, rerun, kept }) {
  const slug = `${owner}/${repo}`;
  try {
    await gh(['variable', 'set', DEPLOY_BRANCH_GATE_VARIABLE, '--body', 'true', '--repo', slug]);
  } catch (err) {
    throw new Error(
      `github took ${kept ? 'the lock' : 'the new deploy key'} on ${slug} but not the ` +
        `${DEPLOY_BRANCH_GATE_VARIABLE} variable (${why(err)}), which turns on the build job ` +
        `that moves ${FLUX_DEPLOY_BRANCH}, so nothing was handed to flux. try again in a ` +
        `minute: ${rerun}`,
    );
  }
}

/**
 * One copy of the key's secret only: the environment's would win over a
 * stale repo one, and a repo one would be readable from every branch. Where
 * the plan refuses environments (403) or there is none (404), there is no
 * copy to remove, and none a job could read. A removal that fails warns.
 *
 * @param {{ owner: string, repo: string, envOk: boolean, warn: (line: string) => void }} args
 */
async function removeOtherCopy({ owner, repo, envOk, warn }) {
  const slug = `${owner}/${repo}`;
  const other = envOk ? 'repository' : 'environment';
  try {
    await gh(secretArgv('delete', { owner, repo, store: other }));
  } catch (err) {
    if (!answered(err, 404, ...(other === 'environment' ? [403] : []))) {
      const where =
        other === 'environment' ? `the ${DEPLOY_BRANCH_ENVIRONMENT} environment` : 'the repo';
      warn(
        `the build has its key, but an older copy of ${DEPLOY_BRANCH_KEY_SECRET} in ${where} ` +
          `on ${slug} was not removed (${why(err)}). remove it with: gh secret delete ` +
          `${DEPLOY_BRANCH_KEY_SECRET} --repo ${slug}` +
          (other === 'environment' ? ` --env ${DEPLOY_BRANCH_ENVIRONMENT}` : ''),
      );
    }
  }
}

/**
 * The deploy keys on the repo, or null when the list fails: the kept-key
 * path then makes a new key instead (guardDeployBranch).
 *
 * @param {{ owner: string, repo: string }} args
 */
async function listKeysOrNull({ owner, repo }) {
  try {
    return await listDeployKeys({ owner, repo, access: true });
  } catch {
    return null;
  }
}

/**
 * With the ruleset in place, name once every write deploy key but the
 * build's own (`ours`): GitHub lets each of them move the branch too. A
 * spare key with DEPLOY_BRANCH_KEY_TITLE counts as one of them, not as ours;
 * `said` are the ones a warning already named.
 *
 * @param {{ slug: string, rulesetOk: boolean,
 *   keys: Array<{ id: number, title: string, readOnly: boolean }>,
 *   ours: number, said?: number[], warn: (line: string) => void }} args
 */
function warnOtherWriters({ slug, rulesetOk, keys, ours, said = [], warn }) {
  const writers = keys.filter(
    (key) => key.readOnly === false && key.id !== ours && !said.includes(key.id),
  );
  if (!rulesetOk || writers.length === 0) return;
  const one = writers.length === 1;
  warn(
    `github lets every deploy key with write access move ${FLUX_DEPLOY_BRANCH}, and ${slug} ` +
      `has ${one ? 'one more' : `${writers.length} more`}: ` +
      `${writers.map((key) => `${JSON.stringify(key.title)} (id ${key.id})`).join(', ')}. ` +
      `${one ? 'it' : 'each'} can change what flux runs without a build of main, so remove ` +
      `any you do not need: gh repo deploy-key delete <id>`,
  );
}
