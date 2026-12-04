/**
 * Cross-process operator-uplink lock: two `vibecarbon` processes pushing
 * over one uplink stall each other, which a per-process mutex cannot see.
 * The lock is a directory (atomic `mkdir`) under ~/.vibecarbon/locks/ with a
 * holder.json `{pid, startedAt, label, nonce}`.
 *
 * Reaped, since a SIGKILLed deploy never releases: a dead pid (ESRCH), a
 * holder older than the staleness budget (10 min, above any real push), and
 * a corrupt holder.json (never a permanent block). Within one process,
 * acquirers queue on a promise silently. A wait on another process is logged,
 * and acquiring after one prints an `[uplink]` line for the matrix logs.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { progressLog } from '../cli/progress.js';
import { vibecarbonHome } from '../vibecarbon-home.js';

/**
 * Host-wide lock location, under the CLI's home (vibecarbon-home.js). The
 * test tiers give each file its own home, because vitest workers are real
 * separate processes and would otherwise genuinely serialize the whole test
 * run through one lock (observed on this lock's first parallel run).
 */
export const UPLINK_LOCK_DIR = join(vibecarbonHome(), 'locks', 'uplink-push.lock');

/** Above any legitimate push (settle ladders top out ~4 min). */
const DEFAULT_STALE_MS = 600_000;

const POLL_MS = 2000;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

const holderPath = (lockDir) => join(lockDir, 'holder.json');

function readHolder(lockDir) {
  try {
    return JSON.parse(readFileSync(holderPath(lockDir), 'utf-8'));
  } catch {
    // Missing OR corrupt: either way the holder cannot be trusted to release.
    return null;
  }
}

function holderIsStale(holder, staleMs, now) {
  if (!holder || typeof holder.pid !== 'number') return true;
  if (typeof holder.startedAt !== 'number' || now - holder.startedAt > staleMs) return true;
  try {
    process.kill(holder.pid, 0);
    return false; // alive and within budget
  } catch {
    return true; // ESRCH (dead) — EPERM can't occur for same-user vibecarbon processes
  }
}

/**
 * Acquire the host-wide uplink lock. Resolves with an idempotent release.
 *
 * @param {object} [opts]
 * @param {string} [opts.lockDir]
 * @param {string} [opts.label] - short tag for the wait/acquire log lines
 * @param {number} [opts.staleMs]
 * @param {(ms: number) => Promise<void>} [opts.sleep] - test seam
 * @param {(opts: object) => Promise<() => void>} [opts.acquireHost] - test seam
 * @returns {Promise<() => void>}
 */
export async function acquireUplinkLock(opts = {}) {
  const lockDir = opts.lockDir ?? UPLINK_LOCK_DIR;
  // In-process queue in front of the host lock: compose-ha sends one delta
  // per server from one deploy, and the second send must wait for the first
  // without polling the lock directory or logging a wait on itself. Only the
  // head of this queue touches the host lock.
  const previous = inProcessTail.get(lockDir) ?? Promise.resolve();
  let leave;
  const slot = new Promise((resolve) => {
    leave = resolve;
  });
  const tail = previous.then(() => slot);
  inProcessTail.set(lockDir, tail);
  // Leaving the queue lets the next member in; the last one out empties the
  // map entry, so it never holds a settled promise per lock directory.
  const leaveQueue = () => {
    leave();
    if (inProcessTail.get(lockDir) === tail) inProcessTail.delete(lockDir);
  };
  await previous;
  let releaseHost;
  try {
    // acquireHost: a test seam for the host-wide half.
    releaseHost = await (opts.acquireHost ?? acquireHostLock)({ ...opts, lockDir });
  } catch (err) {
    leaveQueue();
    throw err;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // A host release that throws must not strand the in-process queue.
    try {
      releaseHost();
    } finally {
      leaveQueue();
    }
  };
}

/** lockDir -> the promise the next in-process acquirer waits on. */
const inProcessTail = new Map();

/** The host-wide half: one holder per operator machine, across processes. */
async function acquireHostLock({
  lockDir,
  label = 'push',
  staleMs = DEFAULT_STALE_MS,
  sleep = defaultSleep,
}) {
  mkdirSync(dirname(lockDir), { recursive: true, mode: 0o700 });
  const queuedAt = Date.now();
  let waitedLogged = false;

  for (;;) {
    try {
      mkdirSync(lockDir); // atomic: exactly one process wins
      // The nonce names THIS acquisition: a release compares it, not the pid,
      // so a stale release in the same process (this lock reaped as over-age
      // and re-taken by a later acquisition here) never frees the new holder.
      const nonce = randomUUID();
      writeFileSync(
        holderPath(lockDir),
        JSON.stringify({ pid: process.pid, startedAt: Date.now(), label, nonce }),
      );
      if (waitedLogged) {
        progressLog(
          `[uplink] ${label}: lock acquired after ${Math.round((Date.now() - queuedAt) / 1000)}s wait`,
        );
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        // Only remove OUR acquisition: if a reaper raced us out and someone
        // else now holds it, their holder.json carries a different nonce.
        const holder = readHolder(lockDir);
        if (holder && holder.nonce !== nonce) return;
        rmSync(lockDir, { recursive: true, force: true });
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const holder = readHolder(lockDir);
      if (holderIsStale(holder, staleMs, Date.now())) {
        progressLog(
          `[uplink] ${label}: reaping stale lock (holder pid ${holder?.pid ?? 'unknown'})`,
        );
        rmSync(lockDir, { recursive: true, force: true });
        continue; // race back to the atomic mkdir
      }
      if (!waitedLogged) {
        waitedLogged = true;
        // Without this a queued push looks like a hang — no docker output,
        // nothing, until the other process's transfer drains.
        progressLog(
          `[uplink] ${label}: waiting for a concurrent transfer in another process (pid ${holder.pid})`,
        );
      }
      await sleep(POLL_MS);
    }
  }
}
