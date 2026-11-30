/**
 * A resize the provider abandoned, told apart from a slow one, and the one
 * clear stop when it is.
 *
 * WHY THIS EXISTS
 * ---------------
 * `vibecarbon scale <env> -type <plan>` resizes each k8s node in place: the
 * scale's `pulumi up` changes the server's plan, and the provider then waits
 * for its API to report the new plan. On Vultr that wait is
 * terraform-provider-vultr's waitForPlanUpgrade (600c4429056c, which
 * pulumi-vultr 2.27.1 bridges): it reads the instance's `plan` every few
 * seconds for up to an hour and reads nothing else, so it cannot see a resize
 * Vultr gave up on. Vultr did, twice on 2026-11-27 (vultr/k8s scale):
 *   - run 45994716507: worker-1 went NotReady about two minutes into its
 *     resize and was still NotReady when the e2e budget killed the scale at
 *     60 minutes;
 *   - run 46026681963: the database server never finished. At 59 minutes
 *     Vultr reported it `power stopped`, subscription active, still on its
 *     old plan vc2-1c-2gb.
 * Each time the user would have seen an hour of "Applying infra changes via
 * Pulumi" with the server powered off, and their app down with it when it was
 * the database.
 *
 * THE SIGNAL, FROM EVIDENCE
 * -------------------------
 * A healthy Vultr resize can keep a server powered off on its old plan for
 * most of the resize: Vultr shuts the guest down a few minutes in, keeps it
 * off, then changes the plan and boots it. The database servers did, both
 * times their Postgres logs and uptime can time it:
 *   - run 45994716507 (k8s): the db's update ran 12:32:12 to 12:42:25,
 *     Postgres shut down cleanly at 12:35:25, and the node booted about
 *     12:43: off on the old plan for about 7.0 minutes;
 *   - run 45922250720 (k8s-ha primary): the db's update ended about
 *     02:55:40, Postgres shut down cleanly at 02:46:30, and the node booted
 *     between 02:54:49 and 02:55:49: off on the old plan for about 9.2
 *     minutes.
 * Masters and workers stayed up longer where the logs show it (run
 * 45994716507's master was running four minutes into its own 13.75-minute
 * resize, when it marked worker-1 NotReady; run 45922250720's worker-1 was
 * Ready until about a minute after its update ended). Healthy resizes in
 * seven Vultr runs (45922250720 to 46477456182) took 12 s to 18.6 minutes,
 * the database servers' 8.5 to 10.9.
 * RESIZE_STALL_MINUTES is 20: about twice the longest healthy time off seen
 * (9.2 minutes), while both stalls stayed off for 57 minutes or more. A stall
 * that starts two minutes in now stops about 22 minutes in, not 60. A server
 * still running on its old plan is a migration in progress and never stops
 * anything (the provider's own hour covers it). A read that fails, or one
 * whose power state is missing or unknown, says nothing either way: it
 * neither stops the scale nor restarts the clock. Vultr's `status` and
 * `server_status` ride along in the log and the error, so a later run can
 * tell whether a healthy cold migration shows something a stall does not
 * (the stall of run 46026681963 read `status active`, `server_status ok`).
 *
 * HOW IT STOPS
 * ------------
 * The up is interrupted the way a person at the terminal would, twice. The
 * automation API sends SIGINT for each `abort` its `signal` dispatches
 * (@pulumi/pulumi automation/cmd.js exec), so `signal` is a plain
 * EventTarget that dispatches it twice:
 *   1. the first SIGINT cancels: the engine starts no new step. It still
 *      waits for every step in flight, and the bridged provider's Cancel is a
 *      no-op (pulumi-terraform-bridge v3.114.0 pkg/tfbridge/provider.go), so
 *      the stuck update would hold it for the rest of the hour;
 *   2. the second, once Pulumi has said it is cancelling (its engine
 *      stdout event, on the same event stream as the steps' pre-events,
 *      which the stdout pipe is not; or after TERMINATE_AFTER_MS) and
 *      nothing but in-place updates is in flight, terminates: the engine
 *      closes its plugins and returns, the CLI releases the stack's lock,
 *      and the checkpoint keeps each update still in flight as a pending
 *      update (pulumi v3.259.0 pkg/engine/update.go OnResourceStepPost).
 *      The next refresh drops a
 *      pending update and reads the server's live plan, so the next up
 *      resizes only what is still on the old plan. A create or delete in
 *      flight is waited out first, so a stop never leaves a pending create.
 * tests/integration/iac/resize-stall-cancel.test.ts proves it on the real
 * engine: the stop on Pulumi's cancelling event, the lock, the preview and up
 * of the next scale, and that the next scale neither creates nor deletes a
 * server.
 *
 * Provider-generic: a provider class declares RESIZE_STALL_WATCH and
 * readResizeState (providers/base.js); only Vultr watches today.
 */

import { SERVER_RESOURCE_TYPES } from './create-timeout.js';

/** Minutes a resizing server may sit powered off on its old plan before the scale stops. */
export const RESIZE_STALL_MINUTES = 20;

/** How often each resizing server is read: one GET per server per interval. */
export const RESIZE_STALL_POLL_MS = 30_000;

/**
 * How long the stop waits for Pulumi to say it is cancelling before it
 * sends the second SIGINT anyway. Two signals sent back to back can merge
 * into one, which would only cancel.
 */
export const TERMINATE_AFTER_MS = 5_000;

/** Pulumi's own engine stdout event on the first SIGINT: "^C received; cancelling. ..." */
const CANCELLING = /received; cancelling/;

/**
 * Steps a terminate may leave in flight: the refresh before the next up
 * drops a pending update, and the others write nothing. A create or delete
 * left pending would need the seal's lookup (state-pending.js), so the stop
 * waits for those to finish.
 */
const SAFE_IN_FLIGHT = new Set(['same', 'update', 'refresh', 'read']);

/** `1 minute`, never `1 minutes`. */
function minutes(n) {
  return n === 1 ? '1 minute' : `${n} minutes`;
}

/** The last `::` segment of a URN: the resource's name in the program. */
function logicalName(urn) {
  return (
    String(urn ?? '')
      .split('::')
      .at(-1) || 'server'
  );
}

/**
 * The `role` label of a server, as its program set it: a map on Hetzner,
 * `key:value` tags on the others.
 * @param {unknown} labels
 * @returns {string | null}
 */
function roleOf(labels) {
  if (Array.isArray(labels)) {
    const tag = labels.find((t) => typeof t === 'string' && t.startsWith('role:'));
    return tag ? tag.slice('role:'.length) || null : null;
  }
  if (labels && typeof labels === 'object') {
    const role = /** @type {Record<string, unknown>} */ (labels).role;
    return typeof role === 'string' && role ? role : null;
  }
  return null;
}

/**
 * @typedef {object} Resize
 * @property {string} urn
 * @property {string} id - the provider's id for the server
 * @property {string} name - the name the provider's console shows
 * @property {string | null} role - `master`, `db`, `worker` or another label value
 * @property {string | null} region
 * @property {string | null} publicIp
 * @property {string} oldPlan
 * @property {string} newPlan
 */

/**
 * The resize an engine step is, or null: an in-place `update` of the
 * provider's server type whose plan input changes. The old plan and the
 * names come from the server's recorded state, outputs first (what the
 * provider read back), then inputs.
 *
 * @param {any} metadata - a resourcePreEvent's StepEventMetadata
 * @param {{ serverType: string, planInput: string, publicIpOutput?: string }} spec
 * @returns {Resize | null}
 */
export function resizeOf(metadata, { serverType, planInput, publicIpOutput }) {
  if (metadata?.op !== 'update' || metadata.type !== serverType) return null;
  const oldInputs = metadata.old?.inputs ?? {};
  const oldOutputs = metadata.old?.outputs ?? {};
  const oldPlan = oldOutputs[planInput] ?? oldInputs[planInput];
  const newPlan = metadata.new?.inputs?.[planInput];
  if (typeof oldPlan !== 'string' || typeof newPlan !== 'string' || oldPlan === newPlan) {
    return null;
  }
  const id = metadata.old?.id;
  if (id == null || id === '') return null;
  const serverClass = SERVER_RESOURCE_TYPES[serverType] ?? {};
  /** @param {string | undefined} key */
  const read = (key) => {
    const value = key ? (oldOutputs[key] ?? oldInputs[key]) : undefined;
    return typeof value === 'string' && value !== '' ? value : null;
  };
  return {
    urn: metadata.urn,
    id: String(id),
    name: read(serverClass.nameInput) ?? logicalName(metadata.urn),
    role: roleOf(oldOutputs[serverClass.labelsInput] ?? oldInputs[serverClass.labelsInput]) ?? null,
    region: read(serverClass.locationInput),
    publicIp: read(publicIpOutput),
    oldPlan,
    newPlan,
  };
}

/**
 * @typedef {Resize & {
 *   providerName: string,
 *   offMinutes: number,
 *   since: Date,
 *   rerunCommand: string,
 *   side?: 'primary' | 'standby' | null,
 *   reported?: string | null,
 * }} StallDetails
 */

/** The role as the message names it. */
function roleNoun(role) {
  if (role === 'db') return 'database server';
  if (role === 'master') return 'master';
  if (role === 'worker') return 'worker';
  return 'server';
}

/**
 * What the server being off means for the app, from its role and its
 * cluster's side. A k8s-ha standby serves no traffic: the app stays up on the
 * primary, but a standby without its database server or master cannot take
 * over, so failover waits on it. A worker's pods move to the cluster's other
 * servers once Kubernetes marks it gone, so the app runs on with less room.
 * The database server and the only master of the cluster serving traffic (the
 * primary, or the one cluster) take the app down with them.
 *
 * @param {string | null} role
 * @param {string | null | undefined} side
 */
function impactOf(role, side) {
  if (side === 'standby') {
    if (role === 'worker') {
      return ' It is a worker on your standby cluster, so your app stays up on the primary, and the standby runs one worker short until it is back.';
    }
    return ' It is on your standby cluster, so your app stays up on the primary, but the standby, and with it a failover, is unavailable until it is back.';
  }
  if (role === 'db') {
    return " It is your cluster's database server, so your app may be down while it is off.";
  }
  if (role === 'master') {
    return " It is your cluster's only master, so your app may be down while it is off.";
  }
  if (role === 'worker') {
    return " It is a worker, so your app keeps running on the cluster's other servers, with less room, until it is back.";
  }
  return '';
}

/**
 * The stop's two lines: the error, which says what the provider reports,
 * whose side it is on and what being off means for the app, and the next
 * step, which ends with the command on its own line.
 *
 * What a rerun does (tests/integration/iac/resize-stall-cancel.test.ts): the
 * stopped scale recorded nothing, so the rerun plans the same change. Its
 * refresh reads the server's live plan and drops the stopped update, so a
 * server the provider finished is left alone and the scale goes on to its
 * checks and records the new plan, and one it reverted is resized again, in
 * place, under the same watch. Vibecarbon never starts a server, so one the
 * provider leaves powered off has to be started in its console first.
 *
 * @param {StallDetails} details
 * @returns {{ message: string, hint: string }}
 */
export function describeResizeStall({
  providerName,
  role,
  name,
  id,
  publicIp,
  region,
  oldPlan,
  newPlan,
  offMinutes,
  since,
  rerunCommand,
  side = null,
  reported = null,
}) {
  const facts = [`instance ${id}`, publicIp, region].filter(Boolean).join(', ');
  const at = `${since.toISOString().slice(11, 16)} UTC`;
  const impact = impactOf(role, side);
  const said = reported ? ` (${providerName} reports ${reported})` : '';
  const message =
    `${providerName} has kept the ${roleNoun(role)} ${name} (${facts}) powered off and still on ` +
    `${oldPlan} for ${minutes(offMinutes)}, since ${at}, instead of resizing it to ${newPlan}${said}, ` +
    'so the scale stopped here rather than wait up to an hour on it. A resize that stalls like ' +
    `this is on ${providerName}'s side, not something in your project.${impact}`;
  const hint =
    `check the ${providerName} console first: if it shows ${name} running on ${newPlan}, ` +
    `${providerName} finished the resize late, so just run the same scale again. if not, open a ` +
    `ticket with ${providerName} support quoting instance ${id} and ask them to finish or revert ` +
    'the resize. once every server in this scale is running again (start one in the ' +
    `${providerName} console if it stays off), run the same scale again: it resizes whatever is ` +
    `still on the old plan and finishes the rest.\n  ${rerunCommand}`;
  return { message, hint };
}

/**
 * The stop. `logLines` are the error lines a caller prints (converge-cluster
 * keeps them), `hint` the next step, and `resizeStall` the facts behind both.
 */
export class ResizeStallError extends Error {
  /** @param {StallDetails} details */
  constructor(details) {
    const { message, hint } = describeResizeStall(details);
    super(message);
    this.name = 'ResizeStallError';
    this.hint = hint;
    /** @type {string[]} */
    this.logLines = [message];
    this.resizeStall = details;
  }
}

/**
 * One read of a resizing server. `poweredOn` is null when the provider's
 * power state is missing or one the class does not know: no news, like a
 * failed read. `detail` is what the provider reports, in its own words, for
 * the log and the error.
 * @typedef {{ poweredOn: boolean | null, plan: string | null, detail?: string }} ResizeState
 */

/**
 * The watch one `up` keeps on its resizes.
 *
 * Hand `onEvent` the up's engine events, and
 * `signal` to `stack.up`. Each resize step starts a read of its server every
 * `pollMs`; its end (outputs or failure) stops them. A server read powered
 * off on its old plan starts a clock, any other read clears it, and a read
 * that fails or tells nothing (an unknown power state or no plan) leaves it
 * as it was. When a clock reaches `thresholdMs` the
 * watch records `stalled` and interrupts the up (see HOW IT STOPS above);
 * the caller throws `stalled` once the up returns.
 *
 * Nothing here throws into the up: a fault in the watch only ends the watch.
 *
 * @param {object} opts
 * @param {{ NAME: string, SERVER_RESOURCE_TYPE: string, RESIZE_STALL_WATCH: { planInput: string, publicIpOutput?: string } }} opts.Provider
 * @param {(serverId: string) => Promise<ResizeState>} opts.readResizeState
 * @param {string} opts.rerunCommand - the command the hint ends with
 * @param {'primary' | 'standby' | null} [opts.side] - the cluster's side on k8s-ha, which the message's impact reads
 * @param {number} [opts.thresholdMs]
 * @param {number} [opts.pollMs]
 * @param {number} [opts.terminateAfterMs]
 * @param {() => number} [opts.now]
 * @param {(line: string) => void} [opts.log]
 */
export function createResizeStallWatch({
  Provider,
  readResizeState,
  rerunCommand,
  side = null,
  thresholdMs = RESIZE_STALL_MINUTES * 60_000,
  pollMs = RESIZE_STALL_POLL_MS,
  terminateAfterMs = TERMINATE_AFTER_MS,
  now = Date.now,
  log = () => {},
}) {
  const spec = {
    serverType: Provider.SERVER_RESOURCE_TYPE,
    planInput: Provider.RESIZE_STALL_WATCH.planInput,
    publicIpOutput: Provider.RESIZE_STALL_WATCH.publicIpOutput,
  };
  const signal = new EventTarget();
  /** @type {Map<string, Resize & { offSince: number | null, detail: string | null }>} */
  const resizes = new Map();
  /** @type {Map<string, string>} urn -> op of every step in flight */
  const inFlight = new Map();
  /** @type {ResizeStallError | null} */
  let stalled = null;
  let interrupts = 0;
  let cancelling = false;
  let waitedForCancel = false;
  let ticking = false;
  /** @type {ReturnType<typeof setInterval> | null} */
  let interval = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let fallback = null;

  const interrupt = () => {
    interrupts += 1;
    signal.dispatchEvent(new Event('abort'));
  };

  const stopPolling = () => {
    if (interval) clearInterval(interval);
    interval = null;
  };

  /** The second SIGINT, once Pulumi is cancelling and only updates are in flight. */
  const maybeTerminate = () => {
    if (!stalled || interrupts !== 1) return;
    if (!cancelling && !waitedForCancel) return;
    for (const op of inFlight.values()) if (!SAFE_IN_FLIGHT.has(op)) return;
    interrupt();
  };

  /** @param {Resize & { offSince: number | null, detail: string | null }} resize @param {number} at */
  const stop = (resize, at) => {
    stopPolling();
    const offSince = /** @type {number} */ (resize.offSince);
    const { offSince: _offSince, detail, ...facts } = resize;
    const offMinutes = Math.floor((at - offSince) / 60_000);
    stalled = new ResizeStallError({
      ...facts,
      providerName: Provider.NAME,
      offMinutes,
      since: new Date(offSince),
      rerunCommand,
      side,
      reported: detail,
    });
    log(
      `[resize] ${resize.name} stayed powered off on ${resize.oldPlan} for ${minutes(offMinutes)}; stopping the scale`,
    );
    interrupt();
    fallback = setTimeout(() => {
      waitedForCancel = true;
      maybeTerminate();
    }, terminateAfterMs);
    fallback.unref?.();
    maybeTerminate();
  };

  const thresholdText = minutes(Math.round(thresholdMs / 60_000));

  const tick = async () => {
    if (ticking || stalled) return;
    ticking = true;
    try {
      for (const resize of [...resizes.values()]) {
        /** @type {ResizeState | undefined} */
        let state;
        try {
          state = await readResizeState(resize.id);
        } catch {
          continue;
        }
        if (stalled || !resizes.has(resize.urn)) continue;
        // An unknown power state, or no plan, is no news either.
        if (typeof state?.poweredOn !== 'boolean' || typeof state?.plan !== 'string') continue;
        const at = now();
        const detail = typeof state.detail === 'string' && state.detail ? state.detail : null;
        const offOnOldPlan = !state.poweredOn && state.plan === resize.oldPlan;
        const said = detail ? ` (${detail})` : '';
        if (!offOnOldPlan) {
          if (resize.offSince !== null) {
            log(
              state.plan === resize.oldPlan
                ? `[resize] ${Provider.NAME} has ${resize.name} running again on ${resize.oldPlan}${said}; waiting for its resize to ${resize.newPlan}`
                : `[resize] ${Provider.NAME} has ${resize.name} on ${state.plan} now${said}; waiting for its update to end`,
            );
          }
          resize.offSince = null;
          resize.detail = null;
          continue;
        }
        if (resize.offSince === null) {
          resize.offSince = at;
          log(
            `[resize] ${Provider.NAME} has ${resize.name} powered off on ${resize.oldPlan}${said}; ` +
              `a resize can keep it off for several minutes while ${Provider.NAME} moves it, so the ` +
              `scale stops only if it stays off for ${thresholdText}`,
          );
        } else if (detail && detail !== resize.detail) {
          // What the provider says while it keeps the server off, as it changes.
          log(`[resize] ${Provider.NAME} now reports ${resize.name} as ${detail}`);
        }
        resize.detail = detail;
        if (at - resize.offSince >= thresholdMs) {
          stop(resize, at);
          return;
        }
      }
    } catch {
      // the watch must never fail the up it watches
    } finally {
      ticking = false;
    }
  };

  /** @param {any} event an engine event */
  const onEvent = (event) => {
    try {
      // Pulumi's "cancelling" line, read as the engine event only: it comes
      // on the same stream as the steps' pre-events, so a step started
      // before it is already in flight here. The stdout pipe has no such
      // order.
      const said = event?.stdoutEvent?.message;
      if (stalled && !cancelling && said && CANCELLING.test(String(said))) {
        cancelling = true;
        maybeTerminate();
      }
      const pre = event?.resourcePreEvent?.metadata;
      if (pre?.urn) {
        inFlight.set(pre.urn, pre.op);
        const resize = stalled ? null : resizeOf(pre, spec);
        if (resize) {
          resizes.set(resize.urn, { ...resize, offSince: null, detail: null });
          if (!interval) {
            interval = setInterval(() => void tick(), pollMs);
            interval.unref?.();
          }
        }
        return;
      }
      const done = event?.resOutputsEvent?.metadata ?? event?.resOpFailedEvent?.metadata;
      if (done?.urn) {
        inFlight.delete(done.urn);
        resizes.delete(done.urn);
        if (resizes.size === 0) stopPolling();
        maybeTerminate();
      }
    } catch {
      // the watch must never fail the up it watches
    }
  };

  return {
    /** For `stack.up({ signal })`: each `abort` it dispatches is a SIGINT. */
    signal,
    /** The stop, once the watch has made it. */
    get stalled() {
      return stalled;
    },
    /** One read of every resizing server; the interval calls it. */
    tick,
    onEvent,
    /** Ends the reads and timers; call once the up has returned. */
    stop() {
      stopPolling();
      if (fallback) clearTimeout(fallback);
      fallback = null;
    },
  };
}
