/**
 * Bounded retry for Hetzner Object Storage read-after-write staleness on the
 * wal-g paths.
 *
 * Hetzner frontends do not share a consistent view at once, so a read right
 * after a write (even from another host) can 404 the bucket or an object.
 * Retrying is safe: a fetch's restore clears PGDATA first, and a push writes
 * its sentinel last. The backup scripts sweep sentinel-less orphans with
 * `wal-g delete garbage BACKUPS --confirm` before deleting (census:
 * tests/unit/deploy/walg-retention-orphan-sweep.test.ts). A missing bucket
 * is still a real answer: ~30 s of backoff, then the original error
 * propagates untouched; anything off the signature fails at once.
 * Why: docs/decisions/2026-07-31-wal-g-retries-hetzner-read-after-write-404s-within-a-bounded.md
 */

import { progressLog } from '../cli/progress.js';
import { runWithRetry } from '../retry.js';

/**
 * The staleness signature, matched against a failed command's message, stdout
 * AND stderr (see `isWalgStaleStorageError` for why all three).
 *
 * Deliberately narrow, the spellings of "object storage says 404": the
 * bucket (`NoSuchBucket`), an object (`NoSuchKey`, no prefix pin: every key
 * here belongs to the backup in hand), the aws-sdk `status code: 404` (also
 * covers a bare `NotFound`), and wal-g's own `object '…' not found in
 * storage`. Excluded: 403/InvalidAccessKeyId and `no backups found`
 * (WALG_EMPTY_STORAGE_RE in walg-audit.js).
 * Why: docs/decisions/2026-07-31-wal-g-retries-hetzner-read-after-write-404s-within-a-bounded.md
 */
export const WALG_STALE_STORAGE_PATTERN =
  /NoSuchBucket|NoSuchKey|status code:\s*404|object '[^']*' not found in storage/i;

/**
 * 5 attempts, 2/4/8/16s — the same ladder `withStateBackendRetry` uses for the
 * pulumi half of this class (exponential from 2s, capped at 30s), so the two
 * recoveries for one storage backend cannot drift apart. ~30s total, which is
 * comfortably longer than every observed propagation delay and short enough to
 * stay invisible next to a restore's multi-minute budget.
 */
export const WALG_STALE_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000];

/**
 * Does this failure look like a stale storage frontend?
 *
 * The signature is hunted across message + stdout + stderr because where wal-g's
 * output lands depends on the transport: `docker compose run` (no `-T`) can
 * merge the container's stderr into stdout, in which case `runCommandAsync`'s
 * rejection message — built from stderr alone — carries none of it.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isWalgStaleStorageError(err) {
  if (!err) return false;
  const parts = [err.message, err.stdout, err.stderr]
    .filter((v) => v !== undefined && v !== null)
    .map((v) => (typeof v === 'string' ? v : String(v)));
  const haystack = parts.length > 0 ? parts.join('\n') : String(err);
  return WALG_STALE_STORAGE_PATTERN.test(haystack);
}

/**
 * Run a wal-g exec under the bounded staleness retry.
 *
 * @template T
 * @param {() => Promise<T>} fn  The exec to run (and possibly re-run).
 * @param {string} desc  What is being retried, for the log line
 *   (e.g. `backup-fetch (restore)`).
 * @param {object} [options]
 * @param {number[]} [options.delaysMs]  Override the delay ladder. Production
 *   callers omit it; tests pass zeros. Attempts = delaysMs.length + 1.
 * @returns {Promise<T>}
 */
export function withWalgStaleStorageRetry(fn, desc, options = {}) {
  const delaysMs = options.delaysMs ?? WALG_STALE_RETRY_DELAYS_MS;
  const attempts = delaysMs.length + 1;
  return runWithRetry(fn, {
    delaysMs,
    isTransient: isWalgStaleStorageError,
    onRetry: (_err, attempt) => {
      // Routed through progressLog so a retry updates an active spinner's line
      // instead of corrupting it (same reason the pulumi retry does).
      progressLog(
        `[walg] ${desc} hit a stale storage frontend (attempt ${attempt}/${attempts}), ` +
          `retrying in ${delaysMs[attempt - 1] / 1000}s`,
      );
    },
  });
}
