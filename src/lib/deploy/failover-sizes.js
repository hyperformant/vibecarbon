/**
 * Failover keeps every server at the size it runs.
 *
 * A k8s-ha failover brings up the pilot-light standby: it converges the
 * standby's stack to the workers it needs (failover.js
 * provisionStandbyCapacity). A resize there is the worst place for a stall:
 * Vultr left a resizing server off or unanswering on its old plan for an
 * hour three times (lib/iac/resize-stall.js), and during a failover the app
 * waits on the standby. So the converge asks for no size change: each server
 * the standby's stack holds keeps the size its state says it runs (read after
 * the refresh an up runs first, lib/iac/index.js readStackServerSizes), and
 * the record in .vibecarbon.json counts only where it agrees. Workers the
 * failover adds take the existing workers' size, since a program gives every
 * worker of a cluster one size. The converge's preview refuses any plan that
 * still changes a server's size (converge-cluster.js keepServerTypes).
 *
 * Once the failover has finished, the promoted side may run other sizes than
 * the old primary did: promotedSizeReport says which, and the `vibecarbon
 * scale` line that matches them.
 *
 * Pure: no I/O. The lines are the user's.
 */

/** The roles a k8s-ha cluster runs, in the order the lines name them. */
const ROLES = /** @type {const} */ (['master', 'db', 'worker']);

/** How a line names each role's server. */
const NOUN = { master: 'master', db: 'database server', worker: 'workers' };

/** Why failover never resizes, as each line that says it does not gives it. */
export const NEVER_RESIZES_WHY =
  'failover never resizes a server, since a resize that stalls would hold up the failover';

/**
 * How to go on when the standby cannot be brought up without a resize: size
 * the standby first with scale, which sizes both clusters and takes the
 * standby back to no workers (scale.js, the standby's minWorkers 0).
 * @param {string} envName
 * @returns {string} ends with the command on its own line
 */
export function sizeStandbyFirstHint(envName) {
  return (
    'to go on, size the standby first, then run this failover again. scale sizes both ' +
    'clusters and takes the standby back to no workers, so the failover finds nothing to ' +
    `resize:\n  vibecarbon scale ${envName}`
  );
}

/** @param {string|null|undefined} a @param {string|null|undefined} b */
function sameType(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

/** `1 worker`, `2 workers`. */
function workers(n) {
  return `${n} worker${n === 1 ? '' : 's'}`;
}

/**
 * The sizes failover converges the standby with, from what its stack's state
 * holds (`servers`, readStackServerSizes) and what .vibecarbon.json records.
 *
 * - master and db: the size the server runs; the record only where the
 *   state holds no size for it (or `servers` is null: nothing was read). A
 *   record that disagrees gets one line.
 * - workers: with none on the standby, `-server-type` when given, else the
 *   recorded worker spec, as before. With some, the size they run: a program
 *   gives every worker of a cluster one size, so a new one matches them, and
 *   `-server-type` waits for the scale line at the end (one line says so).
 *   Workers on more than one size cannot all keep theirs: `refusal` says so,
 *   and nothing may be converged.
 *
 * @param {object} args
 * @param {Array<{ name: string, role: string|null, type: string|null }>|null} args.servers
 * @param {{ master?: string, db?: string }} args.record - ha.standby.masterServerType / dbServerType
 * @param {string} args.workerType - ha.standbyWorkerSpec.serverType
 * @param {string|null} [args.override] - `failover -server-type`
 * @returns {{
 *   master: string|undefined, db: string|undefined, worker: string,
 *   live: boolean, existingWorkers: number, lines: string[], refusal: string[]|null,
 * }}
 */
export function keptStandbySizes({ servers, record, workerType, override = null }) {
  const requestedWorker = override || workerType;
  if (!Array.isArray(servers)) {
    return {
      master: record.master,
      db: record.db,
      worker: requestedWorker,
      live: false,
      existingWorkers: 0,
      lines: [],
      refusal: null,
    };
  }
  /** @type {string[]} */
  const lines = [];
  const liveOf = (role) => servers.find((s) => s.role === role && s.type)?.type;
  const keep = (role) => {
    const live = liveOf(role);
    const recorded = record[role];
    if (!live) return recorded;
    if (recorded && !sameType(recorded, live)) {
      lines.push(
        `the standby's ${NOUN[role]} runs ${live}, not ${recorded} as .vibecarbon.json records, ` +
          `so it stays on ${live}: ${NEVER_RESIZES_WHY}.`,
      );
    }
    return live;
  };
  const master = keep('master');
  const db = keep('db');

  const existing = servers.filter((s) => s.role === 'worker' && s.type);
  const types = [...new Set(existing.map((s) => /** @type {string} */ (s.type)))];
  if (types.length > 1) {
    const bySize = types
      .map(
        (t) =>
          `${t}: ${existing
            .filter((s) => s.type === t)
            .map((s) => s.name)
            .join(', ')}`,
      )
      .join('; ');
    return {
      master,
      db,
      worker: requestedWorker,
      live: true,
      existingWorkers: existing.length,
      lines,
      refusal: [
        `the standby's workers run more than one size (${bySize}), and a cluster's workers all ` +
          `take one size, so this failover can't bring them up without resizing one. ` +
          `${NEVER_RESIZES_WHY}. nothing was changed.`,
      ],
    };
  }
  if (types.length === 0) {
    return {
      master,
      db,
      worker: requestedWorker,
      live: true,
      existingWorkers: 0,
      lines,
      refusal: null,
    };
  }
  const [running] = types;
  if (override && !sameType(override, running)) {
    lines.push(
      `-server-type ${override} can't apply to this failover: the standby already runs ` +
        `${workers(existing.length)} on ${running}, a cluster's workers all take one size, and ` +
        `${NEVER_RESIZES_WHY}. it goes into the scale line at the end instead.`,
    );
  } else if (!override && workerType && !sameType(workerType, running)) {
    const one = existing.length === 1;
    lines.push(
      `the standby's ${workers(existing.length)} ${one ? 'runs' : 'run'} ${running}, not ` +
        `${workerType} as .vibecarbon.json records for ${one ? 'it' : 'them'}, so every worker ` +
        `stays on or starts at ${running}: a cluster's workers all take one size, and ` +
        `${NEVER_RESIZES_WHY}.`,
    );
  }
  return {
    master,
    db,
    worker: running,
    live: true,
    existingWorkers: existing.length,
    lines,
    refusal: null,
  };
}

/**
 * The lines for a converge's refusal to resize (converge-cluster.js
 * ServerResizeRefusedError): what it would have resized, and why failover
 * won't. The hint is sizeStandbyFirstHint.
 * @param {Array<{ name: string, role: string|null, from: string, to: string }>} resizes
 * @returns {string[]}
 */
export function resizeRefusalLines(resizes) {
  return [
    `failover stopped before changing anything: bringing up the standby would have resized ` +
      `${resizes.length === 1 ? 'a server' : `${resizes.length} servers`}, and ${NEVER_RESIZES_WHY}.`,
    ...resizes.map(
      (r) => `${r.name}${r.role ? ` (${r.role})` : ''} would have gone from ${r.from} to ${r.to}`,
    ),
  ];
}

/**
 * What the old primary ran, by its record: ha.primary's own types, else the
 * env's top-level ones (a record from before the per-side types), else the
 * unified serverType.
 * @param {Record<string, any>} envConfig - as it stood before the role swap
 * @returns {{ master?: string, db?: string, worker?: string }}
 */
export function oldPrimarySizes(envConfig) {
  const primary = envConfig?.ha?.primary ?? {};
  const pick = (key) => primary[key] || envConfig?.[key] || envConfig?.serverType || undefined;
  return {
    master: pick('masterServerType'),
    db: pick('dbServerType'),
    worker: pick('workerServerType'),
  };
}

/**
 * After a failover: each role the promoted side runs on another size than the
 * old primary did (or, for the workers, than `-server-type` asked for: the
 * size they were made on when none ran yet, else one the failover could not
 * apply), and the `vibecarbon scale` line that matches them. Null when
 * nothing differs.
 *
 * scale sizes both clusters of a pair, and only after a deploy has rebuilt
 * the old primary as the standby (scale.js assertScaleNotRetired). Its one
 * flag, `-type`, sizes every role, so it is the line only when every role
 * then lands on that one type (the old primary, already on it, is left as it
 * is). Otherwise the line is the bare command, which asks for each role. A
 * type the promoted region does not sell (`sold` returns false) is one scale
 * refuses there: that role's line says so and the command leaves it out.
 * `sold` returns null when the catalog was not read.
 *
 * @param {object} args
 * @param {string} args.envName
 * @param {string|undefined} args.promotedRegion
 * @param {{ master?: string, db?: string, worker?: string }} args.promoted - what it runs
 * @param {{ master?: string, db?: string, worker?: string }} args.oldPrimary - oldPrimarySizes
 * @param {string|null} [args.serverTypeOverride] - the failover's `-server-type`
 * @param {(type: string) => boolean|null} [args.sold]
 * @returns {{ heading: string, roles: string[], next: string|null, command: string|null } | null}
 */
export function promotedSizeReport({
  envName,
  promotedRegion,
  promoted,
  oldPrimary,
  serverTypeOverride = null,
  sold = () => null,
}) {
  /** @type {Array<{ role: 'master'|'db'|'worker', now: string, target: string, sellable: boolean }>} */
  const gaps = [];
  /** @type {string[]} */
  const roles = [];
  for (const role of ROLES) {
    const now = promoted[role];
    const ran = oldPrimary[role];
    const asked = role === 'worker' ? serverTypeOverride : null;
    const target = asked || ran;
    if (!now || !target || sameType(now, target)) continue;
    const sellable = sold(target) !== false;
    gaps.push({ role, now, target, sellable });
    const was = asked
      ? `${ran ? `, the old primary ran ${ran}` : ''}, and you asked for ${asked} with -server-type`
      : `, the old primary ran ${ran}`;
    const unsold = sellable
      ? ''
      : `; ${promotedRegion ?? 'its region'} doesn't sell ${target}, so scale can't put the ${NOUN[role]} on it there`;
    roles.push(`${NOUN[role]}: ${now} now${was}${unsold}`);
  }
  if (gaps.length === 0) return null;

  const heading =
    `failover kept every server at the size it ran, since a resize that stalls would have held it up. ` +
    `the promoted side runs other sizes than the old primary:`;
  const actionable = gaps.filter((g) => g.sellable);
  if (actionable.length === 0) return { heading, roles, next: null, command: null };

  const desired = { master: promoted.master, db: promoted.db, worker: promoted.worker };
  for (const g of actionable) desired[g.role] = g.target;
  const one = desired.master;
  const uniform = ROLES.every((role) => sameType(desired[role], one));
  const dbRestart = actionable.some((g) => g.role === 'db')
    ? ' sizing the database server restarts it once, so pick a quiet time.'
    : '';
  const after =
    `to match, run this once vibecarbon deploy ${envName} has rebuilt the old primary as ` +
    'the standby, since scale waits for that';
  if (uniform) {
    return {
      heading,
      roles,
      next: `${after}.${dbRestart}`,
      command: `vibecarbon scale ${envName} -type ${one} -y`,
    };
  }
  const picks = actionable.map((g) => `${NOUN[g.role]} ${g.target}`).join(', ');
  return {
    heading,
    roles,
    next: `${after}. scale's one flag sizes every role, so it asks instead: pick ${picks}.${dbRestart}`,
    command: `vibecarbon scale ${envName}`,
  };
}
