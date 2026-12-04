/**
 * Runs an update plan in two parts. First, on every server at once: install
 * the host reporter and Ubuntu's security updates, which is what the daily job
 * does on its own and takes no server out of service. Then one server at a
 * time, in the plan's order: update Docker on compose, and restart when the
 * server needs it. A restart on k8s cordons first (drains a worker; on the
 * master and the db node deletes only the pods that have a copy Ready on
 * another node), reboots, waits for proof the server is back, then uncordons.
 * A failed install stops the run before anything restarts; a failed step
 * after that stops it there, with no later server restarted.
 *
 * Every wait is bounded and proves freshness instead of trusting what the
 * cluster API says: for about 40 s after a reboot the API still shows the node
 * and its pods Ready from before it (see kubelet-liveness.js). So a node counts
 * as back only when it reports the boot id the server itself gave over ssh,
 * and a pod only when its Ready condition turned True after the restart.
 *
 * Downtime is measured from this machine through the app's public readiness,
 * and only when one probe before the first step reaches it. Then a compose
 * server, and a restarted k8s master or db node, is healthy only once the
 * domain answers again too.
 *
 * The run never rejects: a prompt or a log line that throws ends it like a
 * failed step, with the outcomes so far.
 *
 * Every remote command has a timeout and a stdin that ends, so nothing can
 * wait on a prompt. Every wait runs on the injected `now` and `sleep`.
 * Copy lives in ./text.js.
 */
import { setTimeout as timerSleep } from 'node:timers/promises';
import {
  APT_DAILY_UNITS_WAIT_SECONDS,
  APT_LOCK_TIMEOUT_SECONDS,
  aptGet,
  aptQuietUpdate,
  aptWaitForDailyUnits,
  UNATTENDED_UPGRADE,
} from '../deploy/apt.js';
import { waitForKubeletsRenewing } from '../deploy/k8s/kubelet-liveness.js';
import { fetchPublicDomain } from '../deploy/public-domain-probe.js';
import { HOST_STATE_ARGV, hostReporterInstaller, hostReporterScript } from '../host-reporter.js';
import { mainPackage, parseHostState } from '../host-state.js';
import { DOCKER_PACKAGES, DOCKER_SOURCE_ONLY } from '../iac/docker-install.js';
import { perfEnabled, perfRecord } from '../perf.js';
import { pollUntil } from '../retry.js';
import { sshKubectl, sshRun, sshRunScript } from '../ssh.js';
import { describeSshError } from '../status/cluster-snapshot.js';
import { CORDON_MARK } from './inventory.js';
import {
  alreadyCordonedLine,
  backLine,
  consoleHint,
  cordonedHint,
  cordonedLine,
  didNotError,
  dockerUpdatingLine,
  failureWhy,
  healthyLine,
  installHint,
  installingLine,
  noLongerDueLine,
  noRestartAfterAllLine,
  notMeasuredLine,
  rebootCallFailedLine,
  reporterFailedLine,
  restartingLine,
  retryHint,
  SEEN,
  SYSTEM_UPDATES,
  stepFailedError,
  stepLine,
  unexpectedRestartPrompt,
  unmarkFailedLine,
} from './text.js';

const REPORTER_TIMEOUT_MS = 60_000;
/** 1200 s: up to 300 s for the daily apt units to finish, then 900 s to install. */
const INSTALL_TIMEOUT_MS = (APT_DAILY_UNITS_WAIT_SECONDS + 900) * 1000;
/**
 * 1200 s: up to 300 s for the daily apt units, then apt's own wait of up to
 * 300 s for the dpkg lock in the refresh and again in the install, then 300 s
 * to refresh and install.
 */
const DOCKER_TIMEOUT_MS =
  (APT_DAILY_UNITS_WAIT_SECONDS + 2 * APT_LOCK_TIMEOUT_SECONDS + 300) * 1000;
/** From the reboot command to a new boot id over ssh. */
const COME_BACK_BUDGET_MS = 600_000;
/** Each wait after the server is back: the app, the API, the node, its lease, its pods. */
const HEALTHY_BUDGET_MS = 300_000;
const POLL_INTERVAL_MS = 5000;
const POLL_TIMEOUT_MS = 10_000;
/** OpenSSH's own exit status: ssh failed, whatever the remote command did (see ../ssh.js). */
const SSH_FAILED_STATUS = 255;
/** One short remote command: a check, a cordon, a mark. */
const QUICK_TIMEOUT_MS = 30_000;
/** kubectl drain bounds itself at 300 s (drainArgv); this is its ssh call's bound. */
const DRAIN_TIMEOUT_MS = 360_000;
const LIST_NODES_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 5000;
/** How often the compose health wait looks at the monitor's latest probe. */
const DOMAIN_CHECK_MS = 1000;
const LAST_LINES = 5;
/** stdin for every remote command: empty, closed at once, so nothing waits on it. */
const NO_STDIN = '';
const APP_READY_PATH = '/api/health/ready';

/**
 * Installs the security updates the daily job would, the same way it does,
 * once the daily apt units are done, so the two never run apt at once.
 */
const UPGRADE_ARGV = [
  'env',
  'DEBIAN_FRONTEND=noninteractive',
  'sh',
  '-c',
  `${aptWaitForDailyUnits()}; ${UNATTENDED_UPGRADE} --verbose`,
];
/**
 * The reboot starts 2 s after ssh returns, so the command itself never hangs.
 * --collect unloads the transient units even when they failed, so a later run
 * can schedule the reboot again under the same name. systemd-run already gives
 * its timers RemainAfterElapse=no; the flag only states it. It is a timer
 * setting (systemd.timer(5)), so it goes on the timer: with -p it would go to
 * the service, which refuses it. AccuracySec is stated because a timer's
 * default is one minute, and systemd may fire it anywhere in that window.
 */
const REBOOT_ARGV = [
  'systemd-run',
  '--on-active=2',
  '--collect',
  '--timer-property=RemainAfterElapse=no',
  '--timer-property=AccuracySec=100ms',
  '--unit=vibecarbon-update-reboot',
  'systemctl',
  'reboot',
];
/** Boot id, the server's clock and the boot's start, in seconds, from one call. */
const BOOT_ARGV = [
  'sh',
  '-c',
  "cat /proc/sys/kernel/random/boot_id && date -u +%s && sed -n 's/^btime //p' /proc/stat",
];
/**
 * From the previous boot's journal: its last line, time first (when its
 * shutdown stopped logging), then every unit systemd killed because it did not
 * stop in time (`<unit>: State 'stop-sigterm' timed out. Killing.`).
 */
const LAST_BOOT_ARGV = [
  'sh',
  '-c',
  "journalctl --boot=-1 --lines=1 --output=short-unix --quiet --no-pager; journalctl --boot=-1 --output=cat --quiet --no-pager --grep='timed out. Killing' || true",
];

/**
 * `[perf] update.<role>.<phase> <ms>ms node=<name> at=<start>`: one line per
 * phase of each server's step, so a run's lines lay out where each server's
 * time went, and when.
 */
function recordPhase(target, phase, startMs, endMs, more = '') {
  const at = new Date(startMs).toISOString();
  perfRecord(
    `update.${target.role}.${phase}`,
    endMs - startMs,
    `node=${target.name} at=${at}${more}`,
  );
}

/** `fn` as one phase of `target`'s step, on the injected clock. */
async function timed(deps, target, phase, fn) {
  const start = deps.now();
  try {
    return await fn();
  } finally {
    recordPhase(target, phase, start, deps.now());
  }
}

/**
 * Splits a restart by the server's own clocks, which no poll interval blurs:
 * `down` from the reboot command to the new kernel's start, `bootToSsh` from
 * there to the first ssh answer, and, from the previous boot's journal,
 * `shutdown` (units stopping, noting any killed for not stopping in time) and
 * `off` (the rest of `down`: the final stage, the provider's power cycle and
 * firmware). Only under perf tracing, once the server is healthy again, so
 * the extra read stays out of any outage; a journal that cannot be read only
 * leaves the last two out.
 */
async function recordRestart(target, before, after, ssh) {
  if (!perfEnabled() || after.btime === null) return;
  recordPhase(target, 'reboot.down', before.clock * 1000, after.btime * 1000);
  recordPhase(target, 'reboot.bootToSsh', after.btime * 1000, after.clock * 1000);
  let lines;
  try {
    const out = await ssh(LAST_BOOT_ARGV, { timeout: POLL_TIMEOUT_MS, transportRetry: false });
    lines = String(out).split('\n');
  } catch {
    return;
  }
  const end = Number.parseFloat(lines[0]);
  if (!(end >= before.clock && end <= after.btime)) return;
  const killed = [...new Set(lines.slice(1).map((l) => l.split(':')[0].trim()))].filter(Boolean);
  const more = killed.length ? ` killed=${killed.join(',')}` : '';
  recordPhase(target, 'reboot.shutdown', before.clock * 1000, end * 1000, more);
  recordPhase(target, 'reboot.off', end * 1000, after.btime * 1000);
}

/**
 * Docker's own packages, upgraded from Docker's own source only (the refresh
 * reads docker.list alone), keeping any config file the operator changed.
 * Both apt commands run noninteractive, after the daily apt units are done:
 * apt-get update takes the lists lock without waiting for it.
 *
 * @returns {string[]}
 */
function dockerUpdateArgv() {
  const install = aptGet(
    `install -y --only-upgrade -o Dpkg::Options::=--force-confold ${DOCKER_PACKAGES.join(' ')}`,
  );
  return [
    'env',
    'DEBIAN_FRONTEND=noninteractive',
    'sh',
    '-c',
    `${aptWaitForDailyUnits()}; ${aptQuietUpdate(DOCKER_SOURCE_ONLY)} && ${install}`,
  ];
}

export const cordonArgv = (node) => ['cordon', node];
export const markArgv = (node) => ['annotate', 'node', node, `${CORDON_MARK}=true`, '--overwrite'];
export const drainArgv = (node) => [
  'drain',
  node,
  '--ignore-daemonsets',
  '--delete-emptydir-data',
  '--timeout=300s',
];
/** Deletes the named pods and waits until they are gone. */
const deletePodsArgv = (namespace, names) => [
  'delete',
  'pod',
  '-n',
  namespace,
  ...names,
  '--timeout=300s',
];
export const uncordonArgv = (node) => ['uncordon', node];
export const unmarkArgv = (node) => ['annotate', 'node', node, `${CORDON_MARK}-`];

/**
 * @typedef {{ name: string, installed: number, docker: Array<{ name: string, from: string, to: string }> | null, restarted: boolean, outageSeconds: number | null, reporterFailed: boolean, error: string | null, hint: string | null }} StepOutcome
 *   reporterFailed: the plan installed the restart reporter here and it failed.
 * @typedef {{ envName: string, sshKeyPath: string, domain: string | null, projectName: string, yes: boolean, confirm: (message: string) => Promise<boolean>, log: { step: (m: string) => void, info: (m: string) => void, warn: (m: string) => void } }} ExecuteContext
 * @typedef {{ sshRun: Function, sshRunScript: Function, sshKubectl: Function, verifyAppHealth: Function, fetchPublicDomain: Function, now: () => number, sleep: (ms: number, signal?: AbortSignal) => Promise<unknown> }} ExecuteDeps
 */

/** @type {ExecuteDeps} */
const DEFAULT_DEPS = {
  sshRun,
  sshRunScript,
  sshKubectl,
  // Loaded on first use: the compose deploy module is large and only compose needs it.
  verifyAppHealth: async (...args) =>
    (await import('../deploy/compose/index.js')).verifyAppHealth(...args),
  fetchPublicDomain,
  now: Date.now,
  sleep: (ms, signal) => timerSleep(ms, undefined, signal ? { signal } : undefined),
};

/** One line saying why a remote call failed, never the ssh argv. */
function oneLine(err) {
  if (err instanceof SyntaxError) return SEEN.unreadable;
  const line = describeSshError(err);
  if (!line.startsWith('Command failed:')) return line;
  return failureWhy({ status: typeof err?.status === 'number' ? err.status : null });
}

/** Why a command failed, for stepFailedError. */
function whyFailed(err, budgetMs) {
  const status = typeof err?.status === 'number' ? err.status : null;
  if (err?.timedOut || status !== null)
    return failureWhy({ timedOut: err?.timedOut, status, budgetMs });
  return failureWhy({ detail: oneLine(err) });
}

/** The last non-empty lines a failed command printed, stdout then stderr. */
function lastLines(err) {
  return [err?.stdout, err?.stderr]
    .filter((s) => typeof s === 'string')
    .join('\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .slice(-LAST_LINES);
}

/** How many packages unattended-upgrade said it upgraded; the plan's count if it did not say. */
function countUpgraded(out, planned) {
  const text = String(out ?? '');
  const m = text.match(/^Packages that will be upgraded:[ \t]*(.*)$/m);
  if (m) return m[1].split(/\s+/).filter(Boolean).length;
  if (/No packages found that can be upgraded unattended/.test(text)) return 0;
  return planned;
}

/** @returns {{ bootId: string, clock: number, btime: number | null } | null} */
function parseBoot(out) {
  const [bootId = '', clock, btime] = String(out ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const at = Number(clock);
  if (!/^[0-9a-f-]{8,}$/i.test(bootId) || !Number.isFinite(at)) return null;
  const booted = Number(btime);
  return { bootId, clock: at, btime: Number.isFinite(booted) ? booted : null };
}

const isReady = (obj) =>
  obj?.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True') ?? false;

/**
 * Ready, and turned Ready at or after `sinceSeconds`. The kubelet stamps that
 * transition with its own server's clock, and `sinceSeconds` was read from the
 * restarted server's. For a pod on that node it is one clock. For a pod on
 * another node (a controller's pod Ready elsewhere) it compares two servers'
 * clocks, which NTP keeps well under a second apart: negligible next to the
 * minute a restart takes.
 */
function readySince(pod, sinceSeconds) {
  const ready = pod?.status?.conditions?.find((c) => c.type === 'Ready');
  if (ready?.status !== 'True') return false;
  const at = Date.parse(ready.lastTransitionTime ?? '');
  return Number.isFinite(at) && at / 1000 >= sinceSeconds;
}

/**
 * When a pod's status last changed, in seconds: for a Failed pod, when it
 * failed. A pod that says nothing reads as changed long ago.
 */
function lastChangeSeconds(pod) {
  const stamps = [
    ...(pod?.status?.conditions ?? []).map((c) => c?.lastTransitionTime),
    ...(pod?.status?.containerStatuses ?? []).map((c) => c?.state?.terminated?.finishedAt),
  ]
    .map((t) => Date.parse(t ?? ''))
    .filter(Number.isFinite);
  return stamps.length ? Math.max(...stamps) / 1000 : Number.NEGATIVE_INFINITY;
}

const controllerOf = (pod) => pod?.metadata?.ownerReferences?.find((o) => o?.controller);
const controllerUid = (pod) => controllerOf(pod)?.uid;
const isJob = (ref) => ref?.kind === 'Job';
const podName = (pod) => `${pod?.metadata?.namespace}/${pod?.metadata?.name}`;

/**
 * Where a pod on the restarted node stands: 'back', 'waiting' for Ready, or
 * 'replace' when it turned Failed after the restart, which only a replacement
 * that is Ready can answer. A pod that Succeeded, or failed before the
 * restart, is not this restart's doing, and a Job's pod never counts.
 *
 * @returns {'back' | 'waiting' | 'replace'}
 */
function podState(pod, sinceSeconds) {
  // A Job's pod runs to an end: the Job retries it or gives up, and neither
  // says anything about the node.
  if (isJob(controllerOf(pod))) return 'back';
  const phase = pod?.status?.phase;
  if (phase === 'Succeeded') return 'back';
  if (phase === 'Failed') return lastChangeSeconds(pod) >= sinceSeconds ? 'replace' : 'back';
  return readySince(pod, sinceSeconds) ? 'back' : 'waiting';
}

/** A pod of the controller `uid` is Running and Ready since the restart. */
const hasPodBack = (uid, pods, sinceSeconds, except = null) =>
  pods.some(
    (p) =>
      (except === null || (p !== except && p?.metadata?.uid !== except.metadata?.uid)) &&
      controllerUid(p) === uid &&
      p?.status?.phase === 'Running' &&
      readySince(p, sinceSeconds),
  );

/**
 * The pods on `node` whose ReplicaSet has a pod Ready on another node, by
 * namespace. A pod that restarts in place stays listed as Ready at its old
 * address until the kubelet reports again, and requests sent there fail
 * while the other pod answers. Deleted before the reboot, it is out of
 * rotation at once.
 *
 * @param {object[]} pods every pod in the cluster
 * @param {string} node
 * @returns {Map<string, string[]>} pod names by namespace
 */
export function podsWithACopyElsewhere(pods, node) {
  const live = (p) => !p?.metadata?.deletionTimestamp;
  const elsewhere = new Set(
    pods
      .filter((p) => p?.spec?.nodeName !== node && live(p) && p?.status?.phase === 'Running')
      .filter((p) => readySince(p, 0))
      .map(controllerUid),
  );
  const found = new Map();
  for (const pod of pods) {
    if (pod?.spec?.nodeName !== node || !live(pod)) continue;
    const ref = controllerOf(pod);
    if (ref?.kind !== 'ReplicaSet' || !elsewhere.has(ref.uid)) continue;
    const namespace = pod.metadata.namespace;
    found.set(namespace, [...(found.get(namespace) ?? []), pod.metadata.name]);
  }
  return found;
}

/**
 * The controllers of the pods running on a node, Jobs left out: each must
 * have a pod Ready again after the restart. A StatefulSet pod that failed is
 * deleted and recreated under the same name, and until it is bound it is on
 * no node's list, so the node's own pods alone cannot prove it came back. A
 * pod already terminating is left out too: it is on its way out, and its
 * controller may never run a pod again (a StatefulSet scaled down).
 *
 * @param {object[]} pods the node's pods, read before the reboot
 * @returns {Array<{ uid: string, kind: string, name: string, namespace: string }>}
 */
function workloadsOf(pods) {
  const found = new Map();
  for (const pod of pods) {
    const phase = pod?.status?.phase;
    if (phase === 'Succeeded' || phase === 'Failed') continue;
    if (pod?.metadata?.deletionTimestamp) continue;
    const ref = controllerOf(pod);
    if (!ref?.uid || isJob(ref)) continue;
    found.set(ref.uid, {
      uid: ref.uid,
      kind: ref.kind,
      name: ref.name,
      namespace: pod.metadata?.namespace,
    });
  }
  return [...found.values()];
}

/**
 * Poll `probe` every 5 s until it reports done or the budget runs out.
 *
 * @param {() => Promise<{ done: boolean, value?: unknown, seen?: string }>} probe
 * @param {number} budgetMs
 * @param {(err: unknown) => string} onError what a failed probe saw
 * @param {ExecuteDeps} deps
 * @returns {Promise<{ ok: true, value: unknown } | { ok: false, seen: string }>}
 */
async function waitFor(probe, budgetMs, onError, deps) {
  let seen = SEEN.noAnswer;
  let value;
  try {
    await pollUntil(
      async () => {
        try {
          const r = await probe();
          if (r.done) {
            value = r.value;
            return true;
          }
          seen = r.seen ?? seen;
        } catch (err) {
          seen = onError(err);
        }
        return false;
      },
      {
        budgetMs,
        initialDelayMs: POLL_INTERVAL_MS,
        maxDelayMs: POLL_INTERVAL_MS,
        backoffFactor: 1,
        now: deps.now,
        sleep: deps.sleep,
      },
    );
    return { ok: true, value };
  } catch {
    return { ok: false, seen };
  }
}

/** What a failed probe ran into: the socket error's code, else the error's name. */
const probeFailure = (err) => err?.cause?.code ?? err?.code ?? err?.name ?? null;

/**
 * Probe the app's public health every `intervalMs` until stopped. A failed
 * probe or a non-2xx answer opens an outage window at the time that probe
 * started; the next 2xx closes it.
 *
 * @param {{ url: string, probe: (url: string, signal: AbortSignal) => Promise<{ status: number }>, intervalMs?: number, now: () => number, sleep: (ms: number, signal?: AbortSignal) => Promise<unknown> }} options
 * @returns {{
 *   ready: Promise<boolean>,
 *   upSince(at: number): boolean,
 *   last(): { at: number, up: boolean, status: number | null, detail: string | null } | null,
 *   stop(): { windows: Array<{ start: number, end: number }>, totalSeconds: number },
 * }}
 *   `ready` is whether the first probe answered 2xx; `upSince` whether a
 *   probe started at or after `at` did; `last` is the latest probe.
 */
export function startOutageMonitor({ url, probe, intervalMs = POLL_INTERVAL_MS, now, sleep }) {
  const controller = new AbortController();
  /** @type {Array<{ start: number, end: number }>} */
  const windows = [];
  let openedAt = null;
  let lastUpAt = null;
  /** @type {{ at: number, up: boolean, status: number | null, detail: string | null } | null} */
  let latest = null;
  let stopped = false;
  /** @type {(up: boolean) => void} */
  let settleReady = () => {};
  const ready = new Promise((resolve) => {
    settleReady = resolve;
  });
  const loop = async () => {
    while (!stopped) {
      const at = now();
      let status = null;
      let detail = null;
      try {
        const res = await probe(url, controller.signal);
        status = typeof res?.status === 'number' ? res.status : null;
      } catch (err) {
        detail = probeFailure(err);
      }
      if (stopped) return;
      const up = status !== null && status >= 200 && status < 300;
      latest = { at, up, status, detail };
      settleReady(up);
      if (up) lastUpAt = at;
      if (!up && openedAt === null) openedAt = at;
      else if (up && openedAt !== null) {
        windows.push({ start: openedAt, end: at });
        openedAt = null;
      }
      try {
        await sleep(Math.max(0, at + intervalMs - now()), controller.signal);
      } catch {
        return;
      }
    }
  };
  loop().catch(() => {});
  return {
    ready,
    upSince: (at) => lastUpAt !== null && lastUpAt >= at,
    last: () => (latest ? { ...latest } : null),
    stop() {
      if (!stopped) {
        stopped = true;
        controller.abort();
        settleReady(false);
        if (openedAt !== null) {
          windows.push({ start: openedAt, end: now() });
          openedAt = null;
        }
      }
      const totalMs = windows.reduce((n, w) => n + (w.end - w.start), 0);
      return { windows: windows.map((w) => ({ ...w })), totalSeconds: totalMs / 1000 };
    },
  };
}

/** Seconds of the windows that fall between start and end. */
function overlapSeconds(windows, start, end) {
  const ms = windows.reduce(
    (n, w) => n + Math.max(0, Math.min(w.end, end) - Math.max(w.start, start)),
    0,
  );
  return ms / 1000;
}

/**
 * Release what the confirmed plan listed as left by an earlier, interrupted
 * `update`: uncordon a node it left cordoned and remove the mark, or only
 * remove the mark from a node someone has uncordoned since. Each cluster is
 * read again first, so only a node that still carries CORDON_MARK is touched,
 * one that is no longer Ready stays cordoned, and a node whose cordon changed
 * since the plan is left as it is. A failed uncordon leaves the node marked,
 * so the next run tries again; a mark that stays is a warning, since the node
 * is in service.
 *
 * @param {import('./inventory.js').Leftover[]} leftovers
 * @param {{ sshKubectl?: Function, sshKeyPath: string, log?: { warn: (m: string) => void } }} deps
 * @returns {Promise<{ released: string[], unmarked: string[], failed: Array<{ name: string, reason: string }> }>}
 *   released: uncordoned; unmarked: only the mark removed.
 */
export async function releaseLeftoverCordons(leftovers, deps) {
  const kubectl = deps.sshKubectl ?? sshKubectl;
  const key = deps.sshKeyPath;
  const warn = (m) => deps.log?.warn(m);
  const opts = { timeout: QUICK_TIMEOUT_MS, input: NO_STDIN };
  const released = [];
  const unmarked = [];
  const failed = [];
  const kubectlSaid = (err) =>
    err instanceof SyntaxError ? SEEN.unreadable : SEEN.kubectlFailed(oneLine(err));
  /** @returns {Promise<boolean>} whether the mark is gone */
  const unmark = async (ip, name) => {
    try {
      await kubectl(ip, key, unmarkArgv(name), opts);
      return true;
    } catch (err) {
      // In service, still marked: the next run lists it and removes the mark.
      warn(unmarkFailedLine(name, kubectlSaid(err)));
      return false;
    }
  };
  const byMaster = Map.groupBy(leftovers, (l) => l.masterIp);
  for (const [ip, planned] of byMaster) {
    let nodes;
    try {
      const out = await kubectl(ip, key, ['get', 'nodes', '-o', 'json'], {
        ...opts,
        timeout: LIST_NODES_TIMEOUT_MS,
      });
      nodes = JSON.parse(out).items ?? [];
    } catch (err) {
      for (const { name } of planned) failed.push({ name, reason: kubectlSaid(err) });
      continue;
    }
    for (const { name, cordoned } of planned) {
      const node = nodes.find((n) => n?.metadata?.name === name);
      // Gone, or no longer marked: not this run's to release.
      if (!node || !(CORDON_MARK in (node.metadata?.annotations ?? {}))) continue;
      if (!cordoned) {
        // The plan said only the mark goes: cordoned again since, it is left alone.
        if (node.spec?.unschedulable === true) continue;
        if (await unmark(ip, name)) unmarked.push(name);
        continue;
      }
      if (!isReady(node)) {
        failed.push({ name, reason: 'it is not Ready' });
        continue;
      }
      try {
        await kubectl(ip, key, uncordonArgv(name), opts);
      } catch (err) {
        failed.push({ name, reason: kubectlSaid(err) });
        continue;
      }
      released.push(name);
      await unmark(ip, name);
    }
  }
  return { released, unmarked, failed };
}

function fail(outcome, error, hint) {
  outcome.error = error;
  outcome.hint = hint;
  return outcome;
}

/** @returns {StepOutcome} */
const newOutcome = (name) => ({
  name,
  installed: 0,
  docker: null,
  restarted: false,
  outageSeconds: null,
  reporterFailed: false,
  error: null,
  hint: null,
});

const thrownMessage = (err) => (err instanceof Error ? err.message : String(err));

/**
 * @param {import('./plan.js').UpdatePlan} plan
 * @param {ExecuteContext} ctx
 * @param {Partial<ExecuteDeps>} [deps]
 * @returns {Promise<{ outcomes: StepOutcome[], becameDue: Array<{ name: string, package: string }>, stoppedAt: StepOutcome | null }>}
 *   Never rejects: a prompt or a log line that throws stops the run at that
 *   step, with the thrown message as its error.
 */
export async function executeUpdatePlan(plan, ctx, deps = {}) {
  /** @type {ExecuteDeps} */
  const d = { ...DEFAULT_DEPS, ...deps };
  /** @type {StepOutcome[]} */
  const outcomes = [];
  const becameDue = [];
  const spans = [];
  let stoppedAt = null;
  let measured = false;
  // The app's public readiness, as its users reach it.
  const readyUrl = ctx.domain ? `https://${ctx.domain}/api/health/ready` : null;
  const monitor = readyUrl
    ? startOutageMonitor({
        url: readyUrl,
        probe: (url, signal) =>
          d.fetchPublicDomain(url, {
            signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
          }),
        now: d.now,
        sleep: d.sleep,
      })
    : null;
  try {
    // The monitor's first probe is the baseline: when this machine cannot
    // reach the app before anything changed, a window would measure this
    // machine, not the update.
    if (monitor) {
      measured = await monitor.ready;
      if (!measured) {
        const first = monitor.last();
        monitor.stop();
        ctx.log.warn(notMeasuredLine(ctx.domain, first?.status ?? null));
      }
    }
    const watch = measured ? monitor : null;
    const runStart = d.now();
    for (const step of plan.steps) outcomes.push(newOutcome(step.target.name));
    await Promise.all(plan.steps.map((step, i) => installOn(step, outcomes[i], { ctx, deps: d })));
    const failedInstalls = outcomes.filter((o) => o.error);
    if (failedInstalls.length > 0) {
      // Nothing restarts on a fleet that is only partly updated.
      stoppedAt = failedInstalls[0];
      spans.push({ outcome: outcomes[0], start: runStart, end: d.now() });
      for (const o of failedInstalls.slice(1)) ctx.log.warn(o.error);
    }
    for (const [i, step] of plan.steps.entries()) {
      if (stoppedAt) break;
      const { name } = step.target;
      const outcome = outcomes[i];
      // Whether this run holds a cordon on the node right now.
      const live = { cordoned: false };
      // The installs ran on every server together: their time counts once, on the first.
      const start = i === 0 ? runStart : d.now();
      try {
        ctx.log.step(stepLine({ name, index: i + 1, total: plan.steps.length }));
        await runStep(step, outcome, { ctx, deps: d, becameDue, monitor: watch, live });
      } catch (err) {
        // A prompt or a log line threw (a cancelled prompt, a closed stdout).
        const hint = live.cordoned ? cordonedHint(ctx.envName) : retryHint(ctx.envName);
        fail(outcome, thrownMessage(err), hint);
      } finally {
        const end = d.now();
        spans.push({ outcome, start, end });
        recordPhase(step.target, 'step', start, end);
      }
      if (outcome.error) stoppedAt = outcome;
    }
  } catch (err) {
    // The baseline's warning stops the run before its first server. The only
    // other line outside a step is a second failed install's, after the stop.
    const next = stoppedAt ? null : plan.steps[outcomes.length];
    if (next) {
      stoppedAt = fail(newOutcome(next.target.name), thrownMessage(err), retryHint(ctx.envName));
      outcomes.push(stoppedAt);
    }
  } finally {
    const windows = monitor ? monitor.stop().windows : [];
    const spanOf = new Map(spans.map((span) => [span.outcome, span]));
    for (const outcome of outcomes) {
      const span = spanOf.get(outcome);
      // A server the run stopped before has no time of its own in it.
      const seconds = span ? overlapSeconds(windows, span.start, span.end) : 0;
      outcome.outageSeconds = measured ? seconds : null;
    }
  }
  return { outcomes, becameDue, stoppedAt };
}

/**
 * One server's reporter and Ubuntu updates. Runs beside every other server's,
 * so it never rejects: a failure, a thrown log line included, is the outcome's.
 */
async function installOn(step, outcome, run) {
  const { ctx, deps } = run;
  const { target } = step;
  const { name, ip } = target;
  const key = ctx.sshKeyPath;
  try {
    try {
      await timed(deps, target, 'reporter', () =>
        deps.sshRunScript(ip, key, hostReporterInstaller(), {
          timeout: REPORTER_TIMEOUT_MS,
          input: NO_STDIN,
        }),
      );
    } catch (err) {
      // Not a reason to stop: the updates go on. A reporter the plan installed
      // is recorded, so the run does not end as current without it.
      ctx.log.warn(reporterFailedLine(name, oneLine(err)));
      if (step.installReporter) outcome.reporterFailed = true;
    }
    if (step.install === 0) return outcome;

    ctx.log.step(installingLine(name, step.install));
    try {
      const out = await timed(deps, target, 'install', () =>
        deps.sshRun(ip, key, UPGRADE_ARGV, { input: NO_STDIN, timeout: INSTALL_TIMEOUT_MS }),
      );
      outcome.installed = countUpgraded(out, step.install);
    } catch (err) {
      const error = stepFailedError({
        action: 'install',
        name,
        why: whyFailed(err, INSTALL_TIMEOUT_MS),
        lines: lastLines(err),
      });
      fail(outcome, error, installHint({ envName: ctx.envName, name }));
    }
  } catch (err) {
    fail(outcome, thrownMessage(err), retryHint(ctx.envName));
  }
  return outcome;
}

/**
 * One server, after every server's installs: Docker, the restart check, then
 * the restart or the health wait a Docker update needs.
 */
async function runStep(step, outcome, run) {
  const { ctx, deps } = run;
  const { target } = step;
  const { name, ip } = target;
  const key = ctx.sshKeyPath;
  const ssh = (argv, opts) => deps.sshRun(ip, key, argv, { input: NO_STDIN, ...opts });

  const dockerPackages = step.docker?.packages ?? [];
  if (dockerPackages.length > 0) {
    ctx.log.step(dockerUpdatingLine(name));
    try {
      await timed(deps, target, 'docker', () =>
        ssh(dockerUpdateArgv(), { timeout: DOCKER_TIMEOUT_MS }),
      );
      outcome.docker = dockerPackages;
    } catch (err) {
      const error = stepFailedError({
        action: 'docker',
        name,
        why: whyFailed(err, DOCKER_TIMEOUT_MS),
        lines: lastLines(err),
      });
      return fail(outcome, error, installHint({ envName: ctx.envName, name }));
    }
  }

  let host = null;
  let checkError = null;
  try {
    host = parseHostState(
      await ssh(HOST_STATE_ARGV, { input: hostReporterScript(), timeout: QUICK_TIMEOUT_MS }),
    );
    if (!host) checkError = stepFailedError({ action: 'check', name, why: SEEN.unreadable });
  } catch (err) {
    checkError = stepFailedError({
      action: 'check',
      name,
      why: whyFailed(err, QUICK_TIMEOUT_MS),
      lines: lastLines(err),
    });
  }
  if (checkError) {
    // Docker restarted every container: the app is waited on all the same.
    if (outcome.docker && !(await appIsBack(target, outcome, run))) return outcome;
    return fail(outcome, checkError, retryHint(ctx.envName));
  }

  if (await restartNow(step, host, run)) return restartServer(step, outcome, run);
  if (outcome.docker) await appIsBack(target, outcome, run);
  return outcome;
}

/**
 * Restart when the plan said due or likely and the server still says it needs
 * one (/var/run/reboot-required, read after the install). A restart the plan
 * did not show is asked about, or with -y left for the next run.
 */
async function restartNow(step, host, run) {
  const { ctx, becameDue } = run;
  const { target } = step;
  if (step.restart === 'due') {
    if (!host.rebootRequired) ctx.log.info(noLongerDueLine(target.name));
    return host.rebootRequired;
  }
  if (step.restart === 'likely') {
    if (!host.rebootRequired) ctx.log.info(noRestartAfterAllLine(target.name));
    return host.rebootRequired;
  }
  if (!host.rebootRequired) return false;
  const pkg = mainPackage(host.packages) ?? SYSTEM_UPDATES;
  if (!ctx.yes && (await ctx.confirm(unexpectedRestartPrompt({ target, pkg })))) return true;
  becameDue.push({ name: target.name, package: pkg });
  return false;
}

/**
 * compose: the app on the server answers its readiness check, then, when
 * downtime is measured, the domain answers 2xx again, all in one budget. The
 * server's own check never passes through the proxy users reach the app by.
 */
async function waitForApp(target, run) {
  const { ctx, deps, monitor } = run;
  const start = deps.now();
  let res;
  try {
    res = await deps.verifyAppHealth(target.ip, ctx.sshKeyPath, ctx.projectName, {
      domain: ctx.domain,
      budgetMs: HEALTHY_BUDGET_MS,
      path: APP_READY_PATH,
    });
  } catch (err) {
    return { ok: false, seen: SEEN.sshFailed(oneLine(err)) };
  }
  if (!res?.healthy) return { ok: false, seen: SEEN.appUnhealthy(res?.status ?? 'none') };
  if (!monitor) return { ok: true };
  return domainAnswers(run, start + HEALTHY_BUDGET_MS);
}

/**
 * Wait until a probe that started from now on found the domain up (2xx), or
 * until `deadline`. Only runs when downtime is measured: the baseline probe
 * reached the domain before anything changed.
 *
 * @returns {Promise<{ ok: true } | { ok: false, seen: string }>}
 */
async function domainAnswers(run, deadline) {
  const { ctx, deps, monitor } = run;
  const from = deps.now();
  while (!monitor.upSince(from)) {
    const left = deadline - deps.now();
    if (left <= 0) {
      const last = monitor.last();
      const down = last && !last.up ? last : { status: null, detail: null };
      return {
        ok: false,
        seen: SEEN.domainDown({ domain: ctx.domain, status: down.status, detail: down.detail }),
      };
    }
    await deps.sleep(Math.min(DOMAIN_CHECK_MS, left));
  }
  return { ok: true };
}

/** compose: wait for the app; false when it failed the step. */
async function appIsBack(target, outcome, run) {
  const { ctx } = run;
  const app = await timed(run.deps, target, 'healthy.app', () => waitForApp(target, run));
  if (!app.ok) {
    const error = didNotError({
      name: target.name,
      what: 'become healthy',
      budgetMs: HEALTHY_BUDGET_MS,
      seen: app.seen,
    });
    fail(outcome, error, consoleHint(ctx.envName));
    return false;
  }
  ctx.log.step(healthyLine(target.name, false));
  return true;
}

/**
 * Cordon (k8s), reboot, wait for a new boot id, then wait for the server to be
 * healthy: the app on compose; on k8s the API (master), the node with its new
 * boot id and its kubelet's lease, then its pods and the controllers that had
 * pods on it. A drained worker is uncordoned after its pods are back, the
 * master and the db node before (see the release below). A failure while the
 * cordon is held leaves the node cordoned and marked, so the next run releases
 * it. A node the operator cordoned is left to them: no mark, no uncordon.
 */
async function restartServer(step, outcome, run) {
  const { ctx, deps, live } = run;
  const { target } = step;
  const { name, ip } = target;
  const key = ctx.sshKeyPath;
  const k8s = target.kind === 'k8s';
  const node = target.nodeName ?? name;
  const drained = k8s && target.role === 'worker';
  /** @type {ReturnType<typeof workloadsOf>} */
  let workloads = [];
  const ssh = (argv, opts) => deps.sshRun(ip, key, argv, { input: NO_STDIN, ...opts });
  const kubectl = (argv, opts) =>
    deps.sshKubectl(target.masterIp, key, argv, {
      input: NO_STDIN,
      timeout: QUICK_TIMEOUT_MS,
      ...opts,
    });
  const failed = (action, err, budgetMs, hint) =>
    fail(
      outcome,
      stepFailedError({ action, name, why: whyFailed(err, budgetMs), lines: lastLines(err) }),
      hint,
    );
  // While this run holds the cordon, every failure says so: the next run releases it.
  const held = () => (live.cordoned ? cordonedHint(ctx.envName) : null);
  const beforeHint = () => held() ?? retryHint(ctx.envName);
  const afterHint = () => held() ?? consoleHint(ctx.envName);

  if (k8s) {
    let current;
    try {
      current = JSON.parse(await kubectl(['get', 'node', node, '-o', 'json']));
    } catch (err) {
      return failed('cordon', err, QUICK_TIMEOUT_MS, retryHint(ctx.envName));
    }
    // Cordoned without the mark is the operator's cordon. With the mark, an
    // earlier run left it, and this run takes it over and releases it.
    if (
      current?.spec?.unschedulable === true &&
      !(CORDON_MARK in (current.metadata?.annotations ?? {}))
    ) {
      ctx.log.info(alreadyCordonedLine(name));
    } else {
      // The mark goes first: a mark on a node that is not cordoned is released
      // as a no-op, a cordon without the mark would never be released.
      try {
        await kubectl(markArgv(node));
      } catch (err) {
        return failed('mark', err, QUICK_TIMEOUT_MS, retryHint(ctx.envName));
      }
      try {
        await kubectl(cordonArgv(node));
      } catch (err) {
        return failed('cordon', err, QUICK_TIMEOUT_MS, retryHint(ctx.envName));
      }
      live.cordoned = true;
    }
    ctx.log.step(cordonedLine(name, drained));
    if (drained) {
      try {
        await timed(deps, target, 'drain', () =>
          kubectl(drainArgv(node), { timeout: DRAIN_TIMEOUT_MS }),
        );
      } catch (err) {
        return failed('drain', err, DRAIN_TIMEOUT_MS, beforeHint());
      }
    } else {
      // The master and the db node keep the pods only they can run. A pod
      // with a copy Ready on another node leaves first (podsWithACopyElsewhere).
      try {
        const pods = JSON.parse(await kubectl(ALL_PODS_ARGV)).items ?? [];
        const leaving = [...podsWithACopyElsewhere(pods, node)];
        if (leaving.length > 0) {
          await timed(deps, target, 'drain', async () => {
            for (const [namespace, names] of leaving)
              await kubectl(deletePodsArgv(namespace, names), { timeout: DRAIN_TIMEOUT_MS });
          });
        }
      } catch (err) {
        return failed('drain', err, DRAIN_TIMEOUT_MS, beforeHint());
      }
    }
    // What runs on the node now, after the drain, is what must come back.
    try {
      workloads = workloadsOf(JSON.parse(await kubectl(nodePodsArgv(node))).items ?? []);
    } catch (err) {
      return failed('restart', err, QUICK_TIMEOUT_MS, beforeHint());
    }
  }

  // The clock is read with the boot id: pods on k8s count only from here on.
  let before;
  try {
    before = parseBoot(await ssh(BOOT_ARGV, { timeout: QUICK_TIMEOUT_MS }));
  } catch (err) {
    return failed('restart', err, QUICK_TIMEOUT_MS, beforeHint());
  }
  if (!before) {
    const error = stepFailedError({ action: 'restart', name, why: SEEN.unreadable });
    return fail(outcome, error, beforeHint());
  }
  ctx.log.step(restartingLine(name));
  const rebootAt = deps.now();
  try {
    await ssh(REBOOT_ARGV, { timeout: QUICK_TIMEOUT_MS, transportRetry: false });
  } catch (err) {
    // A non-zero exit of the command's own is systemd-run refusing: nothing
    // was scheduled. When ssh itself failed or timed out, the reboot may have
    // been scheduled before the session died: only the boot id can say.
    const sshFailed = err?.status === SSH_FAILED_STATUS || Boolean(err?.timedOut);
    if (!sshFailed) return failed('restart', err, QUICK_TIMEOUT_MS, beforeHint());
    ctx.log.warn(rebootCallFailedLine(name, oneLine(err)));
  }

  const back = await waitFor(
    async () => {
      const now = parseBoot(
        await ssh(BOOT_ARGV, { timeout: POLL_TIMEOUT_MS, transportRetry: false }),
      );
      if (!now) return { done: false, seen: SEEN.unreadable };
      if (now.bootId === before.bootId) return { done: false, seen: SEEN.oldBootId };
      return { done: true, value: now };
    },
    COME_BACK_BUDGET_MS,
    (err) => SEEN.sshFailed(oneLine(err)),
    deps,
  );
  recordPhase(target, 'comeBack', rebootAt, deps.now());
  if (!back.ok) {
    const error = didNotError({
      name,
      what: 'come back',
      budgetMs: COME_BACK_BUDGET_MS,
      seen: back.seen,
    });
    return fail(outcome, error, afterHint());
  }
  outcome.restarted = true;
  ctx.log.step(backLine(name));
  const after = /** @type {{ bootId: string, clock: number, btime: number | null }} */ (back.value);

  if (!k8s) {
    if (await appIsBack(target, outcome, run)) await recordRestart(target, before, after, ssh);
    return outcome;
  }

  const notHealthy = (seen) =>
    fail(
      outcome,
      didNotError({ name, what: 'become healthy', budgetMs: HEALTHY_BUDGET_MS, seen }),
      afterHint(),
    );
  const poll = { timeout: POLL_TIMEOUT_MS, transportRetry: false };
  const kubectlSeen = (err) =>
    err instanceof SyntaxError ? SEEN.unreadable : SEEN.kubectlFailed(oneLine(err));

  // Each wait below is one phase: healthy.<what>.
  const wait = (what, fn) => timed(deps, target, `healthy.${what}`, fn);
  if (target.role === 'master') {
    const api = await wait('api', () =>
      waitFor(
        async () => {
          const out = String(await kubectl(['get', '--raw', '/readyz'], poll)).trim();
          return out === 'ok'
            ? { done: true }
            : { done: false, seen: SEEN.apiNotReady(out.split('\n')[0]) };
        },
        HEALTHY_BUDGET_MS,
        kubectlSeen,
        deps,
      ),
    );
    if (!api.ok) return notHealthy(api.seen);
  }

  // Ready means nothing until the node reports the boot id the server gave.
  const nodeBack = await wait('node', () =>
    waitFor(
      async () => {
        const n = JSON.parse(await kubectl(['get', 'node', node, '-o', 'json'], poll));
        if (n?.status?.nodeInfo?.bootID !== after.bootId)
          return { done: false, seen: SEEN.nodeFromBefore };
        const ready = n.status.conditions?.find((c) => c.type === 'Ready');
        if (ready?.status !== 'True')
          return { done: false, seen: SEEN.nodeNotReady(ready?.reason || 'Unknown') };
        return { done: true };
      },
      HEALTHY_BUDGET_MS,
      kubectlSeen,
      deps,
    ),
  );
  if (!nodeBack.ok) return notHealthy(nodeBack.seen);

  const leases = await wait('lease', () =>
    waitForKubeletsRenewing({
      readLeases: () =>
        kubectl(
          [
            'get',
            'leases',
            '-n',
            'kube-node-lease',
            '--field-selector',
            `metadata.name=${node}`,
            '-o',
            'json',
          ],
          poll,
        ),
      budgetMs: HEALTHY_BUDGET_MS,
      now: deps.now,
      sleep: deps.sleep,
    }),
  );
  if (!leases.settled) return notHealthy(SEEN.leaseNotRenewing);

  // Releases this run's cordon; a failed release returns the failed step.
  let released = false;
  const release = async () => {
    if (!live.cordoned) return null;
    try {
      await kubectl(uncordonArgv(node));
    } catch (err) {
      return failed('uncordon', err, QUICK_TIMEOUT_MS, afterHint());
    }
    live.cordoned = false;
    released = true;
    try {
      await kubectl(unmarkArgv(node));
    } catch (err) {
      ctx.log.warn(unmarkFailedLine(name, oneLine(err)));
    }
    return null;
  };

  // A node that was not drained has its pods restart in place, and some of
  // them (Traefik, repl-gateway, the db) do not tolerate the cordon: the
  // replacement for one that failed at boot could only start once the node is
  // uncordoned. So the master and the db node are released before their pods
  // are waited on; a drained worker only after.
  if (!drained) {
    const stopped = await release();
    if (stopped) return stopped;
  }

  const since = Math.max(before.clock, after.btime ?? 0);
  const pods = await wait('pods', () =>
    waitFor(
      () =>
        podsBack({
          node,
          workloads,
          sinceSeconds: since,
          read: (argv) => kubectl(argv, poll),
        }),
      HEALTHY_BUDGET_MS,
      kubectlSeen,
      deps,
    ),
  );
  if (!pods.ok) return notHealthy(pods.seen);

  if (drained) {
    const stopped = await release();
    if (stopped) return stopped;
  }

  // Traefik runs only on the master, and every request that needs data goes
  // to the db node: before the next server, users reach the app again, as on
  // compose. Both were uncordoned before their pod wait.
  if (run.monitor && (target.role === 'master' || target.role === 'db')) {
    const app = await wait('domain', () => domainAnswers(run, deps.now() + HEALTHY_BUDGET_MS));
    if (!app.ok) return notHealthy(app.seen);
  }
  ctx.log.step(healthyLine(name, released));
  await recordRestart(target, before, after, ssh);
  return outcome;
}

const ALL_PODS_ARGV = ['get', 'pods', '-A', '-o', 'json'];

/** The node's pods, by the node they are bound to. */
const nodePodsArgv = (node) => [
  'get',
  'pods',
  '-A',
  '--field-selector',
  `spec.nodeName=${node}`,
  '-o',
  'json',
];

/**
 * One look at whether a restarted node's pods came back.
 *
 * A pod Ready from before the restart is the API's memory, not the pod, so a
 * pod counts only when it turned Ready at or after `sinceSeconds`. The boot's
 * own start time is later than the clock read before the reboot, so it also
 * rules out a pod that turned Ready in the 2 s before the reboot.
 *
 * Three checks, cheapest first: every pod on the node is Ready since the
 * restart; every pod that turned Failed since has a Ready replacement; and
 * every controller that had a pod on the node before the reboot (`workloads`)
 * has a pod Ready since, on any node. The replacement check reads its
 * namespace's pod list whenever a pod turned Failed; the controller check
 * reads it only for a controller with no pod Ready since on the node itself.
 * Each list is read once per look, so every look sees the cluster as it is.
 *
 * A ReplicaSet can lose its pod for good while the node restarts: a rollout
 * scales it to 0, or an HPA scales it down. So once the node's own pods are
 * back, a ReplicaSet with no pod Ready since the restart is also back when it
 * is gone, or has every replica it wants Ready. StatefulSets and DaemonSets
 * keep the stricter proof: a pod Ready since the restart.
 *
 * A drained worker keeps only DaemonSet pods: the provider's CSI node plugin
 * where it has one (servicelb is disabled, so there are no svclb pods). Where
 * it has none the list is empty, and the proof is the boot id, Ready and the
 * lease. On the master and the db node the pods restart in place, but for
 * the ones deleted before the reboot (podsWithACopyElsewhere).
 *
 * @param {{ node: string, workloads: ReturnType<typeof workloadsOf>, sinceSeconds: number, read: (argv: string[]) => Promise<string> }} input
 * @returns {Promise<{ done: boolean, seen?: string }>}
 */
async function podsBack({ node, workloads, sinceSeconds, read }) {
  const items = JSON.parse(await read(nodePodsArgv(node))).items ?? [];
  const waiting = items.filter((p) => podState(p, sinceSeconds) === 'waiting');
  if (waiting.length) return { done: false, seen: SEEN.podsNotReady(waiting.map(podName)) };

  const lists = new Map();
  const namespaceList = async (resource, ns) => {
    const key = `${resource}/${ns}`;
    if (!lists.has(key))
      lists.set(key, JSON.parse(await read(['get', resource, '-n', ns, '-o', 'json'])).items ?? []);
    return lists.get(key);
  };
  const namespacePods = (ns) => namespaceList('pods', ns);
  /** Gone, or every replica it wants is Ready. */
  const replicaSetSettled = async (w) => {
    const rs = (await namespaceList('replicasets', w.namespace)).find(
      (r) => r?.metadata?.uid === w.uid,
    );
    return !rs || (rs.status?.readyReplicas ?? 0) >= (rs.spec?.replicas ?? 1);
  };

  const unreplaced = [];
  for (const pod of items.filter((p) => podState(p, sinceSeconds) === 'replace')) {
    const uid = controllerUid(pod);
    const ns = pod.metadata?.namespace;
    if (!uid || !hasPodBack(uid, await namespacePods(ns), sinceSeconds, pod)) unreplaced.push(pod);
  }
  if (unreplaced.length) return { done: false, seen: SEEN.podsNotReady(unreplaced.map(podName)) };

  const missing = [];
  for (const w of workloads) {
    if (hasPodBack(w.uid, items, sinceSeconds)) continue;
    if (hasPodBack(w.uid, await namespacePods(w.namespace), sinceSeconds)) continue;
    if (w.kind === 'ReplicaSet' && (await replicaSetSettled(w))) continue;
    missing.push(`${w.kind} ${w.namespace}/${w.name}`);
  }
  return missing.length ? { done: false, seen: SEEN.workloadsNotReady(missing) } : { done: true };
}
