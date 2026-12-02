/**
 * The key Flux reads the project's repo with: a read-only deploy key of its
 * own per cluster, so a k8s-ha primary and standby can each be revoked alone.
 * The workflow's GITHUB_TOKEN it replaces stopped working the moment its job
 * ended.
 *
 * Every `configure cicd <env>` makes a new key (rotateFluxDeployKey): the
 * public half goes to GitHub with `gh`, titled for the cluster; the private
 * half goes into the cluster's flux-system Secret, beside GitHub's published
 * host keys, and nowhere else. It reaches kubectl on stdin, never argv or
 * disk, and this process keeps no copy. Then every other key with the same
 * title is removed: the one that Secret held before, and any a failed run
 * left. A key titled for any other cluster, or added by anyone else, is never
 * touched. A removal that fails only warns: Flux already has the new key, and
 * an old one opens nothing.
 */

import { generateKeyPairSync } from 'node:crypto';
import * as p from '@clack/prompts';
import { runCommandAsync } from '../../command.js';
import { environmentForStack } from '../../environment-name.js';
import { replaceWholeSecret, SecretChangedError, secretVersion } from './flux-bootstrap.js';
import { secretManifest } from './secret-apply.js';

/** How long one gh call may take before it counts as hung. */
const GH_TIMEOUT_MS = 60_000;

/** The Secret the cluster file's GitRepository names (`secretRef`). */
const FLUX_SECRET = { namespace: 'flux-system', name: 'flux-system' };

const gh = (args, { timeout = GH_TIMEOUT_MS } = {}) =>
  runCommandAsync(['gh', ...args], { cleanEnv: true, silent: true, timeout });

/** One SSH wire-format field: a big-endian uint32 length, then the bytes. */
export function sshField(bytes) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/**
 * A new ed25519 pair. The private half is PKCS8 PEM, which Flux reads (Go's
 * ssh.ParseRawPrivateKey); the public half is the OpenSSH line GitHub takes,
 * built from the key's own 32 bytes.
 *
 * @returns {{ privateKeyPem: string, publicKey: string }}
 */
export function generateDeployKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const { x } = publicKey.export({ format: 'jwk' });
  const blob = Buffer.concat([
    sshField(Buffer.from('ssh-ed25519')),
    sshField(Buffer.from(x, 'base64url')),
  ]);
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: `ssh-ed25519 ${blob.toString('base64')}`,
  };
}

/** One published host key: its type, then base64. */
const HOST_KEY = /^[a-z0-9@.-]+ [A-Za-z0-9+/]+={0,2}$/;

/**
 * known_hosts for github.com from the host keys GitHub publishes (its meta
 * API), read over gh's authenticated TLS rather than trusted on first
 * contact. An answer that is empty or not just keys is refused.
 *
 * @param {{ timeout?: number }} [options] - for the gh call, in ms
 * @returns {Promise<string>}
 */
export async function githubKnownHosts({ timeout } = {}) {
  const out = await gh(['api', 'meta', '--jq', '.ssh_keys[]'], { timeout });
  const keys = String(out ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (keys.length === 0 || !keys.every((key) => HOST_KEY.test(key))) {
    throw new Error(
      "gh api meta did not answer with github's published ssh host keys, which flux checks " +
        'github.com against before it clones. run this again in a minute.',
    );
  }
  return keys.map((key) => `github.com ${key}\n`).join('');
}

/**
 * The title of a cluster's key at GitHub, the one thing that marks a key as
 * this cluster's to replace.
 *
 * @param {string} envName - the cluster (`prod`, `prod-standby`)
 */
export function deployKeyTitle(envName) {
  return `vibecarbon flux ${envName}`;
}

/**
 * Add a deploy key to the repo: read-only unless `readOnly` is false (the
 * build's key for vibecarbon/deploy, deploy-branch-guard.js; Flux's never).
 *
 * @param {{ owner: string, repo: string, title: string, publicKey: string,
 *   readOnly?: boolean }} args
 * @returns {Promise<number>} the key's id
 */
export async function addDeployKey({ owner, repo, title, publicKey, readOnly = true }) {
  const out = await gh([
    'api',
    '-X',
    'POST',
    `repos/${owner}/${repo}/keys`,
    '-f',
    `title=${title}`,
    '-f',
    `key=${publicKey}`,
    '-F',
    `read_only=${readOnly === false ? 'false' : 'true'}`,
    '--jq',
    '.id',
  ]);
  const id = Number(String(out ?? '').trim());
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(
      `github took the deploy key "${title}" on ${owner}/${repo} but did not answer with its id. ` +
        'the next configure cicd removes it.',
    );
  }
  return id;
}

/**
 * Every deploy key on the repo, every page, one JSON object per line: a title
 * with a tab or a newline in it stays inside its own line's string, so no
 * title can pass for another key. The title is filtered here, not in the
 * fixed jq expression, so no title is ever spliced into one. An answer that
 * is not one key per line is refused rather than guessed at. With `access`,
 * each key also says whether it is read-only (`readOnly`), and one that does
 * not say is refused the same way.
 *
 * @param {{ owner: string, repo: string, access?: boolean }} args
 * @returns {Promise<Array<{ id: number, title: string, readOnly?: boolean }>>}
 */
export async function listDeployKeys({ owner, repo, access = false }) {
  const out = await gh([
    'api',
    `repos/${owner}/${repo}/keys`,
    '--paginate',
    '--jq',
    access ? '.[] | {id, title, read_only} | @json' : '.[] | {id, title} | @json',
  ]);
  return String(out ?? '')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      let key;
      try {
        key = JSON.parse(line);
      } catch {
        key = null;
      }
      if (
        !Number.isSafeInteger(key?.id) ||
        key.id <= 0 ||
        typeof key.title !== 'string' ||
        (access && typeof key.read_only !== 'boolean')
      ) {
        throw new Error(
          `gh api repos/${owner}/${repo}/keys did not answer with its deploy keys, so no old key ` +
            'was removed. the next configure cicd tries again.',
        );
      }
      return access
        ? { id: key.id, title: key.title, readOnly: key.read_only }
        : { id: key.id, title: key.title };
    });
}

/**
 * @param {{ owner: string, repo: string, id: number }} args
 */
async function deleteDeployKey({ owner, repo, id }) {
  await gh(['api', '-X', 'DELETE', `repos/${owner}/${repo}/keys/${id}`]);
}

/**
 * The flux-system Secret Flux clones with over ssh: the key and GitHub's host
 * keys, and nothing else.
 *
 * @param {{ privateKeyPem: string, publicKey: string, knownHosts: string }} args
 * @returns {string}
 */
export function fluxSystemSecretManifest({ privateKeyPem, publicKey, knownHosts }) {
  return secretManifest(
    FLUX_SECRET.name,
    { identity: privateKeyPem, 'identity.pub': publicKey, known_hosts: knownHosts },
    FLUX_SECRET.namespace,
  );
}

/**
 * Give the cluster a new deploy key: host keys first (nothing is added
 * without them), then the new key at GitHub, then the Secret written whole,
 * and only then every other key titled for this cluster removed. Flux never
 * holds a key GitHub has already dropped.
 *
 * A Secret write that fails removes no key: kubectl can report a failure for
 * a write the API server committed (a lost response), so the cluster may hold
 * either key, and both still work. The error goes to the operator, and the
 * next run removes whichever key it does not write, by its title. A key left
 * at GitHub that no Secret holds opens nothing: its private half was never
 * kept.
 *
 * So once the Secret is written, a list or a delete of the old keys that
 * fails stops nothing: it is said once through `warn`, naming the title, and
 * every key it can still remove is removed. The next run removes the rest.
 *
 * @param {{ env: NodeJS.ProcessEnv, owner: string, repo: string, envName: string,
 *   warn?: (line: string) => void }} args - env carries the cluster's
 *   KUBECONFIG; envName names the cluster; warn says what was left (the
 *   handover hands its caller's, to print once its spinner is done)
 * @returns {Promise<{ keyId: number, removed: number[] }>}
 */
export async function rotateFluxDeployKey({
  env,
  owner,
  repo,
  envName,
  warn = (line) => p.log.warn(line),
}) {
  const knownHosts = await githubKnownHosts();
  const title = deployKeyTitle(envName);
  const { privateKeyPem, publicKey } = generateDeployKeyPair();
  // What the Secret was before this run: a run that finds it changed at the
  // write lost to another one, and must not leave the old keys' removal to
  // the winner's key.
  const expectVersion = await secretVersion({ env, ...FLUX_SECRET });
  let keyId;
  try {
    keyId = await addDeployKey({ owner, repo, title, publicKey });
  } catch (err) {
    // GitHub answers 404, not 403, to a user who may not manage the repo's keys.
    if (/HTTP 404/.test(String(err?.stderr ?? ''))) {
      throw new Error(
        `adding a deploy key to ${owner}/${repo} needs admin rights on the repo. ` +
          `ask an admin to give you admin, or to run vibecarbon configure cicd ${environmentForStack(envName)}`,
      );
    }
    throw err;
  }
  try {
    await replaceWholeSecret({
      env,
      ...FLUX_SECRET,
      expectVersion,
      manifest: fluxSystemSecretManifest({ privateKeyPem, publicKey, knownHosts }),
    });
  } catch (err) {
    if (!(err instanceof SecretChangedError)) throw err;
    // Another configure cicd on this cluster wrote its key first, so the
    // cluster holds that one. Ours was never kept; remove it, and never any
    // other (the winner's is the one Flux uses).
    await deleteDeployKey({ owner, repo, id: keyId }).catch(() => {});
    throw new Error(
      `another configure cicd changed flux's key on this cluster while this one ran, so this run ` +
        `removed the key it added and changed nothing. rerun vibecarbon configure cicd ${environmentForStack(envName)} ` +
        'once the other has finished',
    );
  }
  const removed = [];
  const failed = [];
  let keys = [];
  let listed = true;
  try {
    keys = await listDeployKeys({ owner, repo });
  } catch (err) {
    listed = false;
    failed.push(why(err));
  }
  for (const key of keys) {
    if (key.title !== title || key.id === keyId) continue;
    try {
      await deleteDeployKey({ owner, repo, id: key.id });
      removed.push(key.id);
    } catch (err) {
      failed.push(why(err));
    }
  }
  if (failed.length > 0) {
    const what = listed
      ? `an old "${title}" key on ${owner}/${repo} was not removed`
      : `the deploy keys on ${owner}/${repo} could not be listed, so any old "${title}" key is still there`;
    warn(
      `flux has its new deploy key, but ${what} ` +
        `(${[...new Set(failed)].join('; ')}). an old key opens nothing, since its private ` +
        'half was never kept, and the next configure cicd removes it. to remove it now, find its ' +
        'id with gh repo deploy-key list',
    );
  }
  return { keyId, removed };
}

/** What a failed gh call said, on one line: its stderr, else its message. */
function why(err) {
  const said = String(err?.stderr || err?.message || err).trim();
  return said.split('\n').find((line) => line.trim()) ?? 'no reason given';
}
