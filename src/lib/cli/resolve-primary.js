import { isHATier, tierOrNull } from '../deploy/tier-registry.js';

/**
 * Raised when an HA environment's persisted roles do not name exactly one
 * primary. Acting on a guess here would back up, restore into, or reseed from
 * the retired node.
 */
export class AmbiguousPrimaryError extends Error {
  /**
   * @param {string} message - what is wrong with the recorded roles
   * @param {string} [env] - the environment, named in the remedy
   * @param {string} [remedy] - the way out, when a deploy is not it
   */
  constructor(message, env, remedy) {
    super(
      `${env ? `${env}: ` : ''}${message} ${remedy ?? `Run \`vibecarbon deploy ${env ?? '<env>'}\` to record the server roles.`}`,
    );
    this.name = 'AmbiguousPrimaryError';
    this.env = env;
  }
}

/** The two roles of an HA pair, in the order they are read. */
export const HA_ROLES = /** @type {const} */ (['primary', 'standby']);

/**
 * One side of an HA pair, as resolvePair reads it: the `servers[]` entry of
 * the side's stack merged with its `ha.<role>` record (the record wins), plus
 * `role`, `ip` (k8s-ha: the cluster's master, `masterIp`) and `entry`, the
 * servers[] record itself when the stack has one.
 *
 * @typedef {Record<string, any> & {
 *   role: 'primary'|'standby',
 *   stack?: string,
 *   ip?: string,
 *   region?: string,
 *   masterIp?: string,
 *   ingressIp?: string,
 *   floatingIp?: string,
 *   entry?: object,
 * }} HaSide
 */

/**
 * The primary and standby of an HA environment. The ONE reader of the pair:
 * both HA tiers save it the same way, and destroy, status, scale, update,
 * restore and failover read it here.
 *
 * THE SHAPE. `ha.primary` and `ha.standby` are the record of the roles: each
 * names the Pulumi stack serving that role (`stack`, `<env>-primary` or
 * `<env>-standby`, the identity a node or cluster is born with) and, on
 * k8s-ha, carries that cluster's addresses and types. A failover exchanges the
 * two objects and nothing else names a role (swapHaRoles in
 * failover-guard.js). `servers[]` holds the nodes: each HA side's entry
 * carries its `stack` and no role, so array order and names say nothing about
 * who is primary.
 *
 * A side recorded without a stack (k8s-ha's skeleton and early DNS saves,
 * before the final save) comes back as recorded, with no entry.
 *
 * @param {object} envConfig
 * @param {{env?: string}} [opts] env names the environment in an AmbiguousPrimaryError
 * @returns {{primary: HaSide|null, standby: HaSide|null}|null} null when no side is recorded
 * @throws {AmbiguousPrimaryError} both sides name the same stack (every reader refuses, deploy
 *   included: the record names no primary to deploy from)
 */
export function resolvePair(envConfig, { env } = {}) {
  const ha = envConfig?.ha;
  if (!ha?.primary && !ha?.standby) return null;
  if (ha.primary?.stack && ha.primary.stack === ha.standby?.stack) {
    // No deploy guesses here: one that took the birth stacks as the roles
    // could reseed the live database from the retired node.
    throw new AmbiguousPrimaryError(
      `ha.primary and ha.standby both name stack ${ha.primary.stack}; cannot tell which holds the live database.`,
      env,
      'Set ha.primary.stack and ha.standby.stack in .vibecarbon/state.json to the stack serving each role, then rerun.',
    );
  }
  const servers = envConfig.servers ?? [];
  const side = (role) => {
    const record = ha[role];
    if (!record) return null;
    const entry = record.stack ? servers.find((sv) => sv?.stack === record.stack) : undefined;
    return {
      ...entry,
      ...record,
      role,
      ip: record.masterIp ?? entry?.ip,
      ...(entry && { entry }),
    };
  };
  return { primary: side('primary'), standby: side('standby') };
}

/**
 * The role a `servers[]` entry plays: an HA side's role by its stack
 * (resolvePair), else the entry's own `role` (k8s: master, db, worker;
 * compose: none).
 *
 * @param {object} envConfig
 * @param {object|undefined} entry
 * @returns {string|undefined}
 */
export function serverRole(envConfig, entry) {
  if (entry?.stack) {
    const pair = resolvePair(envConfig);
    const side = HA_ROLES.find((role) => pair?.[role]?.stack === entry.stack);
    if (side) return side;
  }
  return entry?.role;
}

/**
 * The node an environment's persisted roles call primary. The ONE resolver:
 * no command reads servers[0] to mean "the primary" (a failover swaps roles
 * and keeps array order, so index 0 is then the retired node).
 *
 *   - HA tiers: resolvePair's primary (its master, on k8s-ha).
 *   - single-node modes (compose, kubernetes): the only server, or the k8s
 *     master entry when the node list also holds db and worker nodes.
 *
 * The retired side is not derived here; retired-fence.js computes it from the
 * same persisted roles.
 *
 * @param {object} envConfig
 * @param {{env?: string}} [opts] env names the environment in an AmbiguousPrimaryError
 * @returns {{ip: string, name?: string, entry?: object}|null} entry is the matching servers[] record; null when nothing is deployed yet
 * @throws {AmbiguousPrimaryError} an HA env with servers but no recorded primary, or both sides on one stack
 */
export function resolvePrimary(envConfig, { env } = {}) {
  const servers = envConfig?.servers ?? [];
  const entry = (sv) => ({ ip: sv.ip ?? '', ...(sv.name && { name: sv.name }), entry: sv });
  const primary = resolvePair(envConfig, { env })?.primary;
  if (primary?.ip) {
    return {
      ip: primary.ip,
      ...(primary.name && { name: primary.name }),
      ...(primary.entry && { entry: primary.entry }),
    };
  }

  // Fail closed: any sign of a pair holds the record to its roles, so a
  // record that only looks HA is never read as a single server.
  const isHa =
    isHATier(tierOrNull(envConfig)) ||
    envConfig?.ha?.enabled === true ||
    !!envConfig?.secondaryRegion ||
    !!envConfig?.ha?.failoverRegion;
  if (isHa) {
    if (servers.length === 0) return null;
    throw new AmbiguousPrimaryError(
      'no server is recorded as the primary (ha.primary names none).',
      env,
    );
  }

  // Single-node: index 0 is by definition the only server (kubernetes lists
  // master first, then db and workers, and records role 'master' when it can).
  const only = servers.find((sv) => sv.role === 'master') ?? servers[0];
  return only ? entry(only) : null;
}

/**
 * The server type on record for the primary's servers[] entry: where an env
 * deployed before the top-level `serverType` record keeps its size. Undefined
 * when nothing is deployed, the entry records no type, or the HA roles are
 * ambiguous (the deploy that records them is the fix, so it must not refuse).
 *
 * @param {object} envConfig
 * @returns {string|undefined}
 */
export function primaryEntryServerType(envConfig) {
  try {
    return resolvePrimary(envConfig)?.entry?.serverType;
  } catch (err) {
    if (err instanceof AmbiguousPrimaryError) return undefined;
    throw err;
  }
}
