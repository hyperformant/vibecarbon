/**
 * Before a deploy hands the provider API token to a cluster that does not
 * hold it yet, one get-server on the cluster's master
 * (ProviderClass#getServer) proves the token can see it: the CCM, CSI and
 * autoscaler act with it, and a token from another project would point them
 * at other servers. A failed check stops the deploy before the Secret
 * changes. Only a read (a write probe would change the account), so
 * docs/security.md says the token needs read and write.
 * Callers run it only when a token Secret is about to be created or change;
 * the verdict is kept per deploy (`seen`, newTokenChecks) by the token's
 * keyed fingerprint, never the token.
 */
import { readOperatorVar } from '../../operator-env.js';
import { describeCredentialSource } from '../../project.js';
import { fingerprintSecret } from '../secret-fingerprint.js';

/**
 * What a provider answers for a server a token cannot see: no such token,
 * not allowed, or a server outside its project or account.
 */
const CANT_SEE_STATUSES = Object.freeze([401, 403, 404]);

/**
 * The verdicts one deploy of one cluster has reached: each a provider, a
 * master id and the keyed fingerprint of a token that read it
 * (fingerprintSecret, an HMAC under this machine's key), never the token.
 * deployK3s makes one per cluster and hands it to both callers, so the
 * autoscaler's Secret reuses the cloud Secrets' check instead of reading
 * again.
 *
 * @returns {Set<string>}
 */
export function newTokenChecks() {
  return new Set();
}

/**
 * The key a verdict is kept under: no part of it is the token.
 *
 * @param {string} providerName
 * @param {string} id
 * @param {string} token
 */
function verdictKey(providerName, id, token) {
  return `${providerName}\0${id}\0${fingerprintSecret(token)}`;
}

/** Names as one phrase: "a", "a and b", "a, b and c". */
function listing(names) {
  return names.length <= 2
    ? names.join(' and ')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * Where the deploy's token came from, for the line that says which one to
 * fix: the provider's variable, from the shell or the project's .env.local,
 * or neither (a token entered at a prompt).
 *
 * @param {typeof import('../../providers/base.js').BaseProvider} ProviderClass
 * @param {string} token
 */
function tokenSource(ProviderClass, token) {
  const variable = ProviderClass.TOKEN_ENV;
  if (!variable || readOperatorVar(variable).value !== token) {
    return 'It is the token you entered for this deploy';
  }
  return describeCredentialSource([variable]).source === 'env-local'
    ? `It came from ${variable} in your project's .env.local`
    : `It came from ${variable} in your shell environment, which wins over .env.local`;
}

/**
 * Refuse a token that cannot see this cluster's master, before any Secret
 * changes: a 401, 403 or 404 (CANT_SEE_STATUSES) or another server says
 * which token to fix; any other failed read refuses too, so a token is never
 * handed over unchecked. No retry here (fetchWithRetry already retries).
 * The master's id is `masterId`, else `readMasterNodeId`; with neither, it
 * refuses. A refusal names `secretNames` as left unchanged; `seen` keeps a
 * passed check for the rest of the deploy.
 *
 * @param {{
 *   ProviderClass: typeof import('../../providers/base.js').BaseProvider,
 *   token: string,
 *   masterId?: string|number|null,
 *   readMasterNodeId: () => Promise<string|undefined>,
 *   operatorEnv: string,
 *   stackName?: string,
 *   secretNames: string[],
 *   seen?: Set<string>,
 * }} args
 */
export async function assertTokenSeesCluster({
  ProviderClass,
  token,
  masterId,
  readMasterNodeId,
  operatorEnv,
  stackName,
  secretNames,
  seen,
}) {
  const name = ProviderClass.NAME;
  const stack = stackName || operatorEnv;
  const cluster =
    stackName && stackName !== operatorEnv
      ? `${operatorEnv}'s ${stackName} cluster`
      : `${operatorEnv}'s cluster`;
  const one = secretNames.length === 1;
  const stopped =
    `so this deploy stopped before writing it into ${listing(secretNames)}, and left ` +
    `${one ? 'that Secret as it was' : 'those Secrets as they were'}`;
  const couldnt = `Couldn't check that your ${name} API token can see ${cluster}`;
  let id = masterId != null && String(masterId) !== '' ? String(masterId) : undefined;
  if (id === undefined) {
    try {
      id = await readMasterNodeId();
    } catch (err) {
      throw new Error(
        `${couldnt}: reading which server its master is from the cluster failed, ${stopped}. ` +
          `Deploy ${operatorEnv} again to check once more.\n${err.message}`,
        { cause: err },
      );
    }
  }
  if (!id) {
    // Only the provisioning step records the id, and a deploy skips that
    // step while its record matches. -full clears the environment's own
    // record (deploy-state-<env>.json), not a k8s-ha cluster's.
    const rerun =
      stack === operatorEnv
        ? `Run \`vibecarbon deploy ${operatorEnv} -full\`: it redoes every step, provisioning ` +
          'included, and provisioning records the id.'
        : `Delete \`.vibecarbon/deploy-state-${stack}.json\` in your project (\`-full\` clears ` +
          `only ${operatorEnv}'s own record), then deploy ${operatorEnv} again: it redoes every ` +
          `step for ${stack}, provisioning included, and provisioning records the id.`;
    throw new Error(
      `${couldnt}: this deploy's record of the cluster names no master server, and the master ` +
        `node names none either (the cloud controller sets that only once it has the token), ` +
        `${stopped}. ${rerun}`,
    );
  }
  const key = verdictKey(name, id, token);
  if (seen?.has(key)) return;
  const cantSee = (answer) =>
    `Your ${name} API token can't see ${cluster}: ${answer} when this deploy read its master ` +
    `server (${id}) with it, ${stopped}. ${tokenSource(ProviderClass, token)}; it may be ` +
    `another project's or account's token. Set ${ProviderClass.TOKEN_ENV} to a token that can ` +
    `see ${cluster}'s servers, with read and write access (the cluster uses it to add nodes and ` +
    `attach volumes), then deploy ${operatorEnv} again.`;
  let server;
  try {
    server = await new ProviderClass(token).getServer(id);
  } catch (err) {
    if (CANT_SEE_STATUSES.includes(err?.status)) {
      throw new Error(`${cantSee(`${name} answered HTTP ${err.status}`)}\n${err.message}`, {
        cause: err,
      });
    }
    throw new Error(
      `${couldnt}: reading its master server (${id}) with it failed, ${stopped}. ` +
        `Deploy ${operatorEnv} again to check once more.\n${err?.message ?? String(err)}`,
      { cause: err },
    );
  }
  if (String(server?.id ?? '') !== id) {
    throw new Error(cantSee(`${name} didn't answer with that server`));
  }
  seen?.add(key);
}
