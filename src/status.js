/**
 * Vibecarbon Status Command
 * Shows project and deployment status (it never prompts). Run in a terminal
 * outside CI, it first lets the operator's current address through the
 * deployed environments' firewalls, as `shell` and `diagnose` do.
 *
 * Usage:
 *   vibecarbon status                    # Show all status info
 *   vibecarbon status -env prod          # Show specific environment
 *   vibecarbon status -json              # Machine-readable output
 *
 * Local-dev checks are context-sensitive: skipped when stdout is not a
 * TTY OR when `-json` is set (CI / scripting paths don't want them),
 * and skipped when run outside a project directory (registry-only mode).
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import * as p from '@clack/prompts';
import { introCommand } from './lib/cli/intro.js';
import { writeJson } from './lib/cli/json-mode.js';
import { parseFlagsOrExit } from './lib/cli/parse-flags.js';
import { resolvePrimary } from './lib/cli/resolve-primary.js';
import { c, link } from './lib/colors.js';
import { runCommand, runCommandAsync } from './lib/command.js';
import { cleanStaleProjects, loadGlobalRegistry, loadProjectConfig } from './lib/config.js';
import { storageAccessLine, unfencedBucketsLine } from './lib/deploy/app-storage-credential.js';
import { backupFenceRow } from './lib/deploy/backup-fence.js';
import { VC_COMPOSE } from './lib/deploy/compose/command.js';
import { dbExecArgv } from './lib/deploy/db-workload.js';
import { resolveDockerHubCreds } from './lib/deploy/docker-hub.js';
import { DEGRADED_CAUSE } from './lib/deploy/env-safety-fields.js';
import { fluxShipsCode, LAST_BUILD_COMMAND } from './lib/deploy/flux-ships-code.js';
import { retiredReservedIps } from './lib/deploy/k8s/retired-reserved-ip.js';
import { operatorCheckEnvs } from './lib/deploy/preflight.js';
import { fetchPublicDomain } from './lib/deploy/public-domain-probe.js';
import {
  buildPrimaryLagQuery,
  buildStandbyReplayQuery,
  formatReplicationLagLine,
} from './lib/deploy/replication.js';
import { REPLICATION_SLOT_HEALTH_SQL, SLOT_WAL_SETTINGS } from './lib/deploy/replication-slot.js';
import { haTierOf, reconcileRetiredFence } from './lib/deploy/retired-fence.js';
import { isComposeTier, tierOrNull } from './lib/deploy/tier-registry.js';
import { operatorScopesForProviderAndDns } from './lib/dns-provider.js';
import { parseDotenv } from './lib/dotenv.js';
import { hasLegacyDotenvQuoting } from './lib/dotenv-heal.js';
import { findOrphanStacks, listVibecarbonStacks } from './lib/local-stacks.js';
import { checkOperatorConfig, readOperatorVar } from './lib/operator-env.js';
import {
  ensureOperatorIpAccessWarnAll,
  envHasServers,
  shouldAutoDetectOperatorIp,
} from './lib/operator-ip.js';
import { formatOrphanNotice } from './lib/orphan-stack-notice.js';
import { readProjectEnvFiles } from './lib/project.js';
import { HetznerProvider } from './lib/providers/hetzner.js';
import { hasProvider, PROVIDERS, providerFor } from './lib/providers/index.js';
import { sshKeyPathFor, sshKubectl, sshRun } from './lib/ssh.js';
import { checkBackupHealth } from './lib/status/backup-health.js';
import { createClusterSnapshots, dbPod, describeSshError } from './lib/status/cluster-snapshot.js';
import {
  CORE_SERVICE_ORDER,
  classifyContainer,
  containerStatusRows,
  formatContainerRow,
} from './lib/status/container-rows.js';
import { checkHostStates, hostStateRows } from './lib/status/host-states.js';
import { checkRemoteContainers } from './lib/status/remote-containers.js';
import { checkTls, formatTlsLines } from './lib/status/tls-row.js';
import { deriveComposeProjectName } from './lib/subnet.js';
import { VERSION } from './lib/version.js';

/** @type {import('./lib/cli/parse-flags.js').CommandSpec & { summary?: string, description?: string, examples?: Array<{ command: string, description?: string }> }} */
const SPEC = {
  name: 'status',
  summary: 'Show project and deployment status',
  description: [
    'A summary of project and environment health. Run in a terminal outside',
    'CI, it first lets your current address through the firewall, as `shell`',
    'and `diagnose` do, so the remote checks can connect.',
    '',
    'MODES',
    '  Run from outside a project:  Shows summary of all registered projects',
    '  Run from inside a project:   Shows detailed environment status',
    '',
    'ENVIRONMENT VARIABLES',
    '  Provider API token env (HETZNER_API_TOKEN, DIGITALOCEAN_API_TOKEN)  Enables live server status checks',
  ].join('\n'),
  positional: [
    {
      name: 'env',
      optional: true,
      description: 'Show only this environment (same as -env)',
    },
  ],
  flags: [
    { name: 'h', boolean: true, description: 'Show this help' },
    { name: 'v', boolean: true, description: 'Show version' },
    {
      name: 'env',
      value: '<name>',
      description: 'Show only a specific environment (alternative to positional)',
    },
    { name: 'json', boolean: true, description: 'Machine-readable JSON output' },
  ],
  examples: [
    { command: 'vibecarbon status', description: 'Show full project status' },
    { command: 'vibecarbon status prod', description: 'Show only production' },
    { command: 'vibecarbon status -json', description: 'JSON output for CI / scripting' },
  ],
};

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

function formatRelativeTime(isoDate) {
  if (!isoDate) return '';
  const now = Date.now();
  const then = new Date(isoDate).getTime();
  const diffMs = now - then;

  if (diffMs < 0) return 'in the future';

  const seconds = Math.floor(diffMs / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const weeks = Math.floor(days / 7);
  const months = Math.floor(days / 30);

  if (months > 0) return `${months} month${months === 1 ? '' : 's'} ago`;
  if (weeks > 0) return `${weeks} week${weeks === 1 ? '' : 's'} ago`;
  if (days > 0) return `${days} day${days === 1 ? '' : 's'} ago`;
  if (hours > 0) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  if (minutes > 0) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  return 'just now';
}

function getBranchName(envName) {
  return envName === 'prod' ? 'main' : envName;
}

// ============================================================================
// HEALTH CHECK FUNCTIONS
// ============================================================================

async function checkHttpEndpoint(url, timeout = 2000, fetchImpl = fetch) {
  const start = Date.now();
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);
    const response = await fetchImpl(url, { method: 'GET', signal: controller.signal });
    clearTimeout(timeoutId);
    const latencyMs = Date.now() - start;

    let data = null;
    try {
      data = await response.json();
    } catch {
      // Not JSON, that's fine
    }

    return {
      ok: response.status >= 200 && response.status < 400,
      status: response.status,
      latencyMs,
      data,
    };
  } catch (error) {
    const latencyMs = Date.now() - start;
    const message = error instanceof Error ? error.message : 'Unknown error';
    const isTimeout = message.includes('abort');
    return {
      ok: false,
      status: null,
      latencyMs,
      error: isTimeout ? `timeout after ${timeout}ms` : message,
    };
  }
}

// Note: execSync calls below use only hardcoded commands (no user input),
// matching the pattern in deploy.js and destroy.js throughout this codebase.

/**
 * Health of this project's local Docker stack, from Docker's point of view.
 *
 * Enumerates `docker ps -a` for containers prefixed `${projectName}-` so the
 * table shows the whole stack — core services, `vibecarbon add` add-ons, and
 * containers that have exited (which the old running-only listing hid).
 * Health comes from the compose healthcheck verdict in Docker's status
 * string.
 *
 * @param {string|undefined} projectName
 * @param {{runCommand?: typeof runCommandAsync}} [deps]
 * @returns {Promise<Array<{name: string, container: string, health: string, label: string, detail: string, latencyMs: number}>>}
 */
async function checkDockerContainers(projectName, deps = {}) {
  const { runCommand: _run = runCommandAsync } = deps;
  // No project name means no `${name}-*` prefix to enumerate; the old fallback (strip the
  // first dash-segment of every container on the host) is exactly the cross-project
  // confusion this function exists to avoid.
  if (!projectName) return [];
  const prefix = `${projectName}-`;

  let listing = '';
  try {
    listing =
      (await _run(
        [
          'docker',
          'ps',
          '-a',
          '--filter',
          `name=^${prefix}`,
          '--format',
          '{{.Names}}\t{{.State}}\t{{.Status}}',
        ],
        {
          silent: true,
          timeout: 5000,
          ignoreError: true,
        },
      )) || '';
  } catch {
    return [];
  }

  const rows = containerStatusRows(listing, projectName);

  const rank = (ct) => {
    const i = CORE_SERVICE_ORDER.indexOf(ct);
    return i === -1 ? CORE_SERVICE_ORDER.length : i;
  };
  return rows.sort(
    (a, b) => rank(a.container) - rank(b.container) || a.container.localeCompare(b.container),
  );
}

/**
 * Dev-server ports from the FIRST of `.env.local`/`.env` that exists (not a
 * per-key merge — unchanged from the regex reader this replaced, which also
 * stopped at the first existing file). Parsing is `parseDotenv`, the
 * codebase's one dotenv reader; an empty `KEY=` folds to the default via
 * `||` exactly as the old regex's non-match did.
 */
function getPortConfig() {
  const defaults = { vite: 5173, api: 3000 };
  try {
    const envFiles = ['.env.local', '.env'];
    for (const file of envFiles) {
      if (existsSync(file)) {
        const env = parseDotenv(readFileSync(file, 'utf-8'));

        const portOffset = Number.parseInt(env.DEV_PORT_OFFSET || '0', 10);
        const vitePort = env.DEV_VITE_PORT || String(5173 + portOffset);
        const apiPort = env.DEV_API_PORT || String(3000 + portOffset);

        return { vite: Number.parseInt(vitePort, 10), api: Number.parseInt(apiPort, 10) };
      }
    }
  } catch {
    // Fall through to defaults
  }
  return defaults;
}

function ownComposeProjectName(cwd = process.cwd()) {
  const envFile = join(cwd, '.env');
  const pinned = existsSync(envFile)
    ? parseDotenv(readFileSync(envFile, 'utf-8')).COMPOSE_PROJECT_NAME
    : null;
  return pinned || deriveComposeProjectName(basename(cwd));
}

async function checkLocalDev(projectName) {
  const ports = getPortConfig();

  const [apiCheck, viteCheck, dockerServices, orphanStacks] = await Promise.allSettled([
    checkHttpEndpoint(`http://localhost:${ports.api}/api/health`, 2000),
    checkHttpEndpoint(`http://localhost:${ports.vite}`, 2000),
    checkDockerContainers(projectName),
    Promise.resolve().then(() => findOrphanStacks(listVibecarbonStacks())),
  ]);

  const api =
    apiCheck.status === 'fulfilled' ? apiCheck.value : { ok: false, error: 'check failed' };
  const vite =
    viteCheck.status === 'fulfilled' ? viteCheck.value : { ok: false, error: 'check failed' };
  const docker = dockerServices.status === 'fulfilled' ? dockerServices.value : [];
  // The project's own stack is never an orphan of itself.
  const own = ownComposeProjectName();
  const orphans = (orphanStacks.status === 'fulfilled' ? orphanStacks.value : []).filter(
    (o) => o.project !== own,
  );

  return {
    orphanNotice: formatOrphanNotice(orphans),
    api: { running: api.ok, latencyMs: api.latencyMs, port: ports.api, data: api.data },
    vite: { running: vite.ok, port: ports.vite },
    docker,
  };
}

/**
 * The live readiness row: GET https://<domain>/api/health/ready, resolved
 * through public DNS like every probe of the app's domain
 * (public-domain-probe.js). The system resolver can hold an NXDOMAIN from a
 * destroy minutes ago, and status must not call a healthy domain unreachable.
 *
 * @param {string} domain
 * @param {{ fetch?: typeof fetch, lookup?: Function, port?: number, ca?: string[] }} [deps]
 *   test seams: a whole fetch, or the public-DNS answer, a local server's port
 *   and its CA for the real probe
 */
export async function checkRemoteHealth(domain, deps = {}) {
  const url = `https://${domain}/api/health/ready`;
  const probeFetch =
    deps.fetch ||
    ((target, init) =>
      fetchPublicDomain(target, init, { lookup: deps.lookup, port: deps.port, ca: deps.ca }));
  const result = await checkHttpEndpoint(url, 5000, probeFetch);
  return {
    url,
    ok: result.ok,
    status: result.status,
    latencyMs: result.latencyMs,
    data: result.data,
    error: result.error,
  };
}

/**
 * Parse `psql -tAc <buildPrimaryLagQuery()>` output ("state|lag_seconds",
 * e.g. "streaming|0.4") into { state, lagSeconds }. Returns null when the
 * primary has no rows (no standby connected) or the output is empty — a
 * null primaryRow feeds formatReplicationLagLine's "primary view
 * unavailable" branch, which matters precisely when a disconnected standby
 * is invisible to pg_stat_replication.
 *
 * @param {string} out
 * @returns {{state: string, lagSeconds: number} | null}
 */
function parsePrimaryLagRow(out) {
  const line = (typeof out === 'string' ? out : '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)[0];
  if (!line) return null;
  const [state, lagStr] = line.split('|');
  const lagSeconds = Number.parseFloat(lagStr);
  return { state: state || 'unknown', lagSeconds: Number.isNaN(lagSeconds) ? 0 : lagSeconds };
}

/**
 * Parse `psql -tAc <buildStandbyReplayQuery()>` output
 * ("t|0/3000060|12.3", `-tA` uses '|' as the field separator;
 * pg_is_in_recovery() renders 't'/'f') into { inRecovery, lastWalReplayLsn,
 * secondsSinceReplay }. Returns null on empty output (unreadable/no rows).
 *
 * @param {string} out
 * @returns {{inRecovery: boolean, lastWalReplayLsn: string, secondsSinceReplay: number} | null}
 */
function parseStandbyReplayRow(out) {
  const line = (typeof out === 'string' ? out : '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)[0];
  if (!line) return null;
  const [inRecoveryStr, lsn, secStr] = line.split('|');
  const secondsSinceReplay = Number.parseFloat(secStr);
  return {
    inRecovery: inRecoveryStr === 't',
    lastWalReplayLsn: lsn || '',
    secondsSinceReplay: Number.isNaN(secondsSinceReplay) ? 0 : secondsSinceReplay,
  };
}

/**
 * Read the REAL streaming-replication state for an HA environment by querying
 * `pg_stat_replication` on the CURRENT primary. Surfaces honest DR state instead
 * of a hardcoded "streaming" string (finding #4). Best-effort and hard-bounded:
 * any failure (unreachable, db down, non-HA) resolves to a value the renderer
 * can degrade on, and the whole probe is raced against a short timeout so
 * `status` never hangs.
 *
 * Task 12 (pilot-light standby spec): ALONGSIDE that pre-existing byte-lag
 * query, also runs a time-based lag query (buildPrimaryLagQuery) on the same
 * primary connection, and — k8s-HA only, compose-ha stays out of scope — a
 * standby-side self-view query (buildStandbyReplayQuery) against
 * `envConfig.ha.standby.masterIp`, both inside the SAME Promise.race timeout
 * envelope as the existing probe. Both rows are threaded to the renderer via
 * the returned `lagLine` (pre-formatted) plus the raw `primaryRow`/
 * `standbyRow` (for JSON consumers). A failure in either new query degrades
 * to a null row — it never fails the whole probe, so the pre-existing
 * streaming/DR-not-guaranteed path above is unaffected.
 *
 * @returns {Promise<{ streaming: boolean, state: string, lagBytes: number|null, lagLine: string, primaryRow: {state:string,lagSeconds:number}|null, standbyRow: {inRecovery:boolean,lastWalReplayLsn:string,secondsSinceReplay:number}|null, slot: {walStatus:string,retainedBytes:number}|'none'|null } | null>}
 */
/** Bytes as the largest whole unit (KiB, MiB, GiB). */
function formatBytes(n) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
}

/** A coarse age: minutes, hours or days. */
function formatAge(ms) {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/**
 * The retired side's row (retired-fence.js): whether it is fenced, whether
 * this run fenced it, and its disk clock (pg_wal grows while archiving is
 * refused) plus how long it has been retired.
 *
 * @param {{ fenced: string[], unreachable: string[], nodes?: Array<{ ip: string, wrote?: string[], walBytes?: number|null }> }} fence
 * @param {object} envConfig
 * @param {number} [now]
 * @returns {string}
 */
export function retiredFenceRow(fence, envConfig, now = Date.now()) {
  const node = (ip) => (fence.nodes ?? []).find((n) => n.ip === ip) ?? {};
  const since = Date.parse(envConfig?.lastFailover ?? '');
  const age = Number.isNaN(since) ? null : `retired ${formatAge(now - since)} ago`;
  const clock = (ip) => {
    const { walBytes } = node(ip);
    return [typeof walBytes === 'number' ? `pg_wal ${formatBytes(walBytes)}` : null, age]
      .filter(Boolean)
      .join(', ');
  };
  const parts = [
    ...fence.fenced.map((ip) => {
      const fencedNow = node(ip).wrote?.length ? ' (fenced now)' : '';
      const detail = clock(ip);
      return (
        `${ip} fenced${fencedNow}: ${c.dim('refuses backups and writes')}` +
        (detail ? ` ${c.dim(`(${detail})`)}` : '')
      );
    }),
    ...fence.unreachable.map(
      (ip) =>
        `${c.warning(`${ip} not fenced yet`)} ${c.dim(
          `(it or its db does not answer${age ? `, ${age}` : ''})`,
        )}`,
    ),
  ];
  return parts.join(', ');
}

/**
 * The role primary's write-fence row: shown when an interrupted planned
 * failover's marker is set or the primary reads read-only. Null otherwise.
 *
 * @param {object} envConfig
 * @param {{ writeFenced?: 'on'|'off'|null } | null} replication
 * @param {string} [envName] for the scale resume command
 * @returns {string|null}
 */
export function writeFenceRow(envConfig, replication, envName) {
  const marker = envConfig?.ha?.writeFence;
  if (!marker && replication?.writeFenced !== 'on') return null;
  const why = envConfig?.ha?.failoverInFlight
    ? 'a failover is in flight; vibecarbon failover finishes it'
    : marker?.cutover
      ? `a compose scale stopped mid-cutover; rerun vibecarbon scale${envName ? ` ${envName}` : ''} to finish or roll it back`
      : 'an interrupted failover or scale left it; vibecarbon deploy lifts it';
  return `database write-fenced: the primary refuses writes (${why})`;
}

/**
 * The standby image row: shown when the last k8s-ha deploy finished under
 * -allow-degraded without copying the app image to the standby. Null otherwise.
 *
 * @param {object} envConfig
 * @param {string} [envName] for the repair command
 * @returns {string|null}
 */
export function standbyImageRow(envConfig, envName) {
  if (envConfig?.degradedCause !== DEGRADED_CAUSE.STANDBY_IMAGE_MISSING) return null;
  return (
    'app image missing on the standby: failover refuses it until ' +
    `vibecarbon deploy${envName ? ` ${envName}` : ''} copies it`
  );
}

/**
 * Parse `psql -tAc REPLICATION_SLOT_HEALTH_SQL` ("wal_status|bytes"). An empty
 * answer is 'none' (the primary has no slot); a slot no standby has used yet
 * has no wal_status and reads as 'unused'.
 *
 * @param {unknown} out
 * @returns {{walStatus: string, retainedBytes: number} | 'none'}
 */
export function parseReplicationSlotRow(out) {
  const line = String(out ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)[0];
  if (!line) return 'none';
  const [status, bytes] = line.split('|');
  const retainedBytes = Number.parseFloat(bytes);
  return {
    walStatus: status || 'unused',
    retainedBytes: Number.isFinite(retainedBytes) ? retainedBytes : 0,
  };
}

/**
 * The primary's replication slot row: its wal_status and the WAL it holds.
 * `lost` (the standby fell past the slot cap and can never catch up) is an
 * error that names the deploy that reseeds; null when the slot was unreadable.
 *
 * @param {{walStatus: string, retainedBytes: number} | 'none' | null | undefined} slot
 * @param {string} envName
 * @returns {{level: 'ok'|'warn'|'error', text: string} | null}
 */
export function replicationSlotRow(slot, envName) {
  if (!slot) return null;
  const cap = SLOT_WAL_SETTINGS.max_slot_wal_keep_size;
  if (slot === 'none') {
    return {
      level: 'warn',
      text: `none: nothing holds WAL for the standby, run vibecarbon deploy ${envName} to create it`,
    };
  }
  const text = `${slot.walStatus}, ${Math.round(slot.retainedBytes / 1024 ** 2)} MB retained`;
  if (slot.walStatus === 'lost') {
    return {
      level: 'error',
      text: `${text}: the standby fell more than ${cap} behind and cannot catch up, run vibecarbon deploy ${envName} to reseed`,
    };
  }
  if (slot.walStatus === 'unreserved') {
    return {
      level: 'warn',
      text: `${text}: past the ${cap} cap, the slot is lost at the next checkpoint unless the standby catches up`,
    };
  }
  return { level: 'ok', text };
}

/**
 * The reasons behind rejected Promise.allSettled entries, by check name, or
 * null when every check settled. A rejected check is a finding, not an absence.
 *
 * @param {Record<string, PromiseSettledResult<unknown>>} settled
 * @returns {Record<string, string>|null}
 */
export function rejectedChecks(settled) {
  const failed = Object.fromEntries(
    Object.entries(settled)
      .filter(([, r]) => r.status === 'rejected')
      .map(([name, r]) => [name, r.reason?.message || String(r.reason)]),
  );
  return Object.keys(failed).length > 0 ? failed : null;
}

/** The Backups check into `checks`, so the table and --json carry the same row. */
export function attachBackups(checks, settled) {
  if (settled.status === 'fulfilled' && settled.value) checks.backups = settled.value;
}

export async function checkReplication(envName, envConfig, projectName, deps = {}) {
  const {
    sshRun: _sshRun = sshRun,
    sshKubectl: _sshKubectl = sshKubectl,
    sshKeyPathFor: _getKey = sshKeyPathFor,
    existsSync: _exists = existsSync,
    timeoutMs = 10_000,
  } = deps;

  const isHA = !!(envConfig.ha?.enabled || envConfig.ha === true || envConfig.secondaryRegion);
  if (!isHA) return null;

  const primary = resolvePrimary(envConfig, { env: envName });
  if (!primary?.ip) return null;

  const sshKeyPath = _getKey(envName);
  if (!_exists(sshKeyPath)) return null;

  const isCompose = isComposeTier(tierOrNull(envConfig));
  // No string literals in the SQL → no shell/psql quoting hazards. `-tA` uses
  // '|' as the field separator, so a connected standby yields `streaming|<lag>`.
  const sql =
    'SELECT state, pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) FROM pg_stat_replication';

  // No answer. With `error` (a read that failed) the row is unreadable, and
  // says why: no verdict either way.
  const unavailable = (error) => ({
    streaming: false,
    state: 'unknown',
    lagBytes: null,
    primaryRow: null,
    standbyRow: null,
    lagLine: formatReplicationLagLine({}),
    ...(error && { error }),
  });
  const messageOf = (err) => (err instanceof Error ? err.message : String(err));

  // On k8s the db pods come from the run's cluster snapshots (one read per
  // cluster, shared with the containers and backup rows), never a lookup of
  // their own. The snapshot carries its own bound, so it is awaited before
  // the psql envelope below starts; a failed one is the row's one reason.
  const snapshots =
    deps.snapshots ??
    createClusterSnapshots(envName, {
      sshKubectl: _sshKubectl,
      sshKeyPathFor: _getKey,
      existsSync: _exists,
    });
  const standbyIp = envConfig.ha?.standby?.masterIp;
  const standbyPod =
    !isCompose && standbyIp
      ? snapshots.get(standbyIp).then((snap) => dbPod(snap).metadata.name)
      : null;
  standbyPod?.catch(() => {});
  let primaryPod = null;
  if (!isCompose) {
    let snapshot;
    try {
      snapshot = await snapshots.get(primary.ip);
    } catch (err) {
      return unavailable(messageOf(err));
    }
    try {
      primaryPod = dbPod(snapshot).metadata.name;
    } catch (err) {
      // Read, and there is no database to replicate from: a verdict.
      return { ...unavailable(), state: messageOf(err) };
    }
  }

  const probe = (async () => {
    // Run one psql -tAc query against the PRIMARY over whichever transport
    // this env uses, shared by the byte-lag query and the time-based
    // buildPrimaryLagQuery().
    const runPrimaryPsql = (targetSql) =>
      isCompose
        ? _sshRun(
            primary.ip,
            sshKeyPath,
            [
              'bash',
              '-lc',
              `cd /opt/${projectName} && ${VC_COMPOSE} exec -T db psql -U postgres -d postgres -tAc "${targetSql}"`,
            ],
            { timeout: timeoutMs },
          )
        : _sshKubectl(
            primary.ip,
            sshKeyPath,
            dbExecArgv(['psql', '-U', 'postgres', '-d', 'postgres', '-tAc', targetSql], {
              pod: primaryPod,
            }),
            { timeout: timeoutMs },
          );

    const out = await runPrimaryPsql(sql);
    const line = (typeof out === 'string' ? out : '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)[0];
    let replication;
    if (!line) {
      replication = { streaming: false, state: 'no standby connected', lagBytes: null };
    } else {
      const [state, lagStr] = line.split('|');
      const lag = lagStr ? Number.parseInt(lagStr, 10) : Number.NaN;
      replication = {
        streaming: state === 'streaming',
        state: state || 'unknown',
        lagBytes: Number.isNaN(lag) ? null : lag,
      };
    }

    // Task 12 (pilot-light standby spec) — time-based lag line, run
    // ALONGSIDE the byte-based query above (same primary pod/connection).
    // Best-effort: a failure here degrades to a null row rather than
    // failing the whole probe, so the byte-based path above is unaffected.
    let primaryRow = null;
    try {
      primaryRow = parsePrimaryLagRow(await runPrimaryPsql(buildPrimaryLagQuery()));
    } catch {
      primaryRow = null;
    }

    // Standby's own self-view — k8s-HA only (compose-ha stays out of
    // scope). Matters precisely when primaryRow above is null: a
    // disconnected standby is invisible to pg_stat_replication, but can
    // still report its own recovery state + last-replay age.
    let standbyRow = null;
    if (standbyPod) {
      try {
        const standbyOut = await _sshKubectl(
          standbyIp,
          sshKeyPath,
          dbExecArgv(
            ['psql', '-U', 'postgres', '-d', 'postgres', '-tAc', buildStandbyReplayQuery()],
            { pod: await standbyPod },
          ),
          { timeout: timeoutMs },
        );
        standbyRow = parseStandbyReplayRow(standbyOut);
      } catch {
        standbyRow = null;
      }
    }

    // The replication slot (replication-slot.js): its WAL is capped, so a
    // standby away long enough finds it lost. Its SQL names the slot in a
    // string literal, so compose sends it base64 on stdin, never inside the
    // double-quoted -tAc above; the k8s argv is quoting-safe as it is.
    let slot = null;
    try {
      const slotSql = Buffer.from(REPLICATION_SLOT_HEALTH_SQL).toString('base64');
      const slotOut = isCompose
        ? await _sshRun(
            primary.ip,
            sshKeyPath,
            [
              'bash',
              '-lc',
              `cd /opt/${projectName} && echo ${slotSql} | base64 -d | ${VC_COMPOSE} exec -T db psql -U postgres -d postgres -tA`,
            ],
            { timeout: timeoutMs },
          )
        : await runPrimaryPsql(REPLICATION_SLOT_HEALTH_SQL);
      slot = parseReplicationSlotRow(slotOut);
    } catch {
      slot = null;
    }

    // The planned-failover write fence (write-fence.js): a primary left
    // read-only refuses every write. SHOW, so the SQL carries no quotes.
    let writeFenced = null;
    try {
      const v = String((await runPrimaryPsql('SHOW default_transaction_read_only')) ?? '').trim();
      writeFenced = v === 'on' || v === 'off' ? v : null;
    } catch {
      writeFenced = null;
    }

    return {
      ...replication,
      primaryRow,
      standbyRow,
      slot,
      writeFenced,
      lagLine: formatReplicationLagLine({ primaryRow, standbyRow }),
    };
  })();

  const envelopeMs = timeoutMs + 2_000;
  try {
    return await Promise.race([
      probe,
      new Promise((resolve) => {
        // .unref() so a fast probe win doesn't leave this timer holding the
        // event loop open and delaying `status` exit by the timeout window.
        const t = setTimeout(
          () => resolve(unavailable(`no answer within ${envelopeMs / 1000} s`)),
          envelopeMs,
        );
        if (typeof t?.unref === 'function') t.unref();
      }),
    ]);
  } catch (err) {
    // What the remote said, never the ssh argv (it names the local key path).
    return unavailable(describeSshError(err));
  }
}

/**
 * The remote reads of one environment: replication, per-server containers or
 * pods, and backups, run together. They share one snapshot per k8s cluster
 * (cluster-snapshot.js), so each cluster gets a single listing call per run
 * however many rows read it. allSettled, so a throw in one check can never
 * take another's result with it.
 *
 * @param {string} envName
 * @param {object} envConfig
 * @param {string} projectName
 * @param {object} [deps] the ssh seams (sshRun, sshKubectl, sshKeyPathFor, existsSync) and checkBackupHealth's
 * @returns {Promise<{ replication: PromiseSettledResult<any>, containers: PromiseSettledResult<any>, backups: PromiseSettledResult<any>, hostState: PromiseSettledResult<any> }>}
 */
export async function checkEnvironmentRemote(envName, envConfig, projectName, deps = {}) {
  const shared = { ...deps, snapshots: deps.snapshots ?? createClusterSnapshots(envName, deps) };
  const [replication, containers, backups, hostState] = await Promise.allSettled([
    checkReplication(envName, envConfig, projectName, shared),
    checkRemoteContainers(envName, envConfig, projectName, shared),
    checkBackupHealth(envName, envConfig, projectName, shared),
    checkHostStates(envName, envConfig, shared),
  ]);
  return { replication, containers, backups, hostState };
}

function checkGitSync(envName, envConfig) {
  const deployedCommit = envConfig.deployedCommit;
  if (!deployedCommit) {
    return { branch: getBranchName(envName), current: null, deployed: null, commitsAhead: null };
  }

  const branch = getBranchName(envName);

  try {
    const current = runCommand(['git', 'rev-parse', 'HEAD'], {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      cleanEnv: true,
    }).trim();

    let commitsAhead = null;
    try {
      const count = runCommand(['git', 'rev-list', '--count', `${deployedCommit}..HEAD`], {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        cleanEnv: true,
      }).trim();
      commitsAhead = Number.parseInt(count, 10);
    } catch {
      // Deployed commit might not be in local history
    }

    let deployedMessage = null;
    try {
      deployedMessage = runCommand(['git', 'log', '--format=%s', '-1', deployedCommit], {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        cleanEnv: true,
      }).trim();
    } catch {
      // Commit might not be locally available
    }

    let currentMessage = null;
    try {
      currentMessage = runCommand(['git', 'log', '--format=%s', '-1', 'HEAD'], {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        cleanEnv: true,
      }).trim();
    } catch {
      // Ignore
    }

    return {
      branch,
      current: { sha: current, message: currentMessage },
      deployed: { sha: deployedCommit, message: deployedMessage },
      commitsAhead,
    };
  } catch {
    return {
      branch,
      current: null,
      deployed: { sha: deployedCommit, message: null },
      commitsAhead: null,
    };
  }
}

// ============================================================================
// RENDERING FUNCTIONS
// ============================================================================

/**
 * Derive the operator-config scopes/keys `status`'s Configuration advisory
 * checks — the same shape checks Gate 1 (`src/deploy.js`) enforces before a
 * deploy, run here as a passive read instead of a refusal, so an operator
 * sees a malformed credential before running `deploy` at all.
 *
 * Two presence tiers, not one: `access`/`tls`/`state`/`registry` and the
 * PROJECT's configured provider (mirroring Gate 1's `?? 'hetzner'` default:
 * the first environment's provider, else the project config's own
 * `provider` field, else `hetzner` when any environment carries a
 * `deployMode`) are shape-checked only (`presence: false`) — a fresh
 * project with nothing configured yet must show `ok`, not a wall of
 * "not set". A DEPLOYED environment's own provider + DNS scope/key are
 * checked WITH presence (`presence: true`): a deployed environment whose
 * token has since gone missing is a real problem, not "not configured
 * yet". A scope already covered by a deployed environment is checked only
 * once, under the stricter (presence: true) rule.
 *
 * A THIRD pass covers the configure family (spec §5): billing/oauth/smtp/
 * analytics/landing values are written by `configure` to the project's
 * `.env`/`.env.local` FILES and read by the app from there — they are never
 * in this process's env, so the two passes above cannot see them. This pass
 * reads the files through the codebase's one dotenv parser (`parseDotenv`,
 * via project.js's `readProjectEnvFiles`), merging `.env.local` over `.env`
 * — the precedence the app itself sees — and checks shape only
 * (`presence: false`: a feature that simply isn't configured is not a
 * problem). This is the ONLY place a stale stored value surfaces: the
 * configure prompt's Enter-on-existing deliberately keeps the current value
 * unvalidated (correct for a prompt — the operator asked to keep it), so a
 * publishable key stored as STRIPE_SECRET_KEY before shape validation
 * existed, or a hand edit, is caught here rather than at the next prompt.
 * Reading the files never echoes a value: only `checkOperatorConfig`'s
 * messages leave this function.
 *
 * `problems` is deduped by the variable name each message names — every
 * `checkOperatorConfig` message starts with `<KEY> ` (`<KEY> is not set` /
 * `<KEY> looks wrong: ...`), and env-var keys never contain a space, so the
 * first token is exactly that key. The same key CAN reach both process-env
 * passes: a project's default provider token (base, presence: false) is
 * also the lone sibling key a cross-cloud DNS pick reads (deployed,
 * presence: true) — see `operatorConfigForDns`'s cross-cloud case. Without
 * deduping, a single malformed value would be reported (and counted) twice.
 * The deployed pass's message wins on a collision (it is the stricter
 * check, and is the only one that can report an ABSENT value as a problem
 * at all — the base pass tolerates that silently under `presence: false`).
 * The configure-family pass shares no key with the other two (disjoint
 * scopes) but folds into the same map for the one ordering/count.
 *
 * @param {{provider?: string}|null|undefined} projectConfig
 * @param {Record<string, {provider?: string, dnsProvider?: string, deployMode?: string}>} environments
 * @param {{ env?: Record<string, string|undefined>, cwd?: string }} [opts] -
 *   injectable for testing; `env` defaults to `process.env`, `cwd` (the
 *   project directory whose `.env`/`.env.local` the configure-family pass
 *   reads) to `process.cwd()`.
 * @returns {{ problems: string[], checked: string[] }}
 */
function computeConfigurationCheck(projectConfig, environments, { env, cwd } = {}) {
  const envEntries = Object.entries(environments || {});

  const projectProviderId =
    envEntries[0]?.[1]?.provider ??
    projectConfig?.provider ??
    (envEntries.some(([, cfg]) => cfg.deployMode) ? 'hetzner' : null);

  const deployedScopes = new Set();
  const deployedKeys = [];
  for (const [, envConfig] of envEntries) {
    const providerId = envConfig.provider ?? (envConfig.deployMode ? 'hetzner' : null);
    const { scopes, keys } = operatorScopesForProviderAndDns(
      providerId,
      envConfig.dnsProvider ?? null,
    );
    for (const scope of scopes) deployedScopes.add(scope);
    deployedKeys.push(...keys);
  }

  const baseScopes = ['access', 'tls', 'state'];
  if (resolveDockerHubCreds({ env })) baseScopes.push('registry');
  if (projectProviderId && !deployedScopes.has(`provider:${projectProviderId}`)) {
    baseScopes.push(`provider:${projectProviderId}`);
  }

  // File-aware (review residual, PR #112): the base and deployed passes both
  // read the SAME `operatorCheckEnvs` bags Gate 1 and the orchestrator gate
  // use — `where: '.env'` keys (ACME_CA_SERVER, ALLOWED_SSH_IPS) on the
  // merged project files first, then the shell (the file is what ships);
  // `where: '.env.local'` keys on their effective shell-over-file value
  // (bootstrapOperatorEnv fills only what the shell lacks); `operator shell`
  // keys (registry) on the shell alone. One helper for both passes so a
  // stale value cannot be tolerated pre-deploy and refused post-deploy.
  const checkEnvs = operatorCheckEnvs(cwd ?? process.cwd(), env);
  const shapeOnly = checkOperatorConfig(baseScopes, { presence: false, env: checkEnvs });
  const deployed =
    deployedScopes.size > 0 || deployedKeys.length > 0
      ? checkOperatorConfig([...deployedScopes], {
          presence: true,
          keys: deployedKeys,
          env: checkEnvs,
        })
      : { problems: [], checked: [] };

  const configureFamily = checkOperatorConfig(CONFIGURE_FAMILY_SCOPES, {
    presence: false,
    env: readProjectEnvFiles(cwd ?? process.cwd()),
  });

  const problemByKey = new Map();
  for (const problem of shapeOnly.problems) problemByKey.set(problem.split(' ')[0], problem);
  for (const problem of deployed.problems) problemByKey.set(problem.split(' ')[0], problem);
  for (const problem of configureFamily.problems) {
    problemByKey.set(problem.split(' ')[0], problem);
  }

  // Pre-2026-09-20 POSIX-quoted lines (`'pa'\''ss'`): every reader above
  // truncates them, so their shape problems would describe the truncated
  // read, not the stored value. `status` is read-only (every other command
  // heals at entry — project.js repairLegacyEnvQuoting), so name the keys
  // once and point at the explicit repair instead of validating them.
  const legacyKeys = legacyQuotedKeys(cwd ?? process.cwd());
  for (const key of legacyKeys) problemByKey.delete(key);
  if (legacyKeys.length > 0) {
    problemByKey.set(
      legacyKeys.join(', '),
      `${legacyKeys.join(', ')} use legacy quoting — run \`vibecarbon upgrade\``,
    );
  }

  return {
    problems: [...problemByKey.values()],
    checked: [...new Set([...shapeOnly.checked, ...deployed.checked, ...configureFamily.checked])],
  };
}

/**
 * Keys of every `.env` / `.env.local` line still carrying the old `'\''`
 * quoting, deduped, `.env` first. A raw text read on purpose: the parsed
 * view is exactly what cannot show the problem.
 * @param {string} cwd
 * @returns {string[]}
 */
function legacyQuotedKeys(cwd) {
  const keys = new Set();
  for (const name of ['.env', '.env.local']) {
    const path = join(cwd, name);
    if (!existsSync(path)) continue;
    for (const key of hasLegacyDotenvQuoting(readFileSync(path, 'utf-8'))) keys.add(key);
  }
  return [...keys];
}

/**
 * The registry scopes `configure` writes to the project's env files — the
 * ones `computeConfigurationCheck`'s configure-family pass reads (files
 * only, via `readProjectEnvFiles` from project.js). Operator scopes
 * (provider:<id>, dns:<id>, registry, state, access, tls) are deliberately
 * absent: those belong to the base/deployed passes above, which check the
 * shell and — for the `.env`/`.env.local`-stored keys — the same files.
 */
const CONFIGURE_FAMILY_SCOPES = ['billing', 'oauth', 'smtp', 'analytics', 'landing'];

/**
 * Render `computeConfigurationCheck`'s result as display lines — pure, so
 * it is unit-testable without touching the filesystem or `process.env`.
 * Never echoes a value: `problems` are the messages `checkOperatorConfig`
 * already produced, which name a variable and its expected shape but never
 * its content.
 *
 * Styling matches its neighbour, the `Access:` advisory above it: the body
 * stays plain and only the one meaningful piece is coloured — there, an
 * inline command name; here, the count (since there is no command to
 * suggest). The glyphs (`●`/`▲`), the "Configuration"/"ok" words, and every
 * `  - <problem>` detail line stay uncoloured.
 *
 * @param {string[]} problems
 * @param {string[]} checked
 * @returns {string[]}
 */
function formatConfigurationLines(problems, checked) {
  if (problems.length === 0) {
    const n = checked.length;
    return [`Configuration ● ok  ${c.success(`(${n} variable${n === 1 ? '' : 's'} checked)`)}`];
  }
  const n = problems.length;
  return [
    `▲ Configuration: ${c.warning(`${n} problem${n === 1 ? '' : 's'}`)}`,
    ...problems.map((problem) => `  - ${problem}`),
  ];
}

/**
 * Lines for the "Docker Services" section of the Local Development note.
 *
 * `done` rows (one-shot init containers that exited 0) are listed but
 * excluded from the healthy total; `starting` and `unknown` rows count
 * against it without being painted red, since neither is a failure yet.
 *
 * @param {Array<{name: string, health: string, label: string, detail: string, latencyMs: number}>} docker
 * @returns {string[]}
 */
function formatDockerServiceLines(docker) {
  if (docker.length === 0) {
    return [`${c.dim('Docker Services'.padEnd(30))}${c.dim('not running')}`];
  }
  const counted = docker.filter((s) => s.health !== 'done');
  const healthyCount = counted.filter((s) => s.health === 'healthy').length;
  const total = counted.length;
  const summary =
    total === 0
      ? c.dim('no long-running services')
      : healthyCount === total
        ? c.success(`● ${healthyCount}/${total} healthy`)
        : c.warning(`● ${healthyCount}/${total} healthy`);
  const lines = [`${c.dim('Docker Services'.padEnd(30))}${summary}`];

  for (const svc of docker) lines.push(formatContainerRow(svc));
  return lines;
}

function renderLocalDev(data) {
  const lines = [];

  // API server
  const apiStatus = data.api.running
    ? `${c.success('\u25cf')} ${c.success('Running')}  ${c.dim(`${data.api.latencyMs}ms`)}`
    : `${c.dim('\u25cb')} ${c.dim('Stopped')}`;
  const apiLabel = `API Server (port ${data.api.port})`;
  lines.push(`${c.dim(apiLabel.padEnd(30))}${apiStatus}`);

  // Vite dev server
  const viteStatus = data.vite.running
    ? `${c.success('\u25cf')} ${c.success('Running')}`
    : `${c.dim('\u25cb')} ${c.dim('Stopped')}`;
  const viteLabel = `Vite Dev Server (port ${data.vite.port})`;
  lines.push(`${c.dim(viteLabel.padEnd(30))}${viteStatus}`);

  // Docker services
  lines.push(...formatDockerServiceLines(data.docker));

  if (data.orphanNotice) {
    lines.push(
      '',
      c.warning(data.orphanNotice[0]),
      ...data.orphanNotice.slice(1).map((l) => c.dim(l)),
    );
  }

  p.note(lines.join('\n'), 'Local Development');
}

/**
 * Human-readable provider name for status display.
 *
 * Pinned exactly to the ternary this replaces
 * (`envConfig.provider === 'hetzner' ? 'Hetzner Cloud' : envConfig.provider || 'unknown'`):
 * a falsy `provider` field renders 'unknown'; a registered provider id
 * renders its Provider.NAME; any other non-empty provider string renders
 * as-is. The registry lookup is deliberately case-SENSITIVE
 * (Object.hasOwn against PROVIDERS, NOT hasProvider(), which lowercases) —
 * the old strict `=== 'hetzner'` comparison rendered a case-variant like
 * 'Hetzner' as-is, and that must survive byte-identically.
 *
 * Also deliberately NOT providerFor() alone — its `?? 'hetzner'` default
 * would turn an undefined provider into 'Hetzner Cloud', which is wrong
 * here.
 *
 * @param {{provider?: string}|null|undefined} [envConfig]
 * @returns {string}
 */
function providerDisplayName(envConfig) {
  const provider = envConfig?.provider;
  if (!provider) return 'unknown';
  return Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider].NAME : provider;
}

/**
 * Resolve the Provider class an environment's live checks (region-name
 * lookup, server-status probe + its token gate) should use. The pre-C8
 * code never inspected envConfig.provider at either site — it used
 * HetznerProvider/HETZNER_API_TOKEN unconditionally — so this guard must
 * reproduce that for EVERY input: fall back to HetznerProvider for a
 * missing OR unregistered provider rather than letting a bare
 * providerFor() throw (which would crash the synchronous render loop at
 * the region site, and silently drop an environment's entire checks entry
 * from inside the Promise.allSettled callback at the probe site).
 * hasProvider()'s case-insensitivity is fine here (unlike in
 * providerDisplayName): a case-variant of a registered id still resolves
 * to the same class the old code used unconditionally.
 *
 * @param {{provider?: string}|null|undefined} [envConfig]
 * @returns {typeof BaseProvider}
 */
function resolveEnvProvider(envConfig) {
  return envConfig?.provider && hasProvider(envConfig.provider)
    ? providerFor(envConfig)
    : HetznerProvider;
}

/**
 * The `storage access` row (security plan R2/R4): which tier the env's app
 * key is on and why, from the recorded `s3.appKey` and the provider's
 * declared scoping. No network. Never fails the env's checks.
 *
 * @param {{ provider?: string, s3?: { bucket?: string, appKey?: object } }} envConfig
 * @returns {Promise<string|null>}
 */
async function storageAccessRow(envConfig) {
  const providerId =
    envConfig?.provider && hasProvider(envConfig.provider)
      ? envConfig.provider.toLowerCase()
      : 'hetzner';
  try {
    return await storageAccessLine(envConfig, providerId);
  } catch (err) {
    console.warn(`storage access unknown: ${err.message}`);
    return null;
  }
}

/**
 * Is one server's container view fully healthy? Counts rows other than
 * `done`, and for k8s also every platform namespace and every node.
 */
function serverContainersHealthy(sc) {
  if (!sc || sc.error) return false;
  const counted = sc.rows.filter((r) => r.health !== 'done');
  if (counted.some((r) => r.health !== 'healthy')) return false;
  for (const ns of Object.values(sc.platform || {})) if (ns.healthy !== ns.total) return false;
  if (sc.nodes && sc.nodes.ready !== sc.nodes.total) return false;
  // A background add-on that failed or stopped needs attention; one still
  // starting does not.
  if ((sc.addons || []).some((a) => a.state === 'failed' || a.state === 'stopped')) return false;
  return true;
}

const ADDON_ROW_HEALTH = {
  running: 'healthy',
  starting: 'starting',
  failed: 'unhealthy',
  stopped: 'unhealthy',
};

/**
 * The Servers block body: one line per server, then — when container data
 * exists for it — one rollup line and only the rows that are not healthy.
 * A healthy server costs exactly one extra line; a broken one shows what is
 * broken.
 *
 * @param {Array<{id?: string, name?: string, ip?: string, serverType?: string, type?: string}>} servers
 * @param {{serverInfo?: object, containers?: object}} checks
 * @returns {string[]}
 */
function formatServerLines(servers, checks) {
  const lines = [];
  for (const server of servers) {
    const serverInfo = checks.serverInfo?.[server.id];
    const configType = server.serverType || server.type || null;
    let statusStr;
    if (serverInfo) {
      const icon = serverInfo.status === 'running' ? c.success('●') : c.error('●');
      const typeLabel = serverInfo.serverType || configType || '';
      statusStr = `${icon} ${serverInfo.status === 'running' ? c.success('running') : c.error(serverInfo.status)}  ${c.dim(typeLabel)}`;
    } else if (configType) {
      statusStr = c.dim(configType);
    } else {
      statusStr = c.dim('–');
    }
    lines.push(
      `  ${c.info((server.name || '').padEnd(16))} ${(server.ip || '').padEnd(15)} ${statusStr}`,
    );

    const sc = checks.containers?.[server.name || server.ip];
    if (!sc) continue;
    const noun = sc.kind === 'k8s' ? 'pods' : 'containers';
    // A read that failed is no verdict: unreadable, with its reason.
    if (sc.error) {
      lines.push(`    ${c.dim(noun)} ${c.warning('● unreadable')}  ${c.dim(sc.error)}`);
      continue;
    }
    const counted = sc.rows.filter((r) => r.health !== 'done');
    const healthy = counted.filter((r) => r.health === 'healthy').length;
    const parts = [`● ${healthy}/${counted.length} healthy`];
    if (sc.nodes) parts.push(`nodes ${sc.nodes.ready}/${sc.nodes.total} ready`);
    for (const [ns, n] of Object.entries(sc.platform || {}))
      parts.push(`${ns} ${n.healthy}/${n.total}`);
    const paint = serverContainersHealthy(sc) ? c.success : c.warning;
    lines.push(`    ${c.dim(noun)} ${paint(parts.join(' · '))}`);

    for (const r of sc.rows) {
      if (r.health === 'healthy' || r.health === 'done') continue;
      lines.push(formatContainerRow(r, '      '));
    }
    // Add-ons start in the background after the core stack (services/
    // addon-start.js): a rollup, then each one not yet running, a failure with
    // its reason.
    if (sc.addons?.length) {
      const running = sc.addons.filter((a) => a.state === 'running').length;
      const failed = sc.addons.some((a) => a.state === 'failed' || a.state === 'stopped');
      const paintAddons = failed ? c.error : running === sc.addons.length ? c.success : c.warning;
      lines.push(
        `    ${c.dim('add-ons')} ${paintAddons(`● ${running}/${sc.addons.length} running`)}`,
      );
      for (const a of sc.addons) {
        if (a.state === 'running') continue;
        lines.push(
          formatContainerRow(
            {
              name: a.name,
              container: a.name,
              health: ADDON_ROW_HEALTH[a.state] ?? 'unknown',
              label: a.state,
              detail: a.reason,
              latencyMs: 0,
            },
            '      ',
          ),
        );
      }
    }
    for (const [ns, n] of Object.entries(sc.platform || {})) {
      if (n.healthy === n.total) continue;
      // Name each short pod and why; a record from before pods were named
      // (no list) keeps the count-only line.
      if (n.unhealthy?.length) {
        for (const p of n.unhealthy) {
          lines.push(
            formatContainerRow(
              {
                name: `${ns}/${p.name}`,
                container: `${ns}/${p.name}`,
                health: p.health || 'unhealthy',
                label: p.reason,
                detail: p.detail || '',
                latencyMs: 0,
              },
              '      ',
            ),
          );
        }
        continue;
      }
      lines.push(
        formatContainerRow(
          {
            name: ns,
            container: ns,
            health: 'unknown',
            label: `${n.healthy}/${n.total} healthy`,
            detail: '',
            latencyMs: 0,
          },
          '      ',
        ),
      );
    }
  }
  return lines;
}

/**
 * Lines for the "Health" block: header, probe URL, and a verdict line built
 * from the real `/api/health/ready` shape (the db state nests under
 * `services`, with a top-level `database` fallback).
 *
 * @param {{url: string, ok: boolean, status?: number|null, latencyMs: number, data?: object|null, error?: string}} remoteHealth
 * @returns {string[]}
 */
function formatHealthLines(remoteHealth) {
  const lines = [];
  lines.push(c.bold('Health'));
  lines.push(`  ${c.dim(link(remoteHealth.url))}`);
  if (remoteHealth.ok) {
    const data = remoteHealth.data;
    let details = '';
    if (data && typeof data === 'object') {
      const parts = [];
      const db = data.services?.database ?? data.database;
      if (db) parts.push(`db: ${db}`);
      if (data.status) parts.push(data.status);
      if (parts.length > 0) details = c.dim(`  (${parts.join(', ')})`);
    }
    lines.push(
      `  ${c.success('●')} ${c.success('healthy')}  ${c.dim(`${remoteHealth.latencyMs}ms`)}${details}`,
    );
  } else {
    const errMsg = remoteHealth.error || `HTTP ${remoteHealth.status}`;
    lines.push(`  ${c.error('●')} ${c.error('unhealthy')}  ${c.dim(`(${errMsg})`)}`);
  }
  return lines;
}

/**
 * Summary-block verdict for one environment: the public probe failed, or
 * any server's containers are not fully healthy. A server that could not be
 * read (`error`) is no verdict either way: isEnvironmentUnreadable counts it.
 * @param {{checks?: {remoteHealth?: {ok?: boolean}, containers?: object}}} entry
 */
function isEnvironmentUnhealthy(entry) {
  const checks = entry?.checks || {};
  if (checks.remoteHealth && !checks.remoteHealth.ok) return true;
  for (const sc of Object.values(checks.containers || {}))
    if (!sc?.error && !serverContainersHealthy(sc)) return true;
  return false;
}

/**
 * Whether any server of an environment could not be read this run.
 * @param {{checks?: {containers?: object}}} entry
 */
export function isEnvironmentUnreadable(entry) {
  return Object.values(entry?.checks?.containers || {}).some((sc) => !!sc?.error);
}

/**
 * The summary's Environments line: how many are deployed, how many are
 * unhealthy, and how many could not be read (never counted as either).
 * @param {Record<string, {checks?: object}>} environments
 * @returns {string}
 */
export function formatEnvironmentsSummary(environments) {
  const entries = Object.values(environments || {});
  if (entries.length === 0) return `${c.dim('Environments')}   ${c.dim('none deployed')}`;
  const unhealthy = entries.filter(isEnvironmentUnhealthy).length;
  const unreadable = entries.filter(
    (e) => !isEnvironmentUnhealthy(e) && isEnvironmentUnreadable(e),
  ).length;
  const unhealthyStr =
    unhealthy > 0 ? `, ${c.error(`${unhealthy} unhealthy`)}` : `, ${c.success('0 unhealthy')}`;
  const unreadableStr = unreadable > 0 ? `, ${c.warning(`${unreadable} unreadable`)}` : '';
  return `${c.dim('Environments')}   ${entries.length} deployed${unhealthyStr}${unreadableStr}`;
}

/**
 * The Replication row: streaming with its lag, red when the standby is not
 * streaming (DR not guaranteed), yellow when the probe could not read.
 * @param {{streaming?: boolean, state?: string, lagBytes?: number|null, error?: string}} r
 * @returns {string}
 */
export function formatReplicationLine(r) {
  if (r.error) return `${c.warning('unreadable')} ${c.dim(`(${r.error})`)}`;
  if (r.streaming) {
    const lag = r.lagBytes != null ? c.dim(` (lag: ${(r.lagBytes / 1024).toFixed(0)} KiB)`) : '';
    return `${c.success('streaming')}${lag}`;
  }
  return `${c.error(r.state || 'not streaming')}${c.dim(': DR not guaranteed')}`;
}

/**
 * Whether an env has an HA pair to show: a recorded stack. k8s-ha records
 * each cluster's stack under ha.primary/standby (the success save); compose-ha
 * records its two servers, named by stack, with their roles (from
 * persist-pending-config on). Neither the deploy skeleton's `ha` (enabled,
 * failoverRegion, the standby's planned types) nor the floating IPs the early
 * k8s-ha DNS write persists count: a first deploy that died there has no pair.
 * @param {object} envConfig
 */
export function isHaConfigured(envConfig) {
  const ha = envConfig?.ha;
  if (!ha) return false;
  if (ha.primary?.stack || ha.standby?.stack) return true;
  return (envConfig.servers ?? []).some((sv) => sv?.role === 'standby');
}

/**
 * The environment's held IP rows. A floating IP is the cluster's ingress on
 * Hetzner, Linode and Scaleway. Vultr clusters take traffic at the master's
 * own address and have none on record. On DigitalOcean, whose clusters take traffic at the
 * master's own address, a recorded reserved IP is one a cluster made before
 * 2026-11 still holds until a deploy sees DNS has moved off it and releases
 * it (lib/deploy/k8s/retired-reserved-ip.js). Where the record that holds it
 * (the environment, or the k8s-ha side) also names an ingressIp, a deploy
 * with this program has run and the domain belongs at that address, so the
 * reserved IP is the old one. Where none is named, no such deploy has run
 * yet and the reserved IP is still where the domain points: labelled that
 * way, so someone checking their DNS sees the address it should show.
 * Exported for tests.
 *
 * @param {object} envConfig
 * @returns {string[]}
 */
export function formatAddressLines(envConfig) {
  const Provider = resolveEnvProvider(envConfig);
  if (Provider.K8S_FLOATING_IP === false) {
    const owners = [envConfig, envConfig.ha?.primary, envConfig.ha?.standby];
    return retiredReservedIps(Provider, envConfig).map((ip) => {
      const moved = owners.some((o) => o?.floatingIp === ip && o.ingressIp);
      const note = moved
        ? '(old, not released yet)'
        : '(the ingress until the domain moves to the master)';
      return `${c.dim('Reserved IP')}    ${ip} ${c.dim(note)}`;
    });
  }
  return envConfig.floatingIp ? [`${c.dim('Floating IP')}    ${envConfig.floatingIp}`] : [];
}

function renderEnvironment(envName, envConfig, checks) {
  const lines = [];

  // Provider
  lines.push(`${c.dim('Provider')}       ${providerDisplayName(envConfig)}`);

  // Region — today's code resolves the region description via
  // HetznerProvider unconditionally: it is NOT gated on envConfig.provider
  // at all (verified against the pre-refactor code). resolveEnvProvider
  // reproduces that for every input, including an unregistered provider
  // string (where an unguarded providerFor() would throw instead of
  // falling back).
  if (envConfig.region) {
    const RegionProvider = resolveEnvProvider(envConfig);
    const regionDesc = RegionProvider.REGIONS[envConfig.region] || '';
    const regionDisplay = regionDesc
      ? `${envConfig.region} ${c.dim(`(${regionDesc})`)}`
      : envConfig.region;
    lines.push(`${c.dim('Region')}         ${regionDisplay}`);
  }

  // Domain
  if (envConfig.domain) {
    lines.push(`${c.dim('Domain')}         ${c.info(envConfig.domain)}`);
  }

  lines.push(...formatAddressLines(envConfig));

  // S3 Bucket
  if (envConfig.s3?.bucket) {
    const s3Region = envConfig.s3.region ? ` ${c.dim(`(${envConfig.s3.region})`)}` : '';
    lines.push(`${c.dim('S3 Bucket')}      ${envConfig.s3.bucket}${s3Region}`);
    if (checks.storageAccess) {
      const color = checks.storageAccess.startsWith('storage access: shared') ? c.warning : c.dim;
      lines.push(`               ${color(checks.storageAccess)}`);
    }
    if (checks.storageUnfenced) lines.push(`               ${c.warning(checks.storageUnfenced)}`);
  }

  // Deployed date
  if (envConfig.deployedAt) {
    const relative = formatRelativeTime(envConfig.deployedAt);
    const dateStr = new Date(envConfig.deployedAt)
      .toISOString()
      .replace('T', ' ')
      .replace(/\.\d+Z/, ' UTC');
    lines.push(`${c.dim('Deployed')}       ${dateStr} ${c.dim(`(${relative})`)}`);
  }

  // HA. A single-server compose env carries `ha` only for scale's write-fence
  // marker, which is no HA config.
  const haConfigured = isHaConfigured(envConfig);
  if (haConfigured) {
    const failoverRegion = envConfig.secondaryRegion || envConfig.failoverRegion;
    const haDisplay = failoverRegion
      ? `${c.success('Enabled')} ${c.dim(`(failover: ${failoverRegion})`)}`
      : c.success('Enabled');
    lines.push(`${c.dim('HA')}             ${haDisplay}`);

    // The side a failover retired, until a deploy rebuilds it as the standby.
    if (checks.retiredFence) {
      lines.push(`${c.dim('Retired')}        ${retiredFenceRow(checks.retiredFence, envConfig)}`);
    }

    // Real replication state (finding #4) — never a hardcoded "streaming".
    if (checks.replication) {
      const r = checks.replication;
      lines.push(`${c.dim('Replication')}    ${formatReplicationLine(r)}`);

      // Task 12 (pilot-light spec) — time-based lag line, additive to the
      // byte-based streaming/DR line above. Colorized red when the standby
      // itself reports it left recovery: DR is not guaranteed regardless of
      // what the primary's pg_stat_replication still shows.
      if (r.lagLine && !r.error) {
        const lagDisplay = r.lagLine.includes('DR NOT GUARANTEED')
          ? c.error(r.lagLine)
          : c.dim(r.lagLine);
        lines.push(`${c.dim('Repl. Lag')}      ${lagDisplay}`);
      }

      const slotRow = replicationSlotRow(r.slot, envName);
      if (slotRow) {
        const paint = { ok: c.dim, warn: c.warning, error: c.error }[slotRow.level];
        lines.push(`${c.dim('Repl. Slot')}     ${paint(slotRow.text)}`);
      }
    }

    const imageRow = standbyImageRow(envConfig, envName);
    if (imageRow) lines.push(`${c.dim('Standby image')}  ${c.error(imageRow)}`);

    for (const [name, reason] of Object.entries(checks.checkErrors || {})) {
      lines.push(`${c.dim('Check failed')}   ${c.error(`${name}: ${reason}`)}`);
    }

    const backupFence = backupFenceRow(envConfig);
    if (backupFence) lines.push(`${c.dim('Backup fence')}   ${c.warning(backupFence)}`);
  }

  // Backup and WAL archiving health. Every tier; yellow when it cannot tell
  // (no credentials), red when a base or the archive is stale or failing.
  if (checks.backups) {
    const paint = { ok: c.success, warn: c.warning, error: c.error }[checks.backups.level];
    lines.push(
      `${c.dim('Backups')}        ${paint(checks.backups.text.replace(/^backups: /, ''))}`,
    );
  }

  // The write fence: an interrupted failover's or scale's marker, or a primary
  // that reads read-only. Every tier, not only HA (compose scale fences too).
  const fenceRow = writeFenceRow(envConfig, checks.replication, envName);
  if (fenceRow) lines.push(`${c.dim('Write fence')}    ${c.error(fenceRow)}`);

  // Servers that need a restart to finish security updates, or cannot say.
  for (const row of hostStateRows(envName, checks.hostState || [])) {
    lines.push(`${c.dim(row.label.padEnd(15))}${c.warning(row.text)}`);
  }

  // Servers
  const servers = envConfig.servers || [];
  if (servers.length > 0) {
    lines.push('');
    lines.push(c.bold('Servers'));
    lines.push(...formatServerLines(servers, checks));
  }

  // Remote health
  if (envConfig.domain && checks.remoteHealth) {
    lines.push('');
    lines.push(...formatHealthLines(checks.remoteHealth));
  }

  // TLS: the live certificate verdict, and on compose what the retries do.
  if (envConfig.domain && checks.tls) {
    lines.push('');
    lines.push(...formatTlsLines(checks.tls));
  }

  // Services
  const enabledServices = [];
  if (envConfig.observability) enabledServices.push('observability');
  if (envConfig.n8n) enabledServices.push('n8n');
  if (envConfig.metabase) enabledServices.push('metabase');
  if (haConfigured) enabledServices.push('ha');
  if (envConfig.cicd) enabledServices.push('cicd');
  if (envConfig.services) {
    for (const [key, val] of Object.entries(envConfig.services)) {
      if (val && !enabledServices.includes(key)) enabledServices.push(key);
    }
  }
  if (enabledServices.length > 0) {
    lines.push(
      `${c.dim('Services')}       ${enabledServices.map((s) => c.info(s)).join(c.dim(', '))}`,
    );
  }

  // Git sync
  if (checks.gitSync) {
    lines.push('');
    lines.push(c.bold('Git Sync'));
    const gs = checks.gitSync;
    if (fluxShipsCode({ envConfig })) {
      // Flux runs the app: no deploy records a commit here, so none is
      // asked for (a redeploy would record none either).
      lines.push(`  ${c.dim('ci/cd ships the code here: a green build of main is the deploy')}`);
      lines.push(`  ${c.dim('see the last one with:')}`);
      lines.push(`  ${LAST_BUILD_COMMAND}`);
    } else if (gs.deployed?.sha) {
      const shortSha = gs.deployed.sha.substring(0, 7);
      const msg = gs.deployed.message ? ` ${c.dim(`"${gs.deployed.message}"`)}` : '';
      lines.push(`  ${c.dim('Deployed')}   ${c.boldCyan(shortSha)}${msg}`);
    } else {
      lines.push(
        `  ${c.dim('no deployed commit on record: a deploy from a git checkout records the one it builds')}`,
      );
    }
    if (gs.current?.sha && gs.deployed?.sha && !fluxShipsCode({ envConfig })) {
      const shortSha = gs.current.sha.substring(0, 7);
      const msg = gs.current.message ? ` ${c.dim(`"${gs.current.message}"`)}` : '';
      const ahead =
        gs.commitsAhead !== null && gs.commitsAhead > 0
          ? c.warning(` (+${gs.commitsAhead} commit${gs.commitsAhead === 1 ? '' : 's'} ahead)`)
          : gs.commitsAhead === 0
            ? c.success(' (up to date)')
            : '';
      lines.push(`  ${c.dim('Current')}    ${c.boldCyan(shortSha)}${msg}${ahead}`);
    }
  }

  p.note(lines.join('\n'), `Environment: ${envName}`);
}

function renderSummary(allData) {
  const lines = [];

  // Environments
  lines.push(formatEnvironmentsSummary(allData.environments));

  // Local dev
  if (allData.localDev) {
    const ld = allData.localDev;
    const parts = [];
    if (ld.api.running) parts.push('API');
    if (ld.vite.running) parts.push('Vite');
    const dockerCounted = ld.docker.filter((s) => s.health !== 'done');
    const dockerHealthy = dockerCounted.filter((s) => s.health === 'healthy').length;
    if (dockerCounted.length > 0) parts.push(`Docker ${dockerHealthy}/${dockerCounted.length}`);

    if (
      parts.length > 0 &&
      ld.api.running &&
      ld.vite.running &&
      dockerHealthy === dockerCounted.length &&
      dockerCounted.length > 0
    ) {
      lines.push(`${c.dim('Local Dev')}      ${c.success('All services running')}`);
    } else if (parts.length > 0) {
      lines.push(`${c.dim('Local Dev')}      ${parts.join(', ')}`);
    } else {
      lines.push(`${c.dim('Local Dev')}      ${c.dim('not running')}`);
    }
  }

  p.note(lines.join('\n'), 'Summary');
}

// ============================================================================
// GLOBAL STATUS (outside a project directory)
// ============================================================================

async function showGlobalStatus(args) {
  cleanStaleProjects();
  const registry = loadGlobalRegistry();

  if (args.json) {
    // Enrich each project with config data
    const enriched = registry.projects.map((entry) => {
      const config = loadProjectConfig(entry.path);
      const envNames = config?.environments ? Object.keys(config.environments) : [];
      return { ...entry, environments: envNames };
    });
    writeJson({ mode: 'global', projects: enriched });
    return;
  }

  introCommand('status');

  if (registry.projects.length === 0) {
    p.log.info('No registered projects.');
    p.log.info(`Get started: ${c.info('vibecarbon create my-app')}`);
    return;
  }

  p.log.info(
    `${registry.projects.length} registered project${registry.projects.length === 1 ? '' : 's'}`,
  );

  for (const entry of registry.projects) {
    const config = loadProjectConfig(entry.path);
    const envNames = config?.environments ? Object.keys(config.environments) : [];
    const envDisplay = envNames.length > 0 ? envNames.join(', ') : c.dim('none');

    console.log('');
    console.log(`  ${c.bold(entry.name)}`);
    console.log(`    Path          ${c.dim(entry.path)}`);
    console.log(`    Environments  ${envDisplay}`);
    if (entry.updatedAt) {
      console.log(`    Last updated  ${formatRelativeTime(entry.updatedAt)}`);
    }
  }

  console.log('');
  p.log.info(
    `${c.dim('Run')} ${c.info('vibecarbon status')} ${c.dim('from inside a project for detailed info.')}`,
  );
}

// ============================================================================
// MAIN
// ============================================================================

async function main(argv = []) {
  const { values, positional, handled } = parseFlagsOrExit(argv, SPEC);
  if (handled) return;

  // Translate to legacy args shape so the rest of main() doesn't need
  // to change. `noLocal` is now context-sensitive: skip local-dev checks
  // when output is JSON (the consumer is a script, not a human) or when
  // stdout isn't a TTY (CI / piped). Operators who want explicit local
  // checks can still get them by running on a TTY without `-json`.
  const args = {
    // Every env-scoped command takes the env as its positional; -env stays.
    env:
      /** @type {string|undefined} */ (positional.env) ||
      /** @type {string|null} */ (values.env) ||
      null,
    json: !!values.json,
    noLocal: !!values.json || !process.stdout.isTTY,
  };

  let cwd;
  try {
    cwd = process.cwd();
  } catch {
    if (args.json) {
      writeJson({ error: 'Current working directory does not exist' });
    } else {
      console.error(`\n${c.error('Error:')} Current working directory does not exist.`);
    }
    process.exit(1);
  }

  const projectConfig = loadProjectConfig(cwd);
  if (!projectConfig) {
    await showGlobalStatus(args);
    return;
  }

  const environments = projectConfig.environments || {};

  // Filter to specific environment if requested
  let envEntries = Object.entries(environments);
  if (args.env) {
    const filtered = envEntries.filter(([name]) => name === args.env);
    if (filtered.length === 0) {
      if (args.json) {
        writeJson({ error: `Environment '${args.env}' not found` });
      } else {
        introCommand('status');
        p.log.error(`Environment '${args.env}' not found`);
        if (envEntries.length > 0) {
          p.log.info(`Available environments: ${envEntries.map(([n]) => n).join(', ')}`);
        }
      }
      process.exit(1);
    }
    envEntries = filtered;
  }

  // Let the operator's current address through every deployed environment's
  // firewall before the first remote read, as `shell` and `diagnose` do:
  // from a new address every SSH read would time out, and remote health
  // would show as unavailable with no reason. Only in an interactive
  // terminal outside CI: a status run by cron, a CI job or a pipe (`-json |
  // jq`) never detects, saves or pushes, so it stays a pure read. Messages
  // go to stderr. Detection gets status's short budget (quickDetect): an
  // unreachable detector costs seconds, not half a minute.
  const deployedEnvNames = envEntries
    .filter(([, envConfig]) => envHasServers(envConfig))
    .map(([envName]) => envName);
  const interactive = !!process.stdout.isTTY && shouldAutoDetectOperatorIp({ yes: true });
  if (interactive && deployedEnvNames.length > 0) {
    await ensureOperatorIpAccessWarnAll({
      projectConfig,
      environments: deployedEnvNames,
      yes: true,
      cwd,
      quickDetect: true,
    });
  }

  // Gather all data in parallel
  const allData = {
    projectName: projectConfig.projectName,
    localDev: null,
    environments: {},
  };

  // Local dev check (skipped in JSON / non-TTY contexts — see args above).
  const localDevPromise = args.noLocal
    ? Promise.resolve(null)
    : checkLocalDev(projectConfig.projectName);

  // Environment checks in parallel
  const envChecksPromise = Promise.allSettled(
    envEntries.map(async ([envName, envConfig]) => {
      const checks = {};

      // The retirement fence first (R7): a side a past failover retired that
      // has come back refuses its backups before anything else looks at it.
      // Silent here (the -json stdout carries only JSON); the result is a row.
      const haTier = haTierOf(envConfig);
      if (haTier) {
        const fence = await reconcileRetiredFence({
          environment: envName,
          envConfig,
          projectConfig,
          tier: haTier,
          deps: { log: () => {}, warn: () => {} },
        });
        if (fence.fenced.length > 0 || fence.unreachable.length > 0) checks.retiredFence = fence;
      }

      // Remote health and the TLS row (both read-only probes of the domain,
      // run together; checkTls never throws).
      if (envConfig.domain) {
        [checks.remoteHealth, checks.tls] = await Promise.all([
          checkRemoteHealth(envConfig.domain),
          checkTls(envConfig.domain, {
            envName,
            envConfig,
            projectName: projectConfig.projectName,
          }),
        ]);
      }

      // Server info from the environment's provider API. Provider resolved
      // once (via resolveEnvProvider — reproducing the old
      // unconditional-Hetzner behavior for unregistered provider strings
      // instead of throwing away this environment's whole checks entry)
      // and reused for both the env-only token gate and the probe itself.
      // Reads through the normalizing reader by the class's TOKEN_ENV rather
      // than calling resolveProviderToken() — the two are behaviorally
      // identical now that token resolution is env-only (see
      // providers/index.js), this just avoids the by-id lookup.
      const servers = envConfig.servers || [];
      const Provider = resolveEnvProvider(envConfig);
      const token = readOperatorVar(Provider.TOKEN_ENV).value;
      if (servers.length > 0 && token) {
        const providerInstance = new Provider(token);
        const serverInfoResults = await Promise.allSettled(
          servers.map((s) => providerInstance.getServerSummary(s.id)),
        );
        checks.serverInfo = {};
        servers.forEach((s, i) => {
          const result = serverInfoResults[i];
          if (result.status === 'fulfilled' && result.value) {
            checks.serverInfo[s.id] = result.value;
          }
        });
      }

      // Git sync
      checks.gitSync = checkGitSync(envName, envConfig);

      const storageAccess = await storageAccessRow(envConfig);
      if (storageAccess) checks.storageAccess = storageAccess;
      const unfenced = unfencedBucketsLine(envConfig);
      if (unfenced) checks.storageUnfenced = unfenced;

      // Real replication state for HA envs (best-effort, hard-bounded),
      // per-server container/pod health (spec: remote-container-health) and
      // backups run concurrently, each bounded, over one cluster snapshot per
      // k8s cluster. Independent of noLocal: that flag is about THIS
      // machine's dev stack.
      const {
        replication: replicationResult,
        containers: containersResult,
        backups: backupsResult,
        hostState: hostStateResult,
      } = await checkEnvironmentRemote(envName, envConfig, projectConfig.projectName);
      checks.replication =
        replicationResult.status === 'fulfilled' ? replicationResult.value : null;
      const containers = containersResult.status === 'fulfilled' ? containersResult.value : null;
      // Say which check failed and why, so a missing row never reads as healthy.
      const failed = rejectedChecks({
        replication: replicationResult,
        containers: containersResult,
        backups: backupsResult,
        hostState: hostStateResult,
      });
      attachBackups(checks, backupsResult);
      // Omitted when there is nothing to query, like containers.
      if (hostStateResult.status === 'fulfilled' && hostStateResult.value.length > 0)
        checks.hostState = hostStateResult.value;
      if (failed) checks.checkErrors = failed;
      // Omitted, not null, when there is nothing to query (no servers, no
      // project name) — spec §6; consumers key on the key's absence.
      if (containers) checks.containers = containers;

      return { envName, config: envConfig, checks };
    }),
  );

  const [localDevResult, envChecksResults] = await Promise.all([localDevPromise, envChecksPromise]);

  allData.localDev = localDevResult;

  // A rejected entry used to be DROPPED silently: the environment vanished from
  // both the printed table and --json, with nothing saying a check had failed —
  // so an automation consumer reading --json saw a short, confident list. Order
  // is preserved by allSettled, so the env name is recoverable by index even
  // when the callback threw before it could return one.
  envChecksResults.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      const { envName, config, checks } = result.value;
      allData.environments[envName] = { config, checks };
      return;
    }
    const [envName, config] = envEntries[i];
    allData.environments[envName] = {
      config,
      checks: {},
      error: result.reason?.message || String(result.reason),
    };
  });

  // Operator config hygiene: the same shape checks Gate 1 (deploy.js)
  // enforces before it will start provisioning, run here as a passive read
  // (never a refusal) — shown even with no environments deployed (a fresh
  // project still gets its always-known scopes checked). Computed
  // unconditionally, independent of `-json`/TTY, so it lands in both output
  // modes off the same values.
  //
  // JSON placement: `localDev` is null whenever `-json` is set (`noLocal`
  // is forced true above), so nesting this under `allData.localDev` would
  // mean it never actually appears there — it is attached directly to
  // `allData` (top level of the `-json` payload) instead.
  allData.configuration = computeConfigurationCheck(projectConfig, environments, { cwd });

  // Output
  if (args.json) {
    writeJson(allData);
    process.exit(0);
  }

  // Rendered output
  introCommand('status');
  p.log.info(`Project: ${c.bold(projectConfig.projectName)}`);

  // Operator-IP access (H-2). The address was let through above, before the
  // remote reads, as `shell` and `diagnose` do; this line only summarizes
  // the allowlist and points at `vibecarbon access`.
  const cidrs = projectConfig.operatorCidrs ?? [];
  if (cidrs.length === 0) {
    p.log.warn(
      `Access: no operator CIDRs configured — run ${c.info('vibecarbon access add <cidr>')} or set ALLOWED_SSH_IPS before deploy.`,
    );
  } else {
    p.log.info(
      `Access: ${cidrs.length} CIDR${cidrs.length === 1 ? '' : 's'} in allowlist — see ${c.info('vibecarbon access')} for details.`,
    );
  }

  // Configuration advisory — same problems array Gate 1 would refuse a
  // deploy over, never a value.
  {
    const { problems, checked } = allData.configuration;
    const configLines = formatConfigurationLines(problems, checked);
    if (problems.length === 0) {
      p.log.info(configLines[0]);
    } else {
      p.log.warn(configLines.join('\n'));
    }
  }

  // Local dev
  if (allData.localDev) {
    renderLocalDev(allData.localDev);
  }

  // Environments
  for (const [envName, envData] of Object.entries(allData.environments)) {
    renderEnvironment(envName, envData.config, envData.checks);
  }

  if (envEntries.length === 0 && !args.env) {
    p.log.info(
      `${c.dim('No environments deployed yet. Run')} ${c.info('vibecarbon deploy')} ${c.dim('to get started.')}`,
    );
  }

  // Summary
  renderSummary(allData);
  p.outro(c.dim(`Status as of ${new Date().toISOString()}`));
}

// ============================================================================
// RUN FUNCTION (called by CLI entry point)
// ============================================================================

export async function run(args) {
  await main(args);
}

// ============================================================================
// EXPORTS FOR TESTING
// ============================================================================

export {
  checkDockerContainers,
  classifyContainer,
  computeConfigurationCheck,
  formatConfigurationLines,
  formatDockerServiceLines,
  formatHealthLines,
  formatServerLines,
  getBranchName,
  isEnvironmentUnhealthy,
  main,
  providerDisplayName,
  renderEnvironment,
  resolveEnvProvider,
  SPEC,
  storageAccessRow,
  VERSION,
};
