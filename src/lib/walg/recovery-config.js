/**
 * The archive-recovery settings a restore writes into the fetched cluster's
 * postgresql.auto.conf, for both tiers.
 *
 * Sets restore_command (walg-env.sh, then wal-g wal-fetch), recovery_target_action
 * 'promote', recovery_target_timeline 'current' and, for PITR,
 * recovery_target_time. Not the default 'latest': in HA the newest .history in
 * the shared prefix can be a timeline that forked before this base ("requested
 * timeline N is not a child of this server's history", 2026-06-01).
 *
 * First strips every setting it writes, every other recovery_target_* (a base
 * of an earlier restore carries them) and default_transaction_read_only (a
 * stranded write fence). One rendering for both tiers: compose embeds it,
 * k8s gets RESTORE_RECOVERY_CONF (the copies had drifted, M2).
 */

import { LINEAGE_RE, WALG_ENV_SOURCE } from './restore-layout.js';

/**
 * ISO-8601 instant for point-in-time recovery: YYYY-MM-DDTHH:MM:SS then Z or
 * ±HH:MM. The one format restore, the recovery config and the scripts accept.
 */
export const RESTORE_PITR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/;

/** Settings removed from postgresql.auto.conf before the recovery lines go in. */
const RECOVERY_STRIP_SETTINGS = Object.freeze([
  'restore_command',
  'recovery_target',
  'recovery_target_action',
  'recovery_target_inclusive',
  'recovery_target_lsn',
  'recovery_target_name',
  'recovery_target_time',
  'recovery_target_timeline',
  'recovery_target_xid',
  'default_transaction_read_only',
]);

/**
 * @param {{ target: 'latest' | string, lineage: string }} args  `target`:
 *   'latest', or an ISO-8601 instant. `lineage`: the system identifier whose
 *   archive folder holds the backup and its WAL.
 * @returns {{ strip: string[], lines: string[] }}
 */
export function buildRecoveryConfig({ target, lineage }) {
  if (target !== 'latest' && !RESTORE_PITR_RE.test(String(target))) {
    throw new Error(
      `Invalid target ${JSON.stringify(target)}: must be "latest" or an ISO-8601 datetime (e.g. 2026-05-31T12:00:00Z)`,
    );
  }
  if (!LINEAGE_RE.test(String(lineage ?? ''))) {
    throw new Error(
      `buildRecoveryConfig: lineage ${JSON.stringify(lineage)} is not a database system identifier; restore_command is never written unpinned`,
    );
  }
  const lines = [
    // Pinned to the restored lineage: walg-env.sh takes RESTORE_LINEAGE and
    // never runs pg_controldata on a WAL fetch. A failing fetch reads to
    // postgres as "segment not in the archive", which ends a `latest`
    // recovery early and promotes, so nothing that can fail is recomputed
    // per segment.
    `restore_command = 'export RESTORE_LINEAGE=${lineage}; ${WALG_ENV_SOURCE} && wal-g wal-fetch "%f" "%p"'`,
    "recovery_target_action = 'promote'",
    "recovery_target_timeline = 'current'",
  ];
  if (target !== 'latest') lines.push(`recovery_target_time = '${target}'`);
  return { strip: [...RECOVERY_STRIP_SETTINGS], lines };
}

/**
 * Render the config as the text both restore scripts apply: one `-<setting>`
 * row per stripped setting, then the appended lines. The scripts read it row
 * by row, deleting `<setting> = ...` for a `-` row and appending any other.
 *
 * @param {{ strip: string[], lines: string[] }} config
 * @returns {string}
 */
export function renderRecoveryConf({ strip, lines }) {
  for (const name of strip) {
    if (!/^[a-z_]+$/.test(name)) throw new Error(`renderRecoveryConf: bad setting ${name}`);
  }
  for (const line of lines) {
    if (line.startsWith('-') || line.includes('\n')) {
      throw new Error(`renderRecoveryConf: bad line ${JSON.stringify(line)}`);
    }
  }
  return [...strip.map((name) => `-${name}`), ...lines].join('\n');
}
