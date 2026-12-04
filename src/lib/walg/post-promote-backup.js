/**
 * The first base backup on a new timeline (H2b, B5).
 *
 * A promotion starts a new timeline in the same lineage folder. Until a base
 * is pushed on it, `restore latest` must replay across the switch and
 * retention can prune the WAL that bridges it, so every promoting command ends
 * with this push (tests/unit/walg/post-promote-backup-census.test.ts).
 *
 * It runs after the RTO-critical steps, after the wal-g role move (a node
 * still standby skips the push) and after the save that clears
 * ha.failoverInFlight. On a restore, after `.vc-prev` is retired: wal-g cannot
 * exclude a path, so that order keeps the old cluster out of the base.
 *
 * A skip is a failure (the timeline still has no base); a retention failure
 * with the base pushed only warns. `failover -abort` never calls it.
 */

import * as p from '@clack/prompts';

/**
 * The one message a failed post-promotion push fails its command with.
 *
 * @param {string} cause one line
 * @param {string} envName
 * @returns {string}
 */
export function postPromoteBackupFailedMessage(cause, envName) {
  return `promoted, but the first base backup on the new timeline failed: ${cause}; run vibecarbon backup ${envName} now`;
}

/** A post-promotion push that did not land a base. */
export class PostPromoteBackupError extends Error {
  /**
   * @param {string} cause
   * @param {string} envName
   */
  constructor(cause, envName) {
    super(postPromoteBackupFailedMessage(cause, envName));
    this.name = 'PostPromoteBackupError';
  }
}

/**
 * How long the push waits for another backup run's lock before it reads as
 * skipped:already-running. That run is a fast standby-role skip or a push of
 * the very base wanted here, so it is waited out, not counted as a failure.
 * compose: the host lock compose-backup.sh takes; backupCompose extends its
 * ssh timeout by it. k8s: the db-container lock every backup Job takes
 * (cronjob.yaml), set as LOCK_WAIT on the Job; it fits inside the Job's
 * activeDeadlineSeconds, which bounds the CLI's wait.
 */
export const POST_PROMOTE_LOCK_WAIT_S = 900;

const firstLine = (err) =>
  String(err instanceof Error ? err.message : err)
    .split('\n')[0]
    .trim();

/**
 * Push a base backup on the node a promotion just made primary.
 *
 * @param {object} args
 * @param {'compose'|'k8s'} args.tier
 * @param {string} args.ip the promoted node (compose) or cluster master (k8s)
 * @param {string} args.sshKeyPath
 * @param {string} [args.projectName] compose: the project (its /opt/<project> dir)
 * @param {string} args.envName the environment as the operator names it
 * @param {number} [args.retain] compose: days of base backups to keep (envConfig.backup.retentionDays)
 * @param {{ warn?: (msg: string) => void }} [args.deps]
 * @returns {Promise<{ name: string }>}
 * @throws {PostPromoteBackupError} when no base was pushed
 */
export async function pushBaseBackupAfterPromote({
  tier,
  ip,
  sshKeyPath,
  projectName,
  envName,
  retain,
  deps = {},
}) {
  const { warn = (msg) => p.log.warn(msg) } = deps;
  if (tier !== 'compose' && tier !== 'k8s') {
    throw new Error(`pushBaseBackupAfterPromote: unknown tier ${JSON.stringify(tier)}`);
  }
  let outcome;
  try {
    if (tier === 'compose') {
      // Lazy: compose/index.js and backup.js sit above the modules that call this.
      const { backupCompose } = await import('../deploy/compose/index.js');
      outcome = await backupCompose(ip, sshKeyPath, projectName, {
        retain,
        lockWaitS: POST_PROMOTE_LOCK_WAIT_S,
      });
    } else {
      const { triggerBackupJob } = await import('../../backup.js');
      outcome = await triggerBackupJob(ip, sshKeyPath, { lockWaitS: POST_PROMOTE_LOCK_WAIT_S });
    }
  } catch (err) {
    throw new PostPromoteBackupError(firstLine(err), envName);
  }
  if (outcome.result !== 'pushed') {
    throw new PostPromoteBackupError(`the backup was skipped (${outcome.reason})`, envName);
  }
  if (outcome.retentionError) {
    warn(
      `Base backup ${outcome.name} is in the bucket, but pruning old backups failed: ${outcome.retentionError}`,
    );
  }
  return { name: outcome.name };
}
