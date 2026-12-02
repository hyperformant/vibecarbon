/**
 * Failover never resizes a server.
 *
 * A k8s-ha failover brings up the pilot-light standby: it converges the
 * standby's stack to the workers it needs (failover.js
 * provisionStandbyCapacity). A resize there is the worst place for a stall:
 * Vultr left a resizing server off or unanswering on its old plan for an
 * hour three times (lib/iac/resize-stall.js), and during a failover the app
 * waits on the standby. So the converge asks for no size change: the master
 * and the database server keep the size the standby stack's state says they
 * run (read after the refresh an up runs first, lib/iac/index.js
 * readStackServerSizes), and the record in .vibecarbon.json counts only
 * where it agrees. The workers come up on the size the failover asks for
 * (`-server-type`, else ha.standbyWorkerSpec): a program gives every worker
 * of a cluster one size, so workers already up on another size are removed
 * first, by a converge to 0 workers, which deletes and never resizes. The
 * converge's preview refuses any plan that still changes a server's size
 * (converge-cluster.js keepServerTypes): a guard that should never fire.
 *
 * Once the failover has finished, the promoted side may run smaller servers
 * than the old primary did: promotedSizeReport says which, and the
 * `vibecarbon scale` line that sizes them up. It never suggests a downsize.
 *
 * Pure: no I/O. The lines are the user's.
 */

import { resolvePair } from '../cli/resolve-primary.js';
import { link } from '../colors.js';

/** The roles a k8s-ha cluster runs, in the order the lines name them. */
const ROLES = /** @type {const} */ (['master', 'db', 'worker']);

/** How a line names each role's server. */
const NOUN = { master: 'master', db: 'database server', worker: 'workers' };

/** Where a report is filed. */
const ISSUES_URL = 'https://github.com/hyperformant/vibecarbon/issues';

/** Why failover never resizes, as each line that says it does not gives it. */
export const NEVER_RESIZES_WHY =
  'failover never resizes a server, since a resize that stalls would hold up the failover';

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
 * - workers: `override` (`-server-type`), else `workerType`. Workers
 *   already up on any other size are named in `drain`: the failover
 *   converges the standby to 0 workers first (it deletes them, never resizes
 *   them), one line says so, and every worker then comes up on one size.
 *   Workers already on it stay.
 * - `resuming` (the standby is already promoted, failover.js mode 'resume'):
 *   the workers the unfinished run brought up may carry the promoted app, so
 *   workers that all run one size stay on it, with or without `-server-type`.
 *   A `-server-type` naming another size is `asked`: one line says it doesn't
 *   apply, and the end report carries the scale line for it. Workers on more
 *   than one size can't stay (a program gives them one), so they are drained
 *   as on a first run, and the line says the app is down until the new ones
 *   are Ready.
 *
 * @param {object} args
 * @param {Array<{ name: string, role: string|null, type: string|null }>|null} args.servers
 * @param {{ master?: string, db?: string }} args.record - ha.standby.masterServerType / dbServerType
 * @param {string} args.workerType - ha.standbyWorkerSpec.serverType
 * @param {string|null} [args.override] - `-server-type`
 * @param {boolean} [args.resuming]
 * @param {string} [args.envName] - for the scale line a resume names
 * @returns {{
 *   master: string|undefined, db: string|undefined, worker: string,
 *   live: boolean, drain: string[], lines: string[], asked: string|null,
 * }}
 */
export function keptStandbySizes({
  servers,
  record,
  workerType,
  override = null,
  resuming = false,
  envName = '<env>',
}) {
  if (!Array.isArray(servers)) {
    return {
      master: record.master,
      db: record.db,
      worker: override || workerType,
      live: false,
      drain: [],
      lines: [],
      asked: null,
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
        `the standby's ${NOUN[role]} runs ${live}, not ${recorded} as .vibecarbon/state.json records, ` +
          `so it stays on ${live}: ${NEVER_RESIZES_WHY}.`,
      );
    }
    return live;
  };
  const master = keep('master');
  const db = keep('db');

  const existing = servers.filter((s) => s.role === 'worker');
  const n = existing.length;
  const it = n === 1 ? 'it' : 'them';
  const running = [...new Set(existing.map((s) => s.type?.toLowerCase() ?? null))];
  if (resuming && n > 0 && running.length === 1 && running[0]) {
    const type = /** @type {string} */ (existing[0].type);
    const lead = `the standby's ${workers(n)} ${n === 1 ? 'runs' : 'run'} ${type}`;
    if (override && !sameType(type, override)) {
      lines.push(
        `-server-type ${override} doesn't apply on a resume: ${lead}, and replacing ${it} would ` +
          `take the promoted app down, so ${n === 1 ? 'it stays' : 'they stay'}. the scale line at ` +
          `the end of this failover sizes ${it}.`,
      );
      return { master, db, worker: type, live: true, drain: [], lines, asked: override };
    }
    if (!override && !sameType(type, workerType)) {
      lines.push(
        `${lead}, as the unfinished run of this failover brought ${it} up, so ` +
          `${n === 1 ? 'it stays' : 'they stay'}: the promoted app may run on ${it}. to change ` +
          `${n === 1 ? 'its' : 'their'} size once the failover has finished, run this after ` +
          `\`vibecarbon deploy ${envName}\` has rebuilt the old primary, since scale waits for ` +
          `that. it sizes every role on both clusters to <id>, so leave off -type and -y to pick ` +
          `each role's size:\n  vibecarbon scale ${envName} -type <id> -y`,
      );
    }
    return { master, db, worker: type, live: true, drain: [], lines, asked: null };
  }
  const wanted = override || workerType;
  const off = existing.filter((s) => !sameType(s.type, wanted));
  if (off.length === 0) {
    return { master, db, worker: wanted, live: true, drain: [], lines, asked: null };
  }
  const sizes = [...new Set(off.map((s) => s.type ?? 'an unknown size'))].join(' and ');
  const runs = (k) => (k === 1 ? 'runs' : 'run');
  const lead =
    off.length === n
      ? `the standby's ${workers(n)} ${runs(n)} ${sizes}`
      : `${off.length} of the standby's ${workers(n)} ${runs(off.length)} ${sizes}`;
  const them = n === 1 ? 'it' : n === 2 ? 'both' : `all ${n}`;
  lines.push(
    `${lead}, not the ${wanted} this failover brings up, so it removes ${them} first and ` +
      `starts every worker on ${wanted}: a cluster's workers all take one size, and ` +
      `${NEVER_RESIZES_WHY}.` +
      // Only workers on more than one size (or of no known size) reach here
      // on a resume: the promoted app may run on them.
      (resuming
        ? ` the promoted app may run on ${it}, so it is down until the new workers are Ready.`
        : ''),
  );
  return {
    master,
    db,
    worker: wanted,
    live: true,
    drain: existing.map((s) => s.name),
    lines,
    asked: null,
  };
}

/**
 * The lines for a converge's refusal to resize (converge-cluster.js
 * ServerResizeRefusedError): what it would have resized, and why failover
 * won't. The hint is resizeGuardHint. `drained`: the failover had removed
 * the standby's workers first (keptStandbySizes `drain`), its only change.
 * @param {Array<{ name: string, role: string|null, from: string, to: string }>} resizes
 * @param {{ drained?: boolean }} [opts]
 * @returns {string[]}
 */
export function resizeRefusalLines(resizes, { drained = false } = {}) {
  const what = resizes.length === 1 ? 'a server' : `${resizes.length} servers`;
  return [
    (drained
      ? `failover stopped after removing the standby's workers and before resizing anything: `
      : 'failover stopped before changing anything: ') +
      `bringing up the standby would have resized ${what}, and ${NEVER_RESIZES_WHY}.`,
    ...resizes.map(
      (r) => `${r.name}${r.role ? ` (${r.role})` : ''} would have gone from ${r.from} to ${r.to}`,
    ),
  ];
}

/**
 * The hint under a resize refusal. The failover hands the converge each
 * server's size as its state says it runs, from the very refresh the preview
 * plans on, so the refusal is a guard that should never fire: a bug in
 * vibecarbon. It never points at scale, which converges the primary first
 * and refuses while a failover is in flight.
 * @param {string} rerunCommand - this failover as the operator gave it
 * @param {{ drained?: boolean }} [opts] - as resizeRefusalLines'
 * @returns {string} ends with the command on its own line
 */
export function resizeGuardHint(rerunCommand, { drained = false } = {}) {
  const changed = drained
    ? 'the primary is untouched, and the standby lost only the workers failover removed first, which the next run brings up again.'
    : 'nothing was changed.';
  return (
    `this check should never fire, so it is a bug in vibecarbon: please report it at ` +
    `${link(ISSUES_URL)} with this log so it gets fixed. ${changed} a newer vibecarbon may ` +
    `already fix it, so update with npm i -g vibecarbon and run the same failover again:` +
    `\n  ${rerunCommand}`
  );
}

/**
 * What the old primary ran, by its record: ha.primary's own types, else the
 * env's top-level ones (a record from before the per-side types), else the
 * unified serverType.
 * @param {Record<string, any>} envConfig - as it stood before the role swap
 * @returns {{ master?: string, db?: string, worker?: string }}
 */
export function oldPrimarySizes(envConfig) {
  const primary = resolvePair(envConfig)?.primary ?? {};
  const pick = (key) => primary[key] || envConfig?.[key] || envConfig?.serverType || undefined;
  return {
    master: pick('masterServerType'),
    db: pick('dbServerType'),
    worker: pick('workerServerType'),
  };
}

/**
 * Whether `now` is smaller than `ran`: both specs known, no more vCPU or RAM
 * than it, and less of one. A type with more of either is no smaller, so the
 * line that sizes it to `ran` is never a downsize.
 * @param {{ vcpu?: number, ram?: number } | null | undefined} now
 * @param {{ vcpu?: number, ram?: number } | null | undefined} ran
 */
function smaller(now, ran) {
  if (![now?.vcpu, now?.ram, ran?.vcpu, ran?.ram].every((v) => typeof v === 'number')) {
    return false;
  }
  const a = /** @type {{ vcpu: number, ram: number }} */ (now);
  const b = /** @type {{ vcpu: number, ram: number }} */ (ran);
  return a.vcpu <= b.vcpu && a.ram <= b.ram && (a.vcpu < b.vcpu || a.ram < b.ram);
}

/** `2 vCPU, 4 GB`. */
function specText(spec) {
  return `${spec.vcpu} vCPU, ${spec.ram} GB`;
}

/**
 * After a failover: each role the promoted side runs on a smaller server
 * than the old primary did, and the `vibecarbon scale` line that sizes them
 * up. Null when none does. A role that runs bigger, or a size whose specs
 * are unknown, is never a line: the line would be a downsize, or a guess.
 * The workers are left out when `-server-type` chose their size.
 *
 * `askedWorker`: a `-server-type` a resumed failover could not apply, since
 * replacing the workers would have taken the promoted app down
 * (keptStandbySizes `asked`). The workers are then a line of their own, to
 * the size asked for, bigger or smaller. `askedOnly` leaves out every other
 * role: a failover whose DNS did not move says only this, under its error.
 *
 * scale sizes both clusters of a pair, and only after a deploy has rebuilt
 * the old primary as the standby (scale.js assertScaleNotRetired). Its one
 * flag, `-type`, sizes every role on both, so it is the line only when it
 * changes nothing but these roles: every role then lands on one type, which
 * the old primary already runs for each. Otherwise the line is the bare
 * command, which asks for each role. A type the promoted region does not
 * sell (`sold` returns false) is one scale refuses there: that role's line
 * says so and the command leaves it out. `sold` returns null when the
 * catalog was not read.
 *
 * @param {object} args
 * @param {string} args.envName
 * @param {string|undefined} args.promotedRegion
 * @param {{ master?: string, db?: string, worker?: string }} args.promoted - what it runs
 * @param {{ master?: string, db?: string, worker?: string }} args.oldPrimary - oldPrimarySizes
 * @param {string|null} [args.serverTypeOverride] - the failover's `-server-type`
 * @param {string|null} [args.askedWorker] - a `-server-type` a resume could not apply
 * @param {boolean} [args.askedOnly] - only the asked workers' line
 * @param {(type: string) => { vcpu?: number, ram?: number } | null | undefined} args.specOf
 * @param {(type: string) => boolean|null} [args.sold]
 * @returns {{ heading: string, roles: string[], next: string|null, command: string|null } | null}
 */
export function promotedSizeReport({
  envName,
  promotedRegion,
  promoted,
  oldPrimary,
  serverTypeOverride = null,
  askedWorker = null,
  askedOnly = false,
  specOf,
  sold = () => null,
}) {
  /** @type {Array<{ role: 'master'|'db'|'worker', target: string, sellable: boolean }>} */
  const gaps = [];
  /** @type {string[]} */
  const roles = [];
  const unsoldNote = (role, type) =>
    `; ${promotedRegion ?? 'its region'} doesn't sell ${type}, so scale can't put the ${NOUN[role]} on it there`;
  const withSpec = (type) => {
    const spec = specOf(type);
    return typeof spec?.vcpu === 'number' && typeof spec?.ram === 'number'
      ? `${type} (${specText(spec)})`
      : type;
  };
  const asked = askedWorker && !sameType(askedWorker, promoted.worker) ? askedWorker : null;
  for (const role of ROLES) {
    if (role === 'worker' && asked) {
      const sellable = sold(asked) !== false;
      gaps.push({ role, target: asked, sellable });
      roles.push(
        `workers: ${withSpec(String(promoted.worker))} now, you asked for ${withSpec(asked)}` +
          (sellable ? '' : unsoldNote(role, asked)),
      );
      continue;
    }
    if (askedOnly) continue;
    if (role === 'worker' && serverTypeOverride) continue;
    const now = promoted[role];
    const ran = oldPrimary[role];
    if (!now || !ran || sameType(now, ran)) continue;
    const nowSpec = specOf(now);
    const ranSpec = specOf(ran);
    if (!smaller(nowSpec, ranSpec)) continue;
    const sellable = sold(ran) !== false;
    gaps.push({ role, target: ran, sellable });
    roles.push(
      `${NOUN[role]}: ${now} (${specText(nowSpec)}) now, the old primary ran ${ran} ` +
        `(${specText(ranSpec)})${sellable ? '' : unsoldNote(role, ran)}`,
    );
  }
  if (gaps.length === 0) return null;

  const smallerAlso = gaps.some((g) => g.role !== 'worker' || !asked);
  const keptAsked =
    `workers stayed on ${promoted.worker}, not the ${asked} you asked for with -server-type, ` +
    'since replacing them on a resume would have taken the app down';
  const heading = !asked
    ? 'the promoted side runs smaller servers than the old primary did. failover never resizes ' +
      'a server, since a resize that stalls would hold it up, so size them up when it suits you:'
    : smallerAlso
      ? 'the promoted side runs smaller servers than the old primary did, since failover never ' +
        `resizes a server, and its ${keptAsked}. size them when it suits you:`
      : `the promoted side's ${keptAsked}. size them when it suits you:`;
  const actionable = gaps.filter((g) => g.sellable);
  if (actionable.length === 0) return { heading, roles, next: null, command: null };

  const desired = { master: promoted.master, db: promoted.db, worker: promoted.worker };
  for (const g of actionable) desired[g.role] = g.target;
  const one = desired.master;
  const uniform = ROLES.every(
    (role) => sameType(desired[role], one) && sameType(oldPrimary[role], one),
  );
  const dbRestart = actionable.some((g) => g.role === 'db')
    ? ' sizing the database server restarts it once, so pick a quiet time.'
    : '';
  const after =
    `run this once \`vibecarbon deploy ${envName}\` has rebuilt the old primary as the ` +
    'standby, since scale waits for that';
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
