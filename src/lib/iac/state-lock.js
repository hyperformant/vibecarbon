/**
 * Serialize one state read-modify-write per bucket, within this process.
 * syncServerState (server-state.js) is the only holder: its export, edit and
 * import must not interleave with another on the same bucket.
 *
 * HA pairs' Pulumi engines take no lock: with `bucketQuietMs` (hetzner-s3.js)
 * a fresh bucket no longer throttles them. The one race the lock covered, two
 * selects initializing `.pulumi/meta.yaml`, is the `open-state-backend` step
 * (openStateBackend) every HA deploy runs before the pair. Per process and
 * per bucket: separate processes are not serialized.
 * Why: docs/decisions/2026-11-05-ha-pairs-take-no-state-lock-and-open-the-backend-first.md
 */

import { progressLog } from '../cli/progress.js';
import { recordLockWait, recordStateOp } from './state-telemetry.js';

/**
 * Tail of the wait chain per key. Each holder's slot is settled by its release
 * callback and never by the operation's own outcome, so an operation that
 * throws cannot poison the chain for the waiters behind it.
 * @type {Map<string, Promise<void>>}
 */
const tails = new Map();

/** Holders plus waiters per key, tracked synchronously so logs are accurate. */
const depths = new Map();

/** Test seam: observe contention without scraping log lines. */
let waitObserver = null;

/**
 * Run `fn` with exclusive access to `key` within this process. Not re-entrant:
 * a holder that takes its own key again waits for itself.
 *
 * @template T
 * @param {string} key - Serialization key. The state backend URL, so distinct
 *   buckets never block each other.
 * @param {string} label - Short tag for the contention log line.
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withStateLock(key, label, fn) {
  recordStateOp(label.split(' ')[0]);

  const prior = tails.get(key) ?? Promise.resolve();
  let releaseSlot;
  const slot = new Promise((resolve) => {
    releaseSlot = resolve;
  });
  tails.set(
    key,
    prior.then(() => slot),
  );

  // Read depth BEFORE incrementing, synchronously: two calls made in the same
  // tick would both still see 0 after an await.
  const contended = (depths.get(key) ?? 0) > 0;
  depths.set(key, (depths.get(key) ?? 0) + 1);
  const queuedAt = Date.now();
  if (contended) {
    // Without this a waiting operation looks like a hang — no Pulumi output,
    // nothing, until the peer drains.
    progressLog(`[pulumi] ${label}: waiting for a concurrent state operation on this bucket`);
  }

  await prior;
  if (contended) {
    const waitedMs = Date.now() - queuedAt;
    progressLog(`[pulumi] ${label}: state lock acquired after ${Math.round(waitedMs / 1000)}s`);
    recordLockWait(waitedMs);
    waitObserver?.({ key, label, waitedMs });
  }

  try {
    return await fn();
  } finally {
    depths.set(key, Math.max(0, (depths.get(key) ?? 1) - 1));
    releaseSlot();
  }
}

/**
 * Register a callback fired whenever an acquisition had to wait. Returns a
 * disposer. Test-only.
 * @param {null | ((info: {key: string, label: string, waitedMs: number}) => void)} fn
 */
export function observeStateLockWaits(fn) {
  waitObserver = fn;
  return () => {
    waitObserver = null;
  };
}

/** Test-only: drop all chains so one test's contention cannot leak into another. */
export function resetStateLocksForTest() {
  tails.clear();
  depths.clear();
  waitObserver = null;
}
