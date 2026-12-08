/**
 * Telemetry orchestrator: payload assembly + fire-and-forget senders.
 * Public functions never throw and never block the command (reportCrash
 * waits at most ~2s — the process is exiting anyway).
 * Wire contract: carbon8-web /api/v1/telemetry/{events,errors}.
 */

import { c, link } from '../colors.js';
import { projectConfigExists } from '../config.js';
import { tierOrNull } from '../deploy/tier-registry.js';
import { loadManifest } from '../project.js';
import { VERSION } from '../version.js';
import { request } from './request.js';
import { sanitizeError } from './sanitize.js';
import { getTelemetryState, isAnalyticsDisabled, markNoticeShown } from './state.js';

function apiBase(env) {
  return env.CARBON8_API_BASE || 'https://carbon8.dev';
}

// In-flight telemetry POSTs, so the process can settle them (or abort them)
// before exit and never wait on one: see settlePendingTelemetry(). The abort
// only frees the process because request() closes the connection with it.
const pendingPosts = new Set();

/**
 * Project context from the project config: the id `create` wrote, provider,
 * deploy target. All null outside a project.
 */
function projectContext(cwd) {
  try {
    if (!projectConfigExists(cwd)) {
      return { project_id: null, provider: null, deploy_target: null };
    }
    const manifest = loadManifest(cwd);
    const envs = manifest.environments || {};
    const envCfg = envs.prod || envs[Object.keys(envs)[0]] || {};
    return {
      project_id: manifest.projectId || null,
      provider: envCfg.provider || null,
      // The tier, which is what the endpoint accepts: the record says
      // `kubernetes` for both k8s tiers (k8s-ha adds ha.enabled).
      deploy_target: tierOrNull(envCfg),
    };
  } catch {
    return { project_id: null, provider: null, deploy_target: null };
  }
}

function buildPayload(command, { cwd, stateDir }) {
  const [major, minor] = process.versions.node.split('.');
  return {
    machine_id: getTelemetryState(stateDir).machineId,
    ...projectContext(cwd),
    command,
    cli_version: VERSION,
    node_version: `${major}.${minor}`,
    platform: process.platform,
    arch: process.arch,
  };
}

function post(path, payload, { env, fetchImpl }) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]);
  const promise = fetchImpl(`${apiBase(env)}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  settleAtExit(promise, controller);
  return promise;
}

/**
 * Hand a background request to settlePendingTelemetry(): the exit path waits
 * for it briefly, then aborts `controller`.
 *
 * @param {Promise<unknown>} promise
 * @param {AbortController} controller
 */
export function settleAtExit(promise, controller) {
  const entry = { promise, controller };
  pendingPosts.add(entry);
  const untrack = () => pendingPosts.delete(entry);
  promise.then(untrack, untrack);
}

/**
 * Let any in-flight telemetry POSTs (event or crash) and the update check
 * finish, or abort them once `graceMs` elapses, whichever comes first. Called from cli.js right
 * before exit so an unreachable telemetry host can never add up to 3s of
 * hang to an otherwise-instant command. Never throws/rejects.
 *
 * @param {{ graceMs?: number }} [opts]
 * @returns {Promise<void>}
 */
export async function settlePendingTelemetry({ graceMs = 250 } = {}) {
  try {
    if (pendingPosts.size === 0) return;
    const entries = [...pendingPosts];
    await Promise.race([
      Promise.allSettled(entries.map((entry) => entry.promise)),
      new Promise((resolve) => {
        // .unref() so this grace timer can't itself hold the process open
        // past a natural exit — see race-timer-loop-hold-census.test.ts.
        const t = setTimeout(resolve, graceMs);
        if (typeof t?.unref === 'function') t.unref();
      }),
    ]);
    for (const entry of entries) {
      if (pendingPosts.has(entry)) entry.controller.abort();
      // A fetch that ignores its signal never settles; stop waiting on it.
      pendingPosts.delete(entry);
    }
  } catch {
    // never break the exit path
  }
}

/**
 * Fire the usage event for a command run. Synchronous facade; the POST
 * happens in the background and all failures vanish.
 *
 * @param {string} command
 * @param {{ env?: NodeJS.ProcessEnv, cwd?: string, stateDir?: string, fetchImpl?: typeof fetch }} [opts]
 */
export function recordCommandStart(
  command,
  { env = process.env, cwd = process.cwd(), stateDir = undefined, fetchImpl = request } = {},
) {
  try {
    if (isAnalyticsDisabled(env, stateDir)) return;
    maybeShowFirstRunNotice(stateDir);
    const payload = buildPayload(command, { cwd, stateDir });
    post('/api/v1/telemetry/events', payload, { env, fetchImpl }).catch(() => {});
  } catch {
    // never break the command
  }
}

/**
 * Report a crash, waiting at most ~2s. Never rejects.
 *
 * @param {string} command
 * @param {Error} error
 * @param {{ env?: NodeJS.ProcessEnv, cwd?: string, stateDir?: string, fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<void>}
 */
export async function reportCrash(
  command,
  error,
  { env = process.env, cwd = process.cwd(), stateDir = undefined, fetchImpl = request } = {},
) {
  try {
    if (isAnalyticsDisabled(env, stateDir)) return;
    const payload = { ...buildPayload(command, { cwd, stateDir }), ...sanitizeError(error) };
    await Promise.race([
      post('/api/v1/telemetry/errors', payload, { env, fetchImpl }).catch(() => {}),
      new Promise((r) => {
        // .unref() so a fast POST win doesn't leave this timer holding the
        // event loop open past the process's own exit.
        const t = setTimeout(r, 2000);
        if (typeof t?.unref === 'function') t.unref();
      }),
    ]);
  } catch {
    // never break the exit path
  }
}

/** One-time disclosure notice, printed to stderr so it never pollutes -json output. */
function maybeShowFirstRunNotice(stateDir) {
  const state = getTelemetryState(stateDir);
  if (state.noticeShown || !process.stderr.isTTY) return;
  markNoticeShown(stateDir);
  console.error(
    c.dim(
      [
        '',
        'carbon8 collects anonymous usage data (command names + versions,',
        'never arguments, paths, or personal data) to improve the CLI.',
        `Details: ${link('https://carbon8.dev/docs/telemetry', undefined, { stream: process.stderr })}`,
        'Opt out: carbon8 telemetry off   (or export DO_NOT_TRACK=1)',
        '',
      ].join('\n'),
    ),
  );
}
