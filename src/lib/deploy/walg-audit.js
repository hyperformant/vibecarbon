/**
 * Deploy-time wal-g audit: like rls-audit.js, probe the live system after
 * the stack is up and fail the deploy on a wrong answer. It guards backups.
 *
 * Inside the db container, `wal-g backup-list --json` proves the whole chain
 * `archive_command` uses (an empty list passes), and `pg_stat_archiver` fails
 * only when its latest event is a failure (both NULL: pass with a note).
 * Skips when backups are off (no prefix, or `s3:///`) and on a `standby`
 * role; no role, no lineage, or a prefix without credentials fails.
 * `requirePrimary: true` (opt-in, for callers that know the node must be
 * primary, such as failover) fails on a standby role instead of skipping.
 * Why: docs/decisions/2026-08-22-every-deploy-proves-wal-g-reaches-its-bucket.md
 */

import { progressLog } from '../cli/progress.js';
import { runWithRetry } from '../retry.js';
import { WALG_ENV_SOURCE } from '../walg/restore-layout.js';
import { VC_COMPOSE } from './compose/command.js';
import { DB_POD, dbExecArgv } from './db-workload.js';

/**
 * SQL read from `pg_stat_archiver`, written for `psql -tAX` (tuples-only,
 * unaligned → one `|`-separated row; NULLs render as empty fields).
 *
 * The trailing boolean is the only derived value and it is computed HERE, in
 * Postgres, on purpose: "is the archiver failing RIGHT NOW" is a timestamp
 * comparison, and doing it in SQL keeps JS from having to parse Postgres'
 * `2026-07-30 12:00:00.123456+00` timestamptz rendering (which is not ISO-8601
 * and is not portably parseable by `new Date`). JS only ever compares it to the
 * literal `t`.
 *
 * Contains NO single quotes — it is embedded inside a `bash -c '...'` word.
 */
export const WALG_ARCHIVER_SQL =
  'SELECT archived_count, failed_count, last_archived_wal, last_failed_wal, ' +
  'last_archived_time, last_failed_time, ' +
  '(last_failed_time IS NOT NULL AND (last_archived_time IS NULL OR ' +
  'last_failed_time > last_archived_time)) FROM pg_stat_archiver';

/**
 * Build the probe body, run inside the db container by both paths. It always
 * exits 0 and prints `KEY=value` lines; the verdict lives in JS
 * (evaluateWalgAudit), so a non-zero exit means the container was unreachable.
 * INVARIANT: no single quotes, in either mode (it is one single-quoted word on
 * the compose path). Pinned by a unit test.
 *
 * Guard order: 0. walg-env.sh resolves the lineage prefix (in a subshell),
 * else `no-lineage` fails; 1. no prefix (or `s3:///…`) means backups are off:
 * skip; 2. role `standby` skips before the credential check (a failure under
 * `requirePrimary`, with `pg_is_in_recovery()` read to say which shape), and
 * no role or an unknown word fails `no-role`; 3. a prefix with no credentials
 * (compose env keys or k8s AWS_SHARED_CREDENTIALS_FILE) fails.
 *
 * @param {{requirePrimary?: boolean}} [opts]
 * @returns {string}
 */
export function buildWalgAuditProbe({ requirePrimary = false } = {}) {
  const standbyBranch = requirePrimary
    ? [
        // Read recovery state for the MESSAGE only — the verdict is already
        // decided by the role. `f` = promoted node still carrying the standby
        // write-guard (the post-failover rot state); `t` = a node that is still
        // a replica and should never have been audited as a primary; empty =
        // psql could not answer, which changes neither.
        `    REC="$(psql -U postgres -d postgres -tAXc "SELECT pg_is_in_recovery()" 2>/dev/null | tr -d "[:space:]")"`,
        '    echo "WALG_AUDIT=fail:stale-standby-role"; echo "WALG_AUDIT_PREFIX=$PFX"',
        '    echo "WALG_AUDIT_RECOVERY=$REC"; exit 0',
      ]
    : ['    echo "WALG_AUDIT=skip:standby-write-guard"; exit 0'];
  return [
    'set -u',
    `if ! ( ${WALG_ENV_SOURCE} ) >/dev/null 2>&1; then echo "WALG_AUDIT=fail:no-lineage"; exit 0; fi`,
    WALG_ENV_SOURCE,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: bash parameter expansion inside a shell script string, not a JS template placeholder
    'PFX="${WALG_S3_PREFIX:-}"',
    'case "$PFX" in "" | s3:///*) echo "WALG_AUDIT=skip:no-backup-target"; exit 0 ;; esac',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: bash parameter expansion inside a shell script string, not a JS template placeholder
    'case "${VC_WALG_ROLE:-}" in',
    '  primary) ;;',
    '  standby)',
    ...standbyBranch,
    '    ;;',
    '  *)',
    '    echo "WALG_AUDIT=fail:no-role"; echo "WALG_AUDIT_PREFIX=$PFX"; exit 0',
    '    ;;',
    'esac',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: bash parameter expansion inside a shell script string, not a JS template placeholder
    'if [ -z "${AWS_ACCESS_KEY_ID:-}" ] && [ ! -s "${AWS_SHARED_CREDENTIALS_FILE:-/nonexistent}" ]; then',
    '  echo "WALG_AUDIT=fail:no-credentials"; echo "WALG_AUDIT_PREFIX=$PFX"; exit 0',
    'fi',
    'LIST="$(wal-g backup-list --json 2>&1)"',
    'RC=$?',
    `ARCHIVER="$(psql -U postgres -d postgres -tAX -c "${WALG_ARCHIVER_SQL}" 2>/dev/null)"`,
    'echo "WALG_AUDIT=probed"',
    'echo "WALG_AUDIT_PREFIX=$PFX"',
    'echo "WALG_AUDIT_RC=$RC"',
    'echo "WALG_AUDIT_ARCHIVER=$ARCHIVER"',
    'echo "WALG_AUDIT_LIST_BEGIN"',
    'echo "$LIST"',
    'echo "WALG_AUDIT_LIST_END"',
    'exit 0',
  ].join('\n');
}

/** The deploy-time probe: a genuine standby skips cleanly. */
export const WALG_AUDIT_PROBE = buildWalgAuditProbe();

/**
 * wal-g's own "the prefix is empty" wording. Some wal-g builds exit non-zero
 * when `backup-list` finds nothing; that is the FRESH-ENVIRONMENT case, not a
 * broken one — the LIST call itself demonstrably reached the bucket in order to
 * discover it was empty. Genuinely broken storage never prints this; it prints
 * credential/connection/NoSuchBucket errors instead.
 */
const WALG_EMPTY_STORAGE_RE = /no backups found|backup list is empty/i;

/** 3 attempts, ~20s worst case — mirrors the SSH transport retry budget. */
export const WALG_AUDIT_RETRY_DELAYS_MS = [5000, 15000];

/**
 * Per-attempt exec ceiling, shared by both deploy paths so neither can drift
 * into being unbounded. The probe is one S3 LIST plus a catalog read. On
 * 2026-11-05 the slowest k8s audit that did not hang took 9.3 s (DigitalOcean
 * and Hetzner), and compose's audit step, which also runs the RLS audit, 16 s
 * (all five providers). So this is a hang backstop (a wedged `docker compose
 * exec` / `kubectl exec`, an apiserver that stopped answering), not a working
 * budget. Bounding it is what turns a hang into a retryable failure the audit
 * can report, and a hang costs this much per attempt: one attempt on
 * DigitalOcean k8s hung until the former 120 s bound killed it, and the retry
 * answered in under a second.
 */
export const WALG_AUDIT_PROBE_TIMEOUT_MS = 30_000;

/**
 * Human-readable "check this by hand" command per deploy path. Keyed by the
 * `path` a caller passes; unknown keys fall back to naming both.
 */
export const VERIFY_HINTS = {
  compose: `${VC_COMPOSE} exec -T db sh -c '${WALG_ENV_SOURCE} && wal-g backup-list'`,
  k8s: `kubectl -n vibecarbon exec ${DB_POD} -- sh -c '${WALG_ENV_SOURCE} && wal-g backup-list'`,
};

/** Keep operator-facing error bodies bounded without losing the useful tail. */
function tail(text, max = 400) {
  const s = String(text ?? '').trim();
  return s.length > max ? `…${s.slice(-max)}` : s;
}

/**
 * Parse the probe's `KEY=value` stdout into a structured record. Pure.
 *
 * @param {string} raw Combined stdout of WALG_AUDIT_PROBE.
 * @returns {{outcome: 'skip'|'fail'|'probed'|'unreadable', reason: string, prefix: string, recovery?: string,
 *   listStatus: number|null, listOutput: string, archiver: {archivedCount: number|null,
 *   failedCount: number|null, lastArchivedWal: string, lastFailedWal: string,
 *   lastArchivedTime: string, lastFailedTime: string, currentlyFailing: boolean,
 *   readable: boolean}}}
 */
export function parseWalgAuditOutput(raw) {
  const text = String(raw ?? '');
  const lines = text.split('\n').map((l) => l.trimEnd());
  const value = (key) => {
    const hit = lines.find((l) => l.startsWith(`${key}=`));
    return hit === undefined ? null : hit.slice(key.length + 1);
  };

  const marker = value('WALG_AUDIT');
  const archiverFields = (value('WALG_AUDIT_ARCHIVER') ?? '').split('|');
  const archiver = {
    archivedCount: archiverFields[0] ? Number(archiverFields[0]) : null,
    failedCount: archiverFields[1] ? Number(archiverFields[1]) : null,
    lastArchivedWal: archiverFields[2] ?? '',
    lastFailedWal: archiverFields[3] ?? '',
    lastArchivedTime: archiverFields[4] ?? '',
    lastFailedTime: archiverFields[5] ?? '',
    currentlyFailing: (archiverFields[6] ?? '').trim() === 't',
    // A 7-field row means psql answered. Anything else (empty string because
    // psql failed, or a truncated row) means "archiver state unknown", which is
    // never on its own a deploy failure.
    readable: archiverFields.length >= 7,
  };

  const begin = lines.indexOf('WALG_AUDIT_LIST_BEGIN');
  const end = lines.indexOf('WALG_AUDIT_LIST_END');
  const listOutput =
    begin >= 0 && end > begin
      ? lines
          .slice(begin + 1, end)
          .join('\n')
          .trim()
      : '';

  const rcRaw = value('WALG_AUDIT_RC');
  const listStatus = rcRaw !== null && rcRaw.trim() !== '' ? Number(rcRaw.trim()) : null;

  if (marker?.startsWith('skip:')) {
    return {
      outcome: 'skip',
      reason: marker.slice('skip:'.length),
      prefix: '',
      listStatus: null,
      listOutput: '',
      archiver,
    };
  }
  if (marker?.startsWith('fail:')) {
    return {
      outcome: 'fail',
      reason: marker.slice('fail:'.length),
      prefix: value('WALG_AUDIT_PREFIX') ?? '',
      // Only the requirePrimary standby branch emits this: `t` / `f` /
      // '' (psql unreachable). Used for the message, never for the verdict.
      recovery: (value('WALG_AUDIT_RECOVERY') ?? '').trim(),
      listStatus: null,
      listOutput: '',
      archiver,
    };
  }
  if (marker !== 'probed' || listStatus === null || Number.isNaN(listStatus)) {
    return {
      outcome: 'unreadable',
      reason: '',
      prefix: value('WALG_AUDIT_PREFIX') ?? '',
      listStatus,
      listOutput,
      archiver,
    };
  }
  return {
    outcome: 'probed',
    reason: '',
    prefix: value('WALG_AUDIT_PREFIX') ?? '',
    listStatus,
    listOutput,
    archiver,
  };
}

/**
 * Count base backups out of `wal-g backup-list --json` output for the success
 * line. The probe merges stderr into the capture (wal-g logs INFO lines there
 * and we want them in failure messages), so slice out the JSON array before
 * counting. Returns null when no array is present —
 * reported as "unknown", never as a misleading 0.
 *
 * @param {string} listOutput
 * @returns {number|null}
 */
export function countWalgBackups(listOutput) {
  const text = String(listOutput ?? '');
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  // An entry counts when it names a backup (wal-g's field name has drifted
  // across versions).
  return parsed.filter((b) => b && (b.backup_name ?? b.BackupName ?? b.name)).length;
}

/**
 * Detail text for the probe's pre-flight `fail:` verdicts — the ones decided
 * from the container's own configuration, before wal-g is worth invoking.
 *
 * @param {{reason: string, prefix: string, recovery?: string}} parsed
 * @returns {string}
 */
function preflightFailureDetail(parsed) {
  if (parsed.reason === 'no-lineage') {
    return (
      'walg-env.sh could not read the database system identifier in PGDATA (pg_controldata), ' +
      'so the db container cannot name its own archive folder and nothing will be archived. ' +
      'Check that /etc/postgresql/walg-env.sh is mounted in the db container'
    );
  }
  if (parsed.reason === 'no-role') {
    return (
      `the db container has no wal-g role: its role file ` +
      `(/var/lib/vibecarbon/role/walg-role) is missing or does not say primary or ` +
      `standby. With no wal-g role, wal-archive.sh keeps every WAL segment (postgres ` +
      `retries it, so pg_wal grows) and the base backup refuses, so nothing reaches ` +
      `${parsed.prefix || 'the configured prefix'}. Run \`vibecarbon deploy <env>\`, which ` +
      `writes the role before the stack starts`
    );
  }
  if (parsed.reason === 'stale-standby-role') {
    // Only reachable under `requirePrimary`, i.e. from a failover that has
    // already promoted this node. Name the mechanism, because the symptom
    // (a healthy, serving database) gives nothing away.
    const shape =
      parsed.recovery === 't'
        ? `and pg_is_in_recovery() says it is STILL A REPLICA; the promotion did not take, so ` +
          `this node is neither archiving nor writable`
        : parsed.recovery === 'f'
          ? `while pg_is_in_recovery() confirms it is NOT in recovery; it really is the primary, ` +
            `running with the standby write-guard still latched`
          : `and pg_is_in_recovery() could not be read, so the promotion state is unconfirmed`;
    return (
      `the db container's wal-g role file still says standby ${shape}. The role is the wal-g ` +
      `WRITE-GUARD: while it reads standby, wal-archive.sh skips every WAL segment and the ` +
      `base-backup path no-ops, so this node archives NOTHING into ` +
      `${parsed.prefix || 'the configured prefix'}, the exact post-failover rot this audit ` +
      `exists to catch. The failover's role write to /var/lib/vibecarbon/role/walg-role did ` +
      `not land`
    );
  }
  return (
    `backups are CONFIGURED (${parsed.prefix || 'a backup prefix is set'}) but no ` +
    `object-storage credentials reached the db container: no AWS_ACCESS_KEY_ID in ` +
    `its environment and no readable AWS_SHARED_CREDENTIALS_FILE. wal-g cannot ` +
    `authenticate, so nothing will ever be archived`
  );
}

/**
 * Turn probe output into a verdict. PURE — this is the single decision point
 * shared by the compose and k8s call sites.
 *
 * @param {string} raw Combined stdout of WALG_AUDIT_PROBE.
 * @returns {{ok: boolean, skipped: boolean, reason: string, prefix: string,
 *   backupCount: number|null, failures: Array<{code: string, detail: string}>,
 *   notes: string[]}}
 */
export function evaluateWalgAudit(raw) {
  const parsed = parseWalgAuditOutput(raw);
  const base = {
    skipped: false,
    reason: parsed.reason,
    prefix: parsed.prefix,
    backupCount: null,
    failures: [],
    notes: [],
  };

  if (parsed.outcome === 'skip') {
    return { ...base, ok: true, skipped: true };
  }
  if (parsed.outcome === 'fail') {
    // Configured-but-broken, caught before wal-g is even worth invoking.
    return {
      ...base,
      ok: false,
      failures: [{ code: parsed.reason, detail: preflightFailureDetail(parsed) }],
    };
  }
  if (parsed.outcome === 'unreadable') {
    return {
      ...base,
      ok: false,
      failures: [
        {
          code: 'probe-unreadable',
          detail:
            'the audit probe produced no usable result; the db container did not run it to ' +
            `completion. Raw output: ${tail(raw) || '(empty)'}`,
        },
      ],
    };
  }

  const failures = [];
  const notes = [];

  const listReachedStorage =
    parsed.listStatus === 0 || WALG_EMPTY_STORAGE_RE.test(parsed.listOutput);
  if (!listReachedStorage) {
    failures.push({
      code: 'storage-unreachable',
      detail:
        `\`wal-g backup-list\` exited ${parsed.listStatus} against ` +
        `${parsed.prefix || '(no prefix reported)'}. wal-g cannot read the backup ` +
        `storage it is configured to write to. wal-g said: ${tail(parsed.listOutput) || '(no output)'}`,
    });
  }

  if (parsed.archiver.currentlyFailing) {
    failures.push({
      code: 'archive-command-failing',
      detail:
        `pg_stat_archiver reports the most recent archive attempt FAILED ` +
        `(last_failed_wal=${parsed.archiver.lastFailedWal || '?'} at ` +
        `${parsed.archiver.lastFailedTime || '?'}, failed_count=` +
        `${parsed.archiver.failedCount ?? '?'}). Either wal-g could not push the segment ` +
        `(postgres keeps it and retries; the db log has a WAL_ARCHIVE_FAILED line with ` +
        `wal-g's error) or the wrapper itself did not run: check that ` +
        `/etc/postgresql/wal-archive.sh is mounted and readable in the db container`,
    });
  }

  const backupCount = countWalgBackups(parsed.listOutput);
  if (failures.length === 0) {
    if (backupCount === 0) {
      notes.push(
        'no base backups exist yet, expected on a new environment; the first one lands ' +
          'with the nightly backup job or `vibecarbon backup <env>`',
      );
    }
    if (!parsed.archiver.readable) {
      notes.push('pg_stat_archiver was unreadable, archiver state unknown (not fatal)');
    } else if (!parsed.archiver.lastArchivedTime) {
      notes.push(
        'no WAL archived yet, expected on a fresh cluster; storage is reachable so the ' +
          'first segment switch will archive',
      );
    }
  }

  return { ...base, ok: failures.length === 0, backupCount, failures, notes };
}

/**
 * Failure codes whose `detail` already names the cause AND the fix, so appending
 * the generic storage-credential differential would only bury it. `stale-standby-role`
 * and `no-role` are the cases: neither is a storage problem at all.
 */
const SELF_EXPLANATORY_CODES = new Set(['stale-standby-role', 'no-role']);

/**
 * Build the operator-facing failure message. Mirrors rlsAuditFailureMessage:
 * name what failed, why it matters, the likely cause, and what to check.
 *
 * @param {{failures: Array<{code: string, detail: string}>, prefix?: string}} result
 * @param {'compose'|'k8s'} [path] Which exec seam to name in the hint.
 * @param {{context?: 'deploy'|'failover'}} [opts] Where this is being raised —
 *   only the framing changes: a deploy REFUSES to finish, a failover has already
 *   promoted and is instead reporting that it completed with dead backups.
 * @returns {string}
 */
export function walgAuditFailureMessage(result, path, { context = 'deploy' } = {}) {
  const failures = result?.failures ?? [];
  const findings = failures.map((f, i) => `(${i + 1}) ${f.detail}`).join(' ');
  const hint = VERIFY_HINTS[path] ?? Object.values(VERIFY_HINTS).join('  |  ');
  const causes =
    failures.length > 0 && failures.every((f) => SELF_EXPLANATORY_CODES.has(f.code))
      ? ''
      : `Likely causes, in order: wrong or expired object-storage credentials ` +
        `(S3_ACCESS_KEY / S3_SECRET_KEY); a bucket that does not exist, or the wrong ` +
        `endpoint/region for it (S3_BACKUP_BUCKET / S3_BUCKET, S3_ENDPOINT, S3_REGION); or ` +
        `blocked egress from the db container to object storage. Reproduce it directly with ` +
        `\`${hint}\`. `;
  const opening =
    context === 'failover'
      ? `BACKUPS: wal-g is NOT working in the promoted database container. It is serving ` +
        `traffic and accumulating ZERO recoverable backups.`
      : `BACKUPS: wal-g is NOT working in the database container. This deployment would come ` +
        `up healthy, serve traffic, and accumulate ZERO recoverable backups.`;
  const closing =
    context === 'failover'
      ? `Failing the failover command so this cannot be read as a clean success.`
      : `Refusing to finish a deploy whose backups do not work.`;
  return `${opening} ${findings} ${causes}${closing}`;
}

/**
 * Failure codes that cannot possibly clear on a retry — a missing env var or
 * unmounted credentials file is the same on attempt 3 as on attempt 1. Burning
 * the 20s budget on them only delays a certain failure.
 *
 * `stale-standby-role` belongs here for the same reason and one more: it is
 * raised mid-failover, where 20s of pointless backoff is 20s of RTO. `no-role`
 * too: only a CLI role write changes the file, never the passing of time.
 */
const NON_RETRYABLE_CODES = new Set([
  'no-credentials',
  'stale-standby-role',
  'no-lineage',
  'no-role',
]);

/** Success/skip one-liner, so a passing audit is visible rather than silent. */
function successLine(result) {
  if (result.skipped) {
    const why =
      {
        'no-backup-target': 'no backup bucket is configured',
        'standby-write-guard': 'this node is the wal-g standby (write-guarded by design)',
      }[result.reason] ?? result.reason;
    return `[walg-audit] skipped, ${why}.`;
  }
  const count =
    result.backupCount === null ? 'unknown' : `${result.backupCount} base backup(s) visible`;
  const notes = result.notes.length ? ` (${result.notes.join('; ')})` : '';
  return `[walg-audit] wal-g reached ${result.prefix || 'the configured prefix'}, ${count}${notes}.`;
}

/**
 * Run the audit through `probe` and THROW when wal-g isn't working.
 *
 * `probe` is the exec seam (returns the probe's stdout), so this module never
 * spawns anything. 3 attempts, 5 s then 15 s apart, as lib/ssh.js: an S3 5xx
 * clears in seconds, while a real misconfiguration costs only ~20 s more.
 * A verdict in NON_RETRYABLE_CODES fails on the first attempt.
 *
 * @param {object} args
 * @param {() => Promise<string>} args.probe
 * @param {'compose'|'k8s'} args.path
 * @param {'deploy'|'failover'} [args.context] Framing for the failure message.
 * @returns {Promise<{ok: boolean, skipped: boolean}>} the passing/skipped verdict
 */
export async function assertWalgBackupsWorking({ probe, path, context = 'deploy' }) {
  let lastResult = null;
  let lastError = null;
  try {
    return await runWithRetry(
      async () => {
        lastError = null;
        const raw = await probe();
        lastResult = evaluateWalgAudit(raw);
        if (!lastResult.ok) {
          const failure = new Error(walgAuditFailureMessage(lastResult, path, { context }));
          failure.walgRetryable = !lastResult.failures.every((f) =>
            NON_RETRYABLE_CODES.has(f.code),
          );
          throw failure;
        }
        progressLog(successLine(lastResult));
        return lastResult;
      },
      {
        delaysMs: WALG_AUDIT_RETRY_DELAYS_MS,
        isTransient: (err) => err?.walgRetryable !== false,
        onRetry: (err, attempt) => {
          lastError = err;
          progressLog(
            `[walg-audit] attempt ${attempt}/${WALG_AUDIT_RETRY_DELAYS_MS.length + 1} failed, ` +
              `retrying in ${WALG_AUDIT_RETRY_DELAYS_MS[attempt - 1] / 1000}s, ` +
              `${String(err?.message ?? err)
                .split('\n')[0]
                .slice(0, 160)}`,
          );
        },
      },
    );
  } catch (err) {
    // A verdict failure already carries the full operator message; an exec
    // failure (container unreachable, kubectl/ssh error) does not, so wrap it
    // in the same shape rather than letting a bare transport error escape.
    if (lastResult && !lastResult.ok) throw err;
    throw new Error(
      walgAuditFailureMessage(
        {
          failures: [
            {
              code: 'probe-exec-failed',
              detail:
                `the backup audit could not be executed inside the db container: ` +
                `${tail(err?.message ?? lastError?.message ?? err)}`,
            },
          ],
        },
        path,
        { context },
      ),
    );
  }
}

/**
 * Single-line shell snippet that runs the probe via `docker compose exec db`.
 * Embedded into the compose migration step's SSH command, exactly as
 * composeRlsAuditShell is. The caller prefixes `cd <remoteDir> && `.
 *
 * The probe is wrapped in ONE single-quoted word, which is why
 * buildWalgAuditProbe must not emit a single quote in either mode.
 *
 * @param {{requirePrimary?: boolean}} [opts]
 * @returns {string}
 */
export function composeWalgAuditShell(opts = {}) {
  return `${VC_COMPOSE} exec -T db bash -c '${buildWalgAuditProbe(opts)}'`;
}

/**
 * kubectl argv (without the leading `kubectl`) that runs the probe in the
 * db pod. Same probe, same evaluator — only the exec seam differs.
 *
 * @param {string} [dbPod]
 * @param {{requirePrimary?: boolean}} [opts]
 * @returns {string[]}
 */
export function k8sWalgAuditArgv(dbPod = DB_POD, opts = {}) {
  return dbExecArgv(['bash', '-c', buildWalgAuditProbe(opts)], { pod: dbPod });
}
