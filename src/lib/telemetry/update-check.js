/**
 * Async update check. The notice always renders from the on-disk cache
 * (zero added latency); the network refresh is fire-and-forget with a 3s
 * timeout, runs at most once per 24h, and never keeps a finished command
 * waiting (settlePendingTelemetry() cuts it short). The GET carries no body, no
 * identifiers, no cookies — it is a feature, not tracking (see
 * carbon8.dev/docs/telemetry), so it runs regardless of analytics
 * opt-out. CI skips it entirely.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { carbon8Home } from '../carbon8-home.js';
import { c } from '../colors.js';
import { VERSION } from '../version.js';
import { settleAtExit } from './index.js';
import { request } from './request.js';
import { isNewerVersion } from './semver.js';

const FILE_NAME = 'update-check.json';
const TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Update notice from the cached check, or null. Three lines: the yellow
 * prose, a `Run:` label, then the install command indented on its own line
 * in the same cyan the help EXAMPLES use for commands. The label and the
 * indent carry the meaning structurally, so the notice still reads as a
 * command to type when colour is stripped (piped, logged, NO_COLOR); the
 * command line holds nothing but the command, so selecting it copies
 * exactly what you run.
 *
 * @param {{ currentVersion?: string, stateDir?: string }} [opts]
 * @returns {string|null}
 */
export function getUpdateNotice({ currentVersion = VERSION, stateDir = carbon8Home() } = {}) {
  try {
    const cache = JSON.parse(readFileSync(join(stateDir, FILE_NAME), 'utf-8'));
    if (isNewerVersion(cache.latestVersion, currentVersion)) {
      return (
        `${c.warning(`Update available ${currentVersion} → ${cache.latestVersion}`)}\n` +
        `${c.warning('Run:')}\n` +
        `  ${c.info('npm i -g carbon8')}`
      );
    }
  } catch {
    // no cache / corrupt cache — no notice
  }
  return null;
}

/**
 * Refresh the cached latest-version if stale. Never throws, never rejects.
 * Persists attempt time on success or failure to throttle outage retries.
 *
 * @param {{ env?: NodeJS.ProcessEnv, stateDir?: string, fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<void>}
 */
export async function refreshUpdateCache({
  env = process.env,
  stateDir = carbon8Home(),
  fetchImpl = request,
} = {}) {
  try {
    if (env.CI !== undefined && env.CI !== '' && env.CI !== '0') return;
    const file = join(stateDir, FILE_NAME);
    let priorLatestVersion;
    try {
      const cache = JSON.parse(readFileSync(file, 'utf-8'));
      if (Date.now() - Date.parse(cache.checkedAt) < TTL_MS) return;
      priorLatestVersion = cache.latestVersion;
    } catch {
      // missing/corrupt cache — proceed to fetch
    }
    const base = env.CARBON8_API_BASE || 'https://carbon8.dev';
    const exit = new AbortController();
    const check = (async () => {
      const res = await fetchImpl(`${base}/api/v1/cli/version`, {
        signal: AbortSignal.any([exit.signal, AbortSignal.timeout(3000)]),
      });
      if (!res.ok) return undefined;
      const { latest } = await res.json();
      return typeof latest === 'string' ? latest : undefined;
    })();
    settleAtExit(check, exit);
    let latestVersion = priorLatestVersion;
    try {
      latestVersion = (await check) ?? priorLatestVersion;
    } catch {
      // The command ended first. That is not an attempt: the next command asks again.
      if (exit.signal.aborted) return;
      // Network error, timeout, bad JSON: latestVersion stays as prior or undefined
    }
    // Always persist checkedAt on every attempt (success or failure) to throttle retries.
    if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const cacheData = { checkedAt: new Date().toISOString() };
    if (latestVersion !== undefined) cacheData.latestVersion = latestVersion;
    writeFileSync(file, `${JSON.stringify(cacheData, null, 2)}\n`);
  } catch {
    // read-only disk, mkdirSync failure, etc. — all fine, try next time.
  }
}

let noticePrinted = false;

/**
 * Print the update notice once per process, on a TTY only.
 *
 * Every banner-opening command calls this right after the logo box (see
 * introCommand) so an update is the first thing the user reads; cli.js
 * calls it again in its `finally` as the fallback for the few commands
 * that never draw a banner. The once-guard is what keeps those two call
 * sites from double-printing. Always followed by a blank line; the
 * fallback asks for a leading one too because nothing precedes it there.
 *
 * @param {{ currentVersion?: string, stateDir?: string, isTTY?: boolean, leadingBlank?: boolean, log?: (s: string) => void }} [opts]
 * @returns {boolean} true when a notice was printed
 */
export function printUpdateNotice({
  currentVersion = VERSION,
  stateDir = carbon8Home(),
  isTTY = process.stdout.isTTY,
  leadingBlank = false,
  log = console.log,
} = {}) {
  if (noticePrinted || !isTTY) return false;
  const notice = getUpdateNotice({ currentVersion, stateDir });
  if (!notice) return false;
  try {
    // The string carries its own trailing "\n" on top of the one console.log
    // adds: that is the blank line after the notice. `leadingBlank` adds the
    // one before it for call sites with nothing above (cli.js's fallback).
    log(`${leadingBlank ? '\n' : ''}${notice}\n`);
  } catch {
    // A dead stdout (EPIPE) must never surface from here: this runs inside
    // cli.js's finally and would replace the error the user actually hit.
    return false;
  }
  noticePrinted = true;
  return true;
}

/** Test hook: clear the once-per-process guard. */
export function resetUpdateNoticeForTests() {
  noticePrinted = false;
}
