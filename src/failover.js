/**
 * Vibecarbon Failover Command
 *
 * Promotes the standby region of an HA deployment to primary. Handles
 * four scenarios: HA+Cloudflare DNS, HA+Hetzner DNS, HA+manual DNS,
 * and single-server (where failover is a no-op + recovery instructions).
 *
 * Form rule: vibecarbon uses single-dash flags only — see
 * memory:feedback_cli_single_dash_flags. `-dry` (not `-dry-run` / `-n`)
 * previews the failover plan without executing.
 */

import { existsSync } from 'node:fs';
import * as p from '@clack/prompts';
import { resolveEnvContext } from './lib/cli/env-context.js';
import { exitCancelled, exitDeclined } from './lib/cli/exit-guard.js';
import { introCommand } from './lib/cli/intro.js';
import { parseFlagsOrExit } from './lib/cli/parse-flags.js';
import { spinner } from './lib/cli/progress.js';
import { resolvePrimary } from './lib/cli/resolve-primary.js';
import { assertInteractiveStdin } from './lib/cli/tty-guard.js';
import { c } from './lib/colors.js';
import { loadProjectConfig, updateProjectConfig } from './lib/config.js';
import {
  backupFenceWarning,
  recordBackupFence,
  writeK8sBackupFence,
} from './lib/deploy/backup-fence.js';
import {
  DB_POD,
  DB_POD_SELECTOR,
  DB_STATEFULSET,
  dbExecArgv,
  POD_EXEC_PROBE_MS,
} from './lib/deploy/db-workload.js';
import { abortFailover } from './lib/deploy/failover-abort.js';
import {
  assertFailoverClassified,
  assertFailoverPreconditions,
  assertStandbyImageRule,
  classifyFailover,
  clearFailoverJournal,
  confirmUnprovenFailover,
  dnsDidNotMessage,
  FailoverDnsError,
  FailoverRefusedError,
  failoverInFlightNextStep,
  flipAndVerifyDns,
  liveStandbyImageGap,
  promotionNotIssuedMessage,
  promotionUnknownMessage,
  readReplicaState,
  recordSystemIdentifier,
  UNPROVEN_RISK_LINE,
  writeFailoverJournal,
} from './lib/deploy/failover-guard.js';
import {
  keptStandbySizes,
  NEVER_RESIZES_WHY,
  oldPrimarySizes,
  promotedSizeReport,
  resizeGuardHint,
  resizeRefusalLines,
} from './lib/deploy/failover-sizes.js';
import {
  PROMOTABLE_CERTIFICATES,
  PROMOTE_ISSUER_ANNOTATION,
} from './lib/deploy/k8s/acme-issuer-policy.js';
import { clusterIngressIp } from './lib/deploy/k8s/ingress-ip.js';
import {
  awaitNodesJoined,
  describeServersForLog,
  NODE_JOIN_BUDGET_MS,
  NODE_JOIN_POLL_MS,
} from './lib/deploy/k8s/node-join.js';
import { clusterProbe } from './lib/deploy/k8s/node-join-probe.js';
import { nodeRead, nodeReadOverSsh } from './lib/deploy/k8s/node-join-read.js';
import { WORKER_NODE_SELECTOR } from './lib/deploy/k8s/node-roles.js';
import { awaitCertManagerLeader } from './lib/deploy/k8s/readiness.js';
import { replicasCommand, replicasPatchArgv } from './lib/deploy/k8s/replicas.js';
import {
  k8sTlsRestoreLine,
  liveK8sTlsIdentity,
  quietSshKubectl,
  readRestorableK8sTlsSnapshot,
  restoreK8sTlsSecret,
} from './lib/deploy/k8s/tls-restore.js';
import { assertScaffoldSupportsRoleFile } from './lib/deploy/preflight.js';
import { renderTlsCertificateManifest } from './lib/deploy/renderers/render-tls-certificate.mjs';
import {
  assertLiveDbGuardSupportsReseed,
  assertStandbyNotWriteFenced,
  attachRefusalsOf,
  DbGuardMissingError,
  fenceDatabaseWrites,
  getReplPasswordFromSecret,
  isStandbyStreaming,
  k8sPsqlRunner,
  promoteStandby,
  ReseedStageBusyError,
  reseedStandbyFromPrimary,
  UNFENCE_SQL_HINT,
  unfenceDatabaseWrites,
  waitForStandbyCaughtUp,
} from './lib/deploy/replication.js';
import { slotDropSkippedNote } from './lib/deploy/replication-slot.js';
import { haTierOf, reconcileRetiredFence } from './lib/deploy/retired-fence.js';
import { stateS3Fields } from './lib/deploy/s3-record.js';
import { DB_LINEAGE_SQL, parseDbLineage } from './lib/deploy/standby-lineage.js';
import { StateTracker } from './lib/deploy/state.js';
import { OFFERED_TIERS, tierOrNull } from './lib/deploy/tier-registry.js';
import { DR_S3_CLIENT_OPTIONS } from './lib/deploy/tls-snapshot.js';
import {
  assertWalgBackupsWorking,
  k8sWalgAuditArgv,
  WALG_AUDIT_PROBE_TIMEOUT_MS,
} from './lib/deploy/walg-audit.js';
import {
  DB_ROLE_CONFIGMAP,
  DB_ROLE_INTENT_KEY,
  demoteK8sWalgRole,
  FAILOVER_NOT_STARTED,
  parseWalgRoleReadBack,
  podMountsWalgRoleDir,
  setK8sWalgRole,
  WALG_ROLE_DIR,
  walgRoleDegradedMessage,
  walgRoleReadShell,
} from './lib/deploy/walg-role.js';
import {
  clearWriteFenceMarker,
  liftStrandedWriteFence,
  writeWriteFenceMarker,
} from './lib/deploy/write-fence.js';
import {
  DNS_PROVIDERS,
  getDnsProvider,
  hasAutomatedDns,
  resolveDnsToken,
} from './lib/dns-provider.js';
import { buildHostKeyOpts } from './lib/host-keys.js';
import {
  asStateUndecryptableError,
  isStackOpenInterrupted,
  isStatePassphraseFailure,
} from './lib/iac/state-error.js';
import { requireOperatorIpAccess } from './lib/operator-ip-gate.js';
import { perfTimer } from './lib/perf.js';
import { confirmProdOrExit } from './lib/prod-confirm.js';
import { assertInProjectDir } from './lib/project-guard.js';
import { providerFor, providerIdFor, resolveProviderToken } from './lib/providers/index.js';
import { pollUntil } from './lib/retry.js';
import { declaredAddonNames, k8sPrimaryOnlyWorkloads } from './lib/services/standby-policy.js';
import { shEscape } from './lib/shell.js';
import { getPostgresPod, sshKeyPathFor, sshKubectl, sshRun } from './lib/ssh.js';
import { createTracker } from './lib/tracker.js';
import { useRecordedImageSet } from './lib/version-channel.js';
import { pushBaseBackupAfterPromote } from './lib/walg/post-promote-backup.js';
import {
  backupCredentialVars,
  printBaseBackupList,
  readEnvBaseBackups,
  resolveS3Config,
} from './lib/walg/restore-base.js';

// Shared with the compose-ha failover; re-exported where tests and callers
// have always found them.
export { confirmUnprovenFailover, promotionUnknownMessage, UNPROVEN_RISK_LINE };

// ============================================================================
// COMMAND SPEC — single source of truth for argv parsing AND help output.
// ============================================================================

/** @type {import('./lib/cli/parse-flags.js').CommandSpec & { summary?: string, description?: string, examples?: Array<{ command: string, description?: string }> }} */
const SPEC = {
  name: 'failover',
  summary: 'Initiate failover to the standby region',
  description: [
    'Scenarios:',
    '  HA + Cloudflare DNS   Promotes standby DB, switches DNS A record automatically',
    '  HA + Hetzner DNS      Promotes standby DB, switches DNS A record automatically',
    '  HA + Manual DNS       Promotes standby DB, prints DNS update instructions',
    '  Single Server         Prints backup/restore recovery steps',
  ].join('\n'),
  positional: [
    {
      name: 'env',
      optional: true,
      description: 'Environment to fail over (skips the env prompt)',
    },
  ],
  flags: [
    { name: 'h', boolean: true, description: 'Show this help' },
    { name: 'v', boolean: true, description: 'Show version' },
    { name: 'y', boolean: true, description: 'Skip confirmation prompts' },
    { name: 'dry', boolean: true, description: 'Show plan without executing' },
    {
      name: 'force-unproven',
      boolean: true,
      description:
        'Primary is dead and nothing proves the standby holds its data: promote it anyway (unplanned only)',
    },
    {
      name: 'force-unplanned',
      boolean: true,
      description:
        'Your machine cannot reach the primary but the standby still sees it streaming: fail over anyway, knowing the old primary may still be serving',
    },
    {
      name: 'allow-degraded',
      boolean: true,
      description:
        'Only applies together with -force-unproven (refused on its own): also accept a standby the last deploy flagged degraded',
    },
    {
      name: 'abort',
      boolean: true,
      description:
        'Call off a failover that is stuck mid-flight: stops the standby database, and the old primary serves again',
    },
    { name: 'env', value: '<name>', description: 'Environment seed (alternative to positional)' },
    {
      name: 'server-type',
      value: '<id>',
      description:
        "Server type for the standby's workers (e.g. cx33). Workers up on another type are replaced, never resized, since a resize could stall the failover. A resumed failover keeps them, since the promoted app may run on them",
    },
    {
      name: 'confirm',
      value: '<value>',
      description:
        'Production only: supply the type-to-confirm value on the command line (scripts / no TTY)',
    },
  ],
  examples: [
    { command: 'vibecarbon failover', description: 'prompts for env' },
    { command: 'vibecarbon failover prod -dry', description: 'preview the failover plan' },
    { command: 'vibecarbon failover prod -y', description: 'execute without confirmation' },
    {
      command: 'vibecarbon failover prod -abort',
      description: 'call off a stuck failover and keep the old primary',
    },
    {
      command: 'vibecarbon failover prod -server-type cpx42',
      description: 'provision failover workers on a specific server type',
    },
  ],
};

// ============================================================================
// SCENARIO DETECTION
// ============================================================================

export function detectScenario(envConfig) {
  const ha = envConfig.ha?.enabled || envConfig.ha === true;
  // Any registered DNS backend with a persisted zone flips automatically;
  // which backend is a strategy detail (dnsStrategyFor), not a scenario.
  // 'manual' or a missing/unknown provider (incl. a deploy that persisted
  // no dns block at all) degrades to the manual-DNS epilogue.
  const automatedDns = hasAutomatedDns(envConfig.dns?.provider) && envConfig.dns?.zoneId;
  if (ha && automatedDns) return 'ha_dns';
  if (ha) return 'ha_manual';
  return 'single_server';
}

/**
 * Identify primary and standby servers from the environment config.
 * HA deployments store server info in ha.primary/ha.standby within the environment,
 * or as separate entries in the servers array with region identifiers in their names.
 *
 * k8s-ha's `floatingIp` here is each cluster's DNS target, clusterIngressIp of
 * its record: the recorded ingressIp, else its floating IP, else its master
 * (DigitalOcean clusters have no floating IP). A reserved IP a DigitalOcean
 * cluster made before 2026-11 still has on record, unreleased, never wins
 * over the ingressIp its deploy recorded.
 */
export function identifyServers(envName, envConfig, _projectConfig) {
  // Check for HA config with primary/standby info nested in the environment
  if (envConfig.ha?.primary && envConfig.ha?.standby) {
    return {
      primary: {
        ip: envConfig.ha.primary.masterIp,
        dbIp: envConfig.ha.primary.dbIp,
        dbPrivateIp: envConfig.ha.primary.dbPrivateIp,
        floatingIp: clusterIngressIp(envConfig.ha.primary),
        region: envConfig.ha.primary.region,
        envKey: envName,
      },
      standby: {
        ip: envConfig.ha.standby.masterIp,
        dbIp: envConfig.ha.standby.dbIp,
        dbPrivateIp: envConfig.ha.standby.dbPrivateIp,
        floatingIp: clusterIngressIp(envConfig.ha.standby),
        region: envConfig.ha.standby.region,
        envKey: envName,
      },
    };
  }

  // compose-ha: servers[] carries the persisted roles. A failover flips `role`
  // in place and leaves array order and names alone (the name is a Pulumi
  // resource identity), so position and name say nothing about who is primary;
  // resolvePrimary is the one reader of the roles and refuses a roleless or
  // contradictory list instead of guessing.
  const servers = envConfig.servers || [];
  const primaryRegion = envConfig.region;
  const standbyRegion = envConfig.secondaryRegion || envConfig.ha?.failoverRegion;

  if (servers.length >= 2 && primaryRegion && standbyRegion) {
    const primaryIp = resolvePrimary(envConfig, { env: envName })?.ip;
    const primary = servers.find((s) => s.ip === primaryIp);
    const standby = servers.find((s) => s.role === 'standby') || servers.find((s) => s !== primary);

    return {
      primary: {
        ip: primary.ip,
        dbIp: primary.dbIp,
        dbPrivateIp: primary.dbPrivateIp,
        region: primaryRegion,
        envKey: envName,
      },
      standby: {
        ip: standby.ip,
        dbIp: standby.dbIp,
        dbPrivateIp: standby.dbPrivateIp,
        region: standbyRegion,
        envKey: envName,
      },
    };
  }

  return null;
}

// ============================================================================
// PROMOTION + SERVICE SCALE HELPERS
// ============================================================================

/**
 * Check whether the primary cluster's postgres is reachable. Used to decide
 * whether to attempt a pg_basebackup re-seed before promoting the standby.
 * Primary-dead failovers skip the re-seed (can't; best-effort promote).
 */
async function isPrimaryPostgresReady(primaryIp, sshKeyPath) {
  try {
    const pod = await getPostgresPod(primaryIp, sshKeyPath);
    const result = await sshKubectl(
      primaryIp,
      sshKeyPath,
      dbExecArgv(['pg_isready', '-U', 'postgres', '-t', '3'], { pod }),
      { timeout: POD_EXEC_PROBE_MS },
    );
    return result?.includes('accepting connections') ?? false;
  } catch {
    return false;
  }
}

// getReplPasswordFromSecret + reseedStandbyFromPrimary + promoteStandby now live
// in src/lib/deploy/replication.js (finding #2 — shared with restore.js and the
// k8s deploy-time seed). They are imported at the top of this file. The perfTimer
// wrapper for promotion stays here since it is a failover-flow concern.

async function promoteStandbyDatabase(standbyIp, sshKeyPath) {
  const _t = perfTimer('failover.promoteStandby');
  try {
    return await promoteStandby(standbyIp, sshKeyPath, {
      readState: () => readReplicaState({ exec: k8sPsqlRunner(standbyIp, sshKeyPath) }),
    });
  } finally {
    _t.end();
  }
}

/**
 * Re-seed the standby from the primary when it needs it, before promotion.
 * ABORTS the whole failover (throws) if the re-seed fails: we must NEVER flip
 * DNS onto a standby that was left half-seeded. Promotion itself is a separate
 * step (failoverHA), gated by failover-guard's preconditions and journal.
 *
 * @param {object} servers
 * @param {string} sshKeyPath
 * @param {{ start: Function, stop: Function }} s
 * @param {{ onSeeded?: (systemIdentifier: string) => void, attachRefusals?: import('./lib/deploy/replication.js').AttachRefusals }} [opts]
 *   `attachRefusals`: the provider's permanent volume attach refusals, for the
 *   standby db's wait when the reseed recreated its pod (watchDbAttach)
 */
async function reseedStandbyOrAbort(
  servers,
  sshKeyPath,
  s,
  { onSeeded, mustReseed = false, envName, attachRefusals } = {},
) {
  // Skip the re-seed when the standby is already verifiably streaming. A
  // streaming standby is in-parity with the primary (that is exactly what
  // streaming replication guarantees), so a pre-promotion pg_basebackup is
  // wasted RTO, and worse, the standby's live walreceiver holds the persistent
  // replication slot, so a basebackup that tried to attach to it would error
  // "replication slot is active for PID ..." (live RCA compose-ha 2026-07-07;
  // the reseed's basebackup now uses a temp slot, but skipping entirely is
  // still the right call for an already-streaming standby).
  // Prefer the STANDBY-side signal (pg_stat_wal_receiver): failover often runs
  // when the primary is unhealthy, and the standby can see its own receiver even
  // when the primary is unreachable.
  // mustReseed: the catch-up gate already read it not streaming, so a
  // streaming read now carries no catch-up proof and cannot skip the reseed.
  if (!mustReseed && (await isStandbyStreaming(servers.standby.ip, sshKeyPath))) {
    p.log.info(
      'Standby already streaming, skipping re-seed (parity guaranteed by streaming state)',
    );
    return;
  }
  if (!(await isPrimaryPostgresReady(servers.primary.ip, sshKeyPath))) {
    p.log.warn('Primary unreachable, skipping re-seed, promoting standby with current state');
    return;
  }
  s.start('Re-seeding standby from primary in place (pg_basebackup)');
  let result;
  try {
    // The re-seed runs BEFORE promotion, so the deploy-time gateway relay
    // directions still hold and it dials the standby's LOCAL WireGuard relay
    // (no gateway re-render). It reads envName's config afresh to confirm the
    // standby and primary it was handed are still the configured ones.
    result = await reseedStandbyFromPrimary(servers.standby.ip, sshKeyPath, {
      standbyDbIp: servers.standby.dbIp,
      standbyDbPrivateIp: servers.standby.dbPrivateIp,
      primaryIp: servers.primary.ip,
      envName,
      onSeeded,
      attachRefusals,
    });
  } catch (err) {
    s.stop('Re-seed failed, aborting failover');
    if (err instanceof ReseedStageBusyError) {
      // Terminal: an earlier stage still runs on the standby. Never retried.
      throw new Error(
        `Failover aborted before promotion: ${err.message}\n` +
          'The standby was NOT promoted and the old primary is untouched. Once that stage ' +
          `has finished, rerun \`vibecarbon failover ${envName}\`.`,
      );
    }
    throw new Error(
      `Failover aborted before promotion: ${err.message}\n` +
        `The standby was NOT promoted and the old primary is untouched: no ` +
        `split-brain and no DNS flip. Resolve the issue (or redeploy the ` +
        `standby) and retry.`,
    );
  }
  s.stop(
    result === 'reseeded'
      ? 'Standby re-seeded with primary state'
      : 'Primary unreachable mid-probe, promoting standby with current state',
  );
}

/** How long a quiesce may take to show every quiesced pod gone. */
export const QUIESCE_DEADLINE_MS = 180_000;

/**
 * Prove a quiesce: every Deployment in `deployments` has no pods left (none
 * running, none terminating). A scale to 0 returns before its pods terminate,
 * and a terminating app pod can still hold a database session. A Deployment
 * that does not exist has nothing to wait for. Deadline-bounded (R3).
 *
 * @returns {Promise<{ ok: boolean, remaining: string[] }>} remaining names the
 *   Deployments that still had pods (or could not be read) at the deadline
 */
export async function waitForAppTierGone(ip, sshKeyPath, deployments, opts = {}) {
  const {
    kubectl = sshKubectl,
    deadlineMs = QUIESCE_DEADLINE_MS,
    pollMs = 3000,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = Date.now,
  } = opts;
  const deadline = now() + deadlineMs;
  const selectors = [];
  for (const dep of deployments) {
    const ns = dep.namespace || 'vibecarbon';
    let raw;
    try {
      raw = await kubectl(ip, sshKeyPath, [
        'get',
        'deployment',
        dep.name,
        '-n',
        ns,
        '-o',
        'jsonpath={.spec.selector.matchLabels}',
      ]);
    } catch (err) {
      if (/not found/i.test(String(err?.message ?? err))) continue;
      return { ok: false, remaining: [`${dep.name} (unreadable: ${firstErrorLine(err)})`] };
    }
    let labels;
    try {
      labels = JSON.parse(String(raw ?? '').trim() || 'null');
    } catch {
      labels = null;
    }
    if (!labels || typeof labels !== 'object' || Object.keys(labels).length === 0) {
      return { ok: false, remaining: [`${dep.name} (no pod selector)`] };
    }
    const selector = Object.entries(labels)
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    selectors.push({ name: dep.name, ns, selector });
  }

  let remaining = selectors.map((x) => x.name);
  for (;;) {
    const still = [];
    for (const { name, ns, selector } of selectors) {
      try {
        const out = await kubectl(ip, sshKeyPath, [
          'get',
          'pods',
          '-n',
          ns,
          '-l',
          selector,
          '-o',
          'name',
        ]);
        if (String(out ?? '').trim() !== '') still.push(name);
      } catch {
        still.push(name);
      }
    }
    remaining = still;
    if (remaining.length === 0) return { ok: true, remaining };
    if (now() >= deadline) return { ok: false, remaining };
    await sleep(pollMs);
  }
}

/** Is this kubectl failure a missing object? */
function isNotFound(err) {
  return /not found|no objects passed/i.test(err instanceof Error ? err.message : String(err));
}

/**
 * Read a deploy-owned Certificate's promote state on the promoted cluster:
 * the ACME issuer the deploy stamped in PROMOTE_ISSUER_ANNOTATION (`target`),
 * the live issuerRef (`current`) and its names. Throws what kubectl throws.
 */
async function readPromoteState({ kubectl, promotedIp, sshKeyPath, namespace, name }) {
  const raw = await kubectl(promotedIp, sshKeyPath, [
    'get',
    'certificate',
    name,
    '-n',
    namespace,
    '-o',
    'json',
  ]);
  const cert = JSON.parse(String(raw));
  return {
    target: cert?.metadata?.annotations?.[PROMOTE_ISSUER_ANNOTATION],
    current: cert?.spec?.issuerRef?.name,
    dnsNames: cert?.spec?.dnsNames,
  };
}

/**
 * TLS certificate reuse on the promoted cluster, BEFORE the DNS flip: the
 * env's saved certificate goes into the vibecarbon-tls Secret and the
 * Certificate is re-created on its ACME issuer (promoteTlsFromSnapshot), so
 * the promoted site serves a trusted certificate the moment DNS moves, and
 * cert-manager, finding a Secret that matches, places no order. With no
 * restorable snapshot nothing is touched: the issuer is promoted after the
 * flip (promoteAcmeIssuer), and cert-manager issues then.
 *
 * A Certificate already on its ACME issuer (a resumed run that restored it)
 * or with no promote annotation (a pre-policy cluster) is left alone. A
 * missing one, on a resumed failover whose first run crashed between the
 * restore's delete and its re-create, is re-created from the live Secret
 * (recreateMissingTlsCertificate). One that cannot be read is left to the
 * promote, which reads it again and warns. Never throws.
 *
 * @param {object} args
 * @param {string} args.promotedIp - promoted cluster master IP (kubectl target)
 * @param {string} args.sshKeyPath
 * @param {{ s3Config: object|null, projectName: string, envName: string,
 *   ca: 'prod'|'staging'|null, domain?: string|null }} args.snapshot - where
 *   the env's TLS snapshot lives; `ca` is the one the last deploy recorded
 *   (envConfig.tls.ca), `domain` the env's apex
 * @param {{kubectl?: Function, quietKubectl?: Function, readSnapshot?: Function,
 *   trustRoots?: readonly string[], warn?: (msg: string) => void,
 *   message?: (msg: string) => void, awaitLeader?: () => Promise<void>}} [args.deps] -
 *   `message` prints a command on its own line; `awaitLeader` is the settled
 *   cert-manager wait run before any Secret restore or Certificate apply
 * @returns {Promise<{restored: string[], tls?: {restored: boolean, reason: string}}>}
 *   `ns/name` keys re-created on their ACME issuer, and the TLS restore
 *   outcome when a snapshot was judged
 */
export async function restorePromotedTls({ promotedIp, sshKeyPath, snapshot, deps = {} }) {
  const {
    kubectl = sshKubectl,
    warn = (m) => p.log.warn(m),
    message = (m) => p.log.message(m),
  } = deps;
  const key = `${TLS_NAMESPACE}/${TLS_CERTIFICATE}`;
  let state;
  try {
    state = await readPromoteState({
      kubectl,
      promotedIp,
      sshKeyPath,
      namespace: TLS_NAMESPACE,
      name: TLS_CERTIFICATE,
    });
  } catch (err) {
    if (!isNotFound(err)) {
      // Not "no snapshot": the cluster could not be read, so nothing was
      // restored and the operator should not read the silence as a clean run.
      warn(
        `promote-issuer: could not read ${key} on the promoted cluster (${firstErrorLine(err)}), ` +
          'so no saved certificate was restored. cert-manager issues a certificate after the flip instead.',
      );
      return { restored: [] };
    }
    const recreated = await recreateMissingTlsCertificate({
      promotedIp,
      sshKeyPath,
      snapshot,
      deps,
    });
    return { restored: recreated ? [key] : [] };
  }
  const { target, current, dnsNames } = state;
  if (!target || target === current) return { restored: [] };
  const outcome = await promoteTlsFromSnapshot({
    promotedIp,
    sshKeyPath,
    snapshot,
    target,
    dnsNames,
    deps,
  });
  if (outcome.promoted) return { restored: [key], tls: outcome.tls };
  if (outcome.deleted) {
    // The Certificate is gone and was not re-created: the promote after the
    // flip finds nothing to re-point.
    warn(
      `promote-issuer: ${key} could not be re-created after the certificate restore ` +
        `(${outcome.error}): no Certificate on the promoted cluster until the next deploy ` +
        're-creates it. The site serves the restored certificate meanwhile. Run:',
    );
    message(`vibecarbon deploy ${snapshot.envName}`);
  } else if (outcome.error) {
    warn(
      `promote-issuer: the certificate restore for ${key} stopped (${outcome.error}), so ` +
        'cert-manager requests a new certificate once the issuer is promoted after the DNS ' +
        'flip. If the site has no certificate after the failover, the next deploy re-creates it.',
    );
  }
  return { restored: [], tls: outcome.tls };
}

/**
 * Single-ACME-issuer policy, promote half — see
 * src/lib/deploy/k8s/acme-issuer-policy.js for the full account.
 *
 * For each deploy-owned Certificate on the promoted cluster: read the
 * `vibecarbon.dev/promote-issuer` annotation (stamped by the deploy) and,
 * when the live issuerRef differs, patch it to the annotated ACME issuer —
 * making the promoted cluster the environment's sole ACME solver. The
 * failover runs it only once it reaches the DNS flip step: Let's Encrypt
 * fetches an HTTP-01 challenge from the address the domain resolves to, and
 * while DNS still points elsewhere cert-manager's own self-check holds the
 * order without asking Let's Encrypt to validate. A Certificate the restore
 * already re-created on its ACME issuer (restorePromotedTls) is left alone.
 *
 * Best-effort BY CONTRACT: this runs after the point of no return (standby
 * promoted, DNS flipped), and a promoted site serving on the self-signed
 * cert is strictly better than an aborted failover. Not-found certificates
 * (a pilot-standby never installs observability) are skipped quietly; every
 * other failure warns loudly and continues — the reconverge redeploy
 * repairs issuer ownership.
 *
 * @param {object} args
 * @param {string} args.promotedIp - promoted cluster master IP (kubectl target)
 * @param {string} args.sshKeyPath
 * @param {{kubectl?: Function, warn?: (msg: string) => void}} [args.deps]
 * @returns {Promise<{patched: string[]}>} `ns/name` keys actually re-pointed
 */
export async function promoteAcmeIssuer({ promotedIp, sshKeyPath, deps = {} }) {
  const { kubectl = sshKubectl, warn = (m) => p.log.warn(m) } = deps;
  const patched = [];
  for (const { namespace, name } of PROMOTABLE_CERTIFICATES) {
    try {
      const { target, current } = await readPromoteState({
        kubectl,
        promotedIp,
        sshKeyPath,
        namespace,
        name,
      });
      // No annotation = a pre-policy cluster (or a hand-managed cert): its
      // issuerRef was never redirected, so there is nothing to promote.
      if (!target || target === current) continue;
      await kubectl(promotedIp, sshKeyPath, [
        'patch',
        'certificate',
        name,
        '-n',
        namespace,
        '--type=merge',
        '-p',
        JSON.stringify({ spec: { issuerRef: { name: target, kind: 'ClusterIssuer' } } }),
      ]);
      patched.push(`${namespace}/${name}`);
    } catch (err) {
      if (isNotFound(err)) continue;
      warn(
        `promote-issuer: could not re-point ${namespace}/${name} at its ACME issuer ` +
          `(${firstErrorLine(err)}). The site serves on the standby self-signed cert until ` +
          `the next deploy reconverges issuer ownership.`,
      );
    }
  }
  return { patched };
}

/**
 * Where a k8s-ha failover finds the env's TLS snapshot. The CA is the one
 * the last deploy recorded (envConfig.tls.ca), never a guess: with none the
 * S3 config is not even resolved, and the promotion re-points the
 * Certificate as before. The backup credentials come from the record and
 * the environment only; a failover never prompts. Never throws.
 *
 * @param {{ envName: string, envConfig: object, projectName: string,
 *   deps?: { resolveS3?: Function } }} args
 * @returns {Promise<{ s3Config: object|null, projectName: string, envName: string,
 *   ca: 'prod'|'staging'|null, domain: string|null }>}
 */
export async function k8sTlsSnapshotInputs({ envName, envConfig, projectName, deps = {} }) {
  const { resolveS3 = resolveS3Config } = deps;
  const ca = envConfig?.tls?.ca ?? null;
  let s3Config = null;
  if (ca) {
    try {
      s3Config = await resolveS3({
        isCompose: false,
        envName,
        projectName,
        envConfig,
        skipPrompts: true,
      });
    } catch {
      s3Config = null;
    }
  }
  const domain = envConfig?.domain || envConfig?.dns?.domain || null;
  return { s3Config, projectName, envName, ca, domain };
}

const TLS_NAMESPACE = 'vibecarbon';
const TLS_CERTIFICATE = 'vibecarbon-tls';

/** Per-piece bounds of the promotion's certificate restore (kubectl over ssh). */
const PROMOTE_TLS_KUBECTL_TIMEOUT_MS = 30_000;
const PROMOTE_TLS_WRITE_TIMEOUT_MS = 60_000;

/**
 * Wait until the promoted cluster's cert-manager controller is settled
 * (readiness.js awaitCertManagerLeader: rollout complete, leader lease on a
 * pod of the current ReplicaSet) before a Secret restore or a Certificate
 * apply, the same wait the deploy runs. A controller handoff in that window
 * can miss the restored Secret in the new leader's cache and issue a new
 * certificate. Reads over the promotion's ssh kubectl, each bounded; the
 * wait itself is bounded and throws a message that names what to look at.
 *
 * @param {{ promotedIp: string, sshKeyPath: string, kubectl: typeof sshKubectl }} args
 * @returns {Promise<void>}
 */
function awaitPromotedCertManagerLeader({ promotedIp, sshKeyPath, kubectl }) {
  return awaitCertManagerLeader({
    // No env: the reads run on the promoted master over ssh, with its own KUBECONFIG.
    // awaitCertManagerLeader's argv carries the leading `kubectl`; sshKubectl adds its own.
    exec: (argv) =>
      kubectl(promotedIp, sshKeyPath, argv.slice(1), { timeout: PROMOTE_TLS_KUBECTL_TIMEOUT_MS }),
  });
}

/**
 * The quiet runner of the promotion's key-bearing calls: a read (`get`) is
 * bounded at 30s, a write at 60s. Both print nothing (quietSshKubectl).
 *
 * @param {string} ip
 * @param {string} sshKeyPath
 * @param {{ makeQuiet?: typeof quietSshKubectl }} [options]
 * @returns {(argv: string[], opts?: { input?: string }) => Promise<string>}
 */
export function promoteTlsKubectl(ip, sshKeyPath, { makeQuiet = quietSshKubectl } = {}) {
  const read = makeQuiet(ip, sshKeyPath, { timeoutMs: PROMOTE_TLS_KUBECTL_TIMEOUT_MS });
  const write = makeQuiet(ip, sshKeyPath, { timeoutMs: PROMOTE_TLS_WRITE_TIMEOUT_MS });
  return (argv, opts) => (argv[0] === 'get' ? read : write)(argv, opts);
}

/**
 * Certificate/vibecarbon-tls is missing on the promoted cluster while a
 * snapshot restore was asked for: a failover that crashed between the
 * restore's delete and its re-create, then resumed. When the live Secret is
 * a valid issued certificate (liveK8sTlsIdentity) for the names the deploy
 * renders for this domain and issuer, the Certificate is re-created from the
 * Secret's issuer annotation and those names in the deploy's order
 * (certificateDnsNames), so it finds a matching Secret and issues nothing,
 * and the next deploy's apply of the same Certificate does not conflict on
 * dnsNames. Otherwise the operator is told the Certificate is
 * missing and how to bring it back. Never throws.
 *
 * @returns {Promise<boolean>} true when the Certificate was re-created
 */
async function recreateMissingTlsCertificate({ promotedIp, sshKeyPath, snapshot, deps }) {
  const {
    kubectl = sshKubectl,
    quietKubectl = promoteTlsKubectl(promotedIp, sshKeyPath),
    awaitLeader = () => awaitPromotedCertManagerLeader({ promotedIp, sshKeyPath, kubectl }),
    warn = (m) => p.log.warn(m),
    message = (m) => p.log.message(m),
  } = deps;
  let reason;
  try {
    const live = snapshot.domain
      ? await liveK8sTlsIdentity(quietKubectl)
      : { reason: 'no recorded domain' };
    if (!live.issuerName) {
      reason = live.reason;
    } else {
      // Dynamic: k3s.js is the k8s deploy, which failover loads lazily (R6a).
      const { certificateDnsNames } = await import('./lib/deploy/k8s/k3s.js');
      const dnsNames = certificateDnsNames(snapshot.domain);
      if (!sameNames(dnsNames, live.dnsNames)) {
        reason = 'live Secret names differ from the deploy names';
      } else {
        const certificate = renderTlsCertificateManifest({
          dnsNames,
          issuerName: live.issuerName,
          effectiveIssuer: live.issuerName,
        });
        await awaitLeader();
        await kubectl(promotedIp, sshKeyPath, ['apply', '-f', '-'], {
          timeout: PROMOTE_TLS_KUBECTL_TIMEOUT_MS,
          input: certificate,
        });
        return true;
      }
    }
  } catch (err) {
    reason = firstErrorLine(err);
  }
  warn(
    `promote-issuer: ${TLS_NAMESPACE}/${TLS_CERTIFICATE} is missing on the promoted cluster and ` +
      `could not be re-created from its Secret (${reason}). The site has no managed certificate ` +
      'until the next deploy re-creates it. Run:',
  );
  message(`vibecarbon deploy ${snapshot.envName}`);
  return false;
}

/** The same DNS names, in any order. */
function sameNames(a, b) {
  const set = new Set(b);
  return a.length === set.size && a.every((n) => set.has(n));
}

/**
 * Serve the primary's certificate on the promoted cluster. Only when the
 * env's snapshot is restorable for the promote annotation's issuer and the
 * live Certificate's names (read and judged first, nothing touched yet):
 *
 *   1. delete Certificate/vibecarbon-tls (cert-manager keeps the Secret), so
 *      nothing re-issues the Secret while it is written;
 *   2. restore the Secret (restoreK8sTlsSecret: its overwrite rule and
 *      create/replace preconditions), with the target as issuer annotation;
 *   3. re-create the Certificate from the shared renderer with the target as
 *      its issuer: it finds a Secret that matches it and issues nothing.
 *
 * The key-bearing calls (the live Secret read, the Secret write) run through
 * quietSshKubectl; the Secret and the Certificate travel on stdin. Each piece
 * is bounded: the S3 read (DR_S3_CLIENT_OPTIONS), every kubectl call.
 *
 * `promoted: false` without `error`: no restorable snapshot, nothing was
 * touched, and the caller patches as before. With `error`: a step threw, and
 * the caller warns once and patches; with `deleted` too, the Certificate was
 * deleted and not re-created, and the caller warns once without a patch.
 * Never throws.
 *
 * @returns {Promise<{ promoted: boolean, tls: {restored: boolean, reason: string},
 *   error?: string, deleted?: true }>}
 */
async function promoteTlsFromSnapshot({
  promotedIp,
  sshKeyPath,
  snapshot,
  target,
  dnsNames,
  deps,
}) {
  const {
    kubectl = sshKubectl,
    quietKubectl = promoteTlsKubectl(promotedIp, sshKeyPath),
    awaitLeader = () => awaitPromotedCertManagerLeader({ promotedIp, sshKeyPath, kubectl }),
    readSnapshot,
    trustRoots,
  } = deps;
  const snapshotDeps = {
    ...(readSnapshot ? { read: readSnapshot } : {}),
    ...(trustRoots ? { trustRoots } : {}),
  };
  try {
    const found = await readRestorableK8sTlsSnapshot({
      s3Config: snapshot.s3Config,
      projectName: snapshot.projectName,
      envName: snapshot.envName,
      ca: snapshot.ca,
      issuerName: target,
      dnsNames,
      clientOptions: DR_S3_CLIENT_OPTIONS,
      deps: snapshotDeps,
    });
    if (!found.text) return { promoted: false, tls: { restored: false, reason: found.reason } };
    // Rendered (and validated) before anything is deleted.
    const certificate = renderTlsCertificateManifest({
      dnsNames,
      issuerName: target,
      effectiveIssuer: target,
    });
    const bounded = { timeout: PROMOTE_TLS_KUBECTL_TIMEOUT_MS };
    // Nothing is touched until the controller is settled: a leader that
    // never settles stops here, before the delete, and the caller re-points
    // the Certificate as it would without a snapshot.
    await awaitLeader();
    // Precondition: cert-manager runs WITHOUT --enable-certificate-owner-ref
    // (its default; cert-manager-owner-ref-census.test.ts pins that nothing
    // here turns it on), so deleting the Certificate keeps its Secret. With
    // owner references the delete would garbage-collect the Secret.
    await kubectl(
      promotedIp,
      sshKeyPath,
      ['delete', 'certificate', TLS_CERTIFICATE, '-n', TLS_NAMESPACE, '--ignore-not-found'],
      bounded,
    );
    const restored = await restoreK8sTlsSecret({
      s3Config: snapshot.s3Config,
      projectName: snapshot.projectName,
      envName: snapshot.envName,
      ca: snapshot.ca,
      issuerName: target,
      dnsNames,
      runKubectl: quietKubectl,
      deps: { ...snapshotDeps, read: async () => ({ text: found.text }) },
    });
    try {
      await kubectl(promotedIp, sshKeyPath, ['apply', '-f', '-'], {
        ...bounded,
        input: certificate,
      });
    } catch (err) {
      return { promoted: false, deleted: true, tls: restored, error: firstErrorLine(err) };
    }
    return { promoted: true, tls: restored };
  } catch (err) {
    return {
      promoted: false,
      tls: { restored: false, reason: 'restore errored' },
      error: firstErrorLine(err),
    };
  }
}

/**
 * Scale each deployment on one cluster, best-effort: a missing one is skipped,
 * any other failure is warned and named in `failed`. `reached` is true once
 * kubectl itself ran on the far end (a success, or an exit status other than
 * ssh's own 255), so a caller can tell a cluster that answered and refused
 * from one that never answered.
 *
 * Entries are the persisted scale-up list shape `{ name, namespace?, replicas }`.
 * `namespace` defaults to `'vibecarbon'` (the cluster-autoscaler entry lives
 * in `kube-system`). `replicas` is either a fixed count (`0` to quiesce) or the
 * literal string `'up'`, which scales EACH entry to its OWN persisted
 * `replicas` value (the deploy-rendered target, so a multi-replica component
 * comes back at its real count).
 *
 * @param {string} ip
 * @param {string} sshKeyPath
 * @param {Array<{ name: string, namespace?: string, replicas?: number }>} deployments
 * @param {number|'up'} replicas
 * @param {string} label
 * @param {object} [opts]
 * @returns {Promise<{ reached: boolean, failed: string[] }>}
 */
export async function scaleDeployments(ip, sshKeyPath, deployments, replicas, label, opts = {}) {
  const { kubectl = sshKubectl } = opts;
  let reached = false;
  const failed = [];
  for (const dep of deployments) {
    const ns = dep.namespace || 'vibecarbon';
    const target = replicas === 'up' ? (dep.replicas ?? 1) : replicas;
    try {
      // A patch of the count alone, under the field manager Flux leaves
      // alone (replicas.js): a `kubectl scale` on a cluster Flux runs would
      // be set back to one pod on its next reconcile.
      await kubectl(
        ip,
        sshKeyPath,
        replicasPatchArgv({ namespace: ns, name: dep.name, replicas: target }),
      );
      reached = true;
    } catch (err) {
      if (typeof err?.status === 'number' && err.status !== 255) reached = true;
      const msg = err instanceof Error ? err.message : String(err);
      // "no objects passed to scale" / "deployments.apps not found" → log and continue.
      // Anything else (auth failure, network) we still want to surface.
      const isMissing = /not found|no objects passed/i.test(msg);
      if (isMissing) {
        p.log.warn(`${label}: ${dep.name} not found; skipped`);
      } else {
        failed.push(dep.name);
        p.log.warn(`${label}: ${dep.name} failed: ${msg.split('\n')[0]}`);
      }
    }
  }
  return { reached, failed };
}

// ============================================================================
// POST-PROMOTION READINESS GATE (product-side)
// ============================================================================

/**
 * Build the argv for a public-ingress probe against the promoted master. Uses
 * `--resolve <domain>:443:127.0.0.1` so the probe traverses the REAL public path
 * (traefik hostPort → app) on the promoted node without waiting on DNS
 * propagation — the DNS A record was flipped moments ago and the test runner's
 * resolver may still be cached. Mirrors compose/ha.js newPrimaryApiProbeCmd.
 */
export function promotedProbeArgv(domain, path) {
  return [
    'curl',
    '-sk',
    '-o',
    '/dev/null',
    '-w',
    '%{http_code}',
    '--max-time',
    '5',
    '--resolve',
    `${domain}:443:127.0.0.1`,
    `https://${domain}${path}`,
  ];
}

/**
 * Poll the promoted cluster's public API until it actually SERVES — the app's
 * liveness (/api/health) AND its readiness (/api/health/ready: the app answers
 * against the promoted database) both return 200 within a budget. Auth runs
 * inside the app on that database, so readiness is also "sign-in works".
 *
 * This is the k8s mirror of compose/ha.js waitForNewPrimaryApi: `vibecarbon
 * failover` returns via the skip-if-streaming fast path in ~44s (promotion ~9s),
 * but the promoted cluster's pods then spend a window starting/reconnecting.
 * failover used to report "complete" straight into that window and
 * verify-failover (which does not retry) caught it.
 *
 * Best-effort, matching compose: returns false + a LOUD warning on timeout
 * rather than throwing — a not-yet-confirmed promoted API is still better than
 * failing a promotion + DNS flip that already succeeded.
 */
export async function waitForPromotedApiServing(domain, ip, sshKeyPath, opts = {}) {
  const {
    budgetMs = 300_000,
    runner = sshRun,
    poll = pollUntil,
    healthPath = '/api/health',
    readyPath = '/api/health/ready',
    initialDelayMs = 3000,
    maxDelayMs = 15_000,
  } = opts;
  let last = '';
  const codeOf = async (path) => {
    const out = await runner(ip, sshKeyPath, promotedProbeArgv(domain, path), {
      silent: true,
      timeout: 12_000,
    });
    return typeof out === 'string' ? out.trim() : '';
  };
  const probe = async () => {
    const health = await codeOf(healthPath);
    if (health !== '200') {
      last = `health=${health || 'none'}`;
      return false;
    }
    const ready = await codeOf(readyPath);
    if (ready !== '200') {
      last = `ready=${ready || 'none'}`;
      return false;
    }
    return true;
  };
  try {
    await poll(probe, {
      budgetMs,
      initialDelayMs,
      maxDelayMs,
      description: `promoted API to serve ${domain} (health + ready)`,
    });
    return true;
  } catch {
    p.log.warn(
      `Promoted API not confirmed serving (last ${last || 'none'}) within ` +
        `${Math.round(budgetMs / 1000)}s, proceeding, but verify-failover may race API readiness`,
    );
    return false;
  }
}

/**
 * `kubectl rollout status` for one scale-up entry on the promoted cluster.
 * The kubectl --timeout sits INSIDE the SSH client cap (10s more), or the
 * client kills the connection first and the kubectl error, which names the
 * stuck deployment, never surfaces (sshRun's default cap is 120s).
 *
 * @returns {Promise<string | null>} null once rolled out, else the error's first line
 */
async function rolloutStatus(kubectl, ip, sshKeyPath, dep, timeoutS) {
  const ns = dep.namespace || 'vibecarbon';
  try {
    await kubectl(
      ip,
      sshKeyPath,
      ['rollout', 'status', `deployment/${dep.name}`, '-n', ns, `--timeout=${timeoutS}s`],
      { timeout: (timeoutS + 10) * 1000 },
    );
    return null;
  } catch (err) {
    return firstErrorLine(err);
  }
}

/**
 * After the DNS flip: wait (in parallel, 300s each) for every add-on entry of
 * the scale-up list to roll out on the promoted cluster. The pre-flip gate
 * skips them so a slow add-on never lengthens the outage; this is where an
 * add-on that never comes up gets named. Warn-only: the failover has
 * completed, so a not-ready add-on is a line telling the operator what to
 * run, never a failure.
 *
 * @param {string} promotedIp
 * @param {string} sshKeyPath
 * @param {Array<{name: string, namespace?: string, addon?: true}>} scaleUpList
 * @param {{ kubectl?: Function }} [opts]
 * @returns {Promise<{ notReady: string[] }>}
 */
export async function checkPromotedAddonRollouts(promotedIp, sshKeyPath, scaleUpList, opts = {}) {
  const { kubectl = sshKubectl } = opts;
  const addons = scaleUpList.filter((dep) => dep.addon === true);
  const results = await Promise.all(
    addons.map(async (dep) => ({
      dep,
      err: await rolloutStatus(kubectl, promotedIp, sshKeyPath, dep, 300),
    })),
  );
  const notReady = [];
  for (const { dep, err } of results) {
    if (!err) continue;
    notReady.push(dep.name);
    p.log.warn(
      `add-on ${dep.name} is not ready on the promoted cluster (${err}); the failover ` +
        `is complete, so check it with: ssh root@${promotedIp} 'kubectl rollout status ` +
        `deployment/${dep.name} -n ${dep.namespace || 'vibecarbon'}'`,
    );
  }
  return { notReady };
}

/**
 * Post-promotion readiness gate for the k8s failover paths. Runs AFTER the
 * promoted app tier is scaled up: rollout-status-waits EACH persisted scale-up
 * entry (so "Failover complete" means the freshly-scaled deployments actually
 * rolled out on the just-provisioned workers), then gates on the public API
 * actually serving.
 *
 * The scale-up already recreated the pods against the promoted (writable) db, so
 * a separate rollout-RESTART is no longer needed — the fresh pods open their
 * pools against the primary from the start. We only wait for those rollouts to
 * settle. Per-deployment failures are logged + swallowed (best-effort): a
 * missing/hung chart name must not sink a promotion that already happened.
 *
 * RTO note: this gate trades a few minutes of REPORTED failover time for a
 * true-when-reported signal. It is best-effort (loud warning, never throws): the
 * promotion already happened, so a slow API is a readiness delay, not an abort.
 *
 * @param {string} domain
 * @param {string} promotedIp
 * @param {string} sshKeyPath
 * @param {{ start: Function, stop: Function }} s
 * @param {{ scaleUpList?: any[], kubectl?: Function, runner?: Function }} [opts]
 */
export async function gatePromotedApiReadiness(domain, promotedIp, sshKeyPath, s, opts = {}) {
  const { scaleUpList = [], kubectl = sshKubectl, runner = sshRun } = opts;

  // Add-on entries (deriveScaleUpList marks them `addon: true`) are not
  // awaited: this gate sits before the DNS flip, and a slow add-on (Metabase's
  // cold JVM start) must not lengthen the outage. After the flip the failover
  // checks their rollout (checkPromotedAddonRollouts) and warns on one that is
  // not ready.
  const appTier = scaleUpList.filter((dep) => dep.addon !== true);
  const addons = scaleUpList.filter((dep) => dep.addon === true).map((dep) => dep.name);
  if (addons.length > 0) {
    p.log.info(
      `add-ons not awaited before the DNS flip: ${addons.join(', ')} ` +
        '(failover checks their rollout after the flip and warns if one is not ready)',
    );
  }
  s.start('Waiting for the promoted app tier to roll out');
  // Roll out every deployment IN PARALLEL. Serially, this gate waits up to
  // ~11 deployments × 130s ≈ 24 min in the worst case — enough to blow the e2e
  // failover step budget on its own. Each rollout-status keeps its own
  // best-effort swallow (a stuck/missing chart name must not sink a promotion
  // that already happened) so Promise.all never rejects, and its own client-cap
  // timeout per call. The deleted restartPromotedPostgresDependents fanned out
  // exactly like this.
  await Promise.all(
    appTier.map(async (dep) => {
      const err = await rolloutStatus(kubectl, promotedIp, sshKeyPath, dep, 120);
      if (err) p.log.warn(`rollout status promoted: ${dep.name} did not settle: ${err}`);
    }),
  );
  s.stop('Promoted app tier rolled out (best-effort)');

  if (!domain) {
    p.log.warn('No domain configured, skipping public API readiness probe');
    return;
  }
  s.start('Waiting for promoted API to serve (health + ready)');
  const ready = await waitForPromotedApiServing(domain, promotedIp, sshKeyPath, { runner });
  s.stop(
    ready
      ? 'Promoted API serving (health + ready 200)'
      : 'Promoted API not confirmed, proceeding (see warning)',
  );
}

// ============================================================================
// PILOT-LIGHT FAILOVER: PREFLIGHT + STANDBY WORKER PROVISIONING
// ============================================================================

/**
 * Distinct failover-abort type raised when standby worker provisioning fails
 * (converge threw, or the workers never registered Ready). Task 10's failover
 * flow catches THIS specifically — an AbortProvisioningError means the primary
 * was never touched (provisioning is the first, capacity-adding step) and the
 * standby was best-effort converged back to 0 workers, so the flow must stop
 * before promote/scale/DNS. `logLines` carries the exact operator-facing lines
 * (mirrors convergeClusterInfra's abort convention) so a caller can replay
 * them; `cause` is the underlying provisioning error.
 */
export class AbortProvisioningError extends Error {
  /**
   * @param {string} message
   * @param {{ cause?: unknown, logLines?: string[], hint?: string }} [opts]
   *   `hint`: the next step, when the failure names its own (a stalled resize's).
   */
  constructor(message, { cause, logLines, hint } = {}) {
    super(message);
    this.name = 'AbortProvisioningError';
    if (cause !== undefined) this.cause = cause;
    this.logLines = Array.isArray(logLines) && logLines.length ? logLines : [message];
    if (typeof hint === 'string') this.hint = hint;
  }
}

/** First line of an Error/string — matches convergeClusterInfra's log shaping. */
function firstErrorLine(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return (msg ?? '').split('\n')[0];
}

/**
 * Reconstruct the s3Config the deploy used so a Pulumi state-backend read hits
 * the same bucket. Mirrors convergeClusterInfra's reconstruction (envConfig.s3
 * + resolved creds). Returns undefined when this env has no S3 backend (falls
 * back to the local file:// backend inside the iac layer).
 */
function buildStateS3Config(envConfig, s3Creds) {
  if (!envConfig.s3?.bucket || !s3Creds) return undefined;
  return {
    ...stateS3Fields(envConfig),
    accessKey: s3Creds.accessKey,
    secretKey: s3Creds.secretKey,
  };
}

/**
 * Resolve the compute + object-storage credentials the IaC converge seam needs,
 * ONCE per provisioning flow. Reused for the up converge, the revert converge
 * (s3Creds threaded in so convergeClusterInfra never re-prompts), and the
 * leftover-state summary on a failed revert. Mirrors scale.js's resolution:
 * provider class via providerFor(), token via resolveProviderToken (the same
 * path failover's firewall step uses), S3 creds via
 * Provider.promptObjectStorageCredentials (env-first — see
 * getS3Credentials — so the interactive prompt only fires when truly absent).
 */
async function resolveConvergeCreds({ envConfig, projectConfig }) {
  const Provider = providerFor(envConfig);
  const apiToken = resolveProviderToken(providerIdFor(envConfig));
  const s3Creds = envConfig.s3?.bucket
    ? await Provider.promptObjectStorageCredentials(projectConfig.projectName, { save: false })
    : null;
  return { Provider, apiToken, s3Creds };
}

/**
 * Bind the hardened IaC converge seam (convergeClusterInfra) with the resolved
 * provider/token/creds. Dynamic import keeps @pulumi out of failover.js's
 * static-load graph (this module otherwise takes no top-level iac import).
 */
async function makeDefaultConverge(creds) {
  const { convergeClusterInfra } = await import('./lib/iac/converge-cluster.js');
  return (args) =>
    convergeClusterInfra({
      ...args,
      Provider: creds.Provider,
      apiToken: creds.apiToken,
      s3Creds: creds.s3Creds,
    });
}

/**
 * Best-effort read of the standby stack's current outputs so a failed revert
 * can tell the operator how much capacity leaked. Never throws — returns a
 * short summary line, or [] on any backend/parse failure.
 */
async function summarizeStandbyStack({ envConfig, standbyStack, creds, projectName }) {
  try {
    const { getStackOutputs } = await import('./lib/iac/index.js');
    const outputs = await getStackOutputs(standbyStack, async () => ({}), {
      provider: providerIdFor(envConfig),
      providerToken: creds.apiToken,
      s3Config: buildStateS3Config(envConfig, creds.s3Creds),
      projectName,
    });
    const workerIps = Array.isArray(outputs?.workerIps) ? outputs.workerIps : [];
    return [`Stack ${standbyStack} currently reports ${workerIps.length} worker node(s).`];
  } catch {
    return [];
  }
}

/**
 * Fire-and-forget image pre-pull (the cluster-autoscaler pod's pair) on the
 * standby nodes right after the new workers register Ready. Overlaps the app-tier scale-up (Task 10) so
 * kubelet finds images already present. Best-effort by contract — every failure
 * degrades to on-demand pulls. Only the standby cluster's nodes are targeted.
 */
async function prePullStandbyImages({ servers, envName, workerIps }) {
  const { prePullImages } = await import('./lib/deploy/k8s/k3s.js');
  const { knownHostsPath } = await import('./lib/host-keys.js');
  const nodeIps = [servers.standby.ip, servers.standby.dbIp, ...(workerIps ?? [])].filter(Boolean);
  return prePullImages({
    nodeIps,
    sshKeyPath: sshKeyPathFor(envName),
    khPath: knownHostsPath(envName),
  });
}

/**
 * Preflight the pilot-light failover: verify the deploy-time config the
 * provisioning step depends on is present, then probe the standby stack's state
 * backend so we fail BEFORE mutating anything if the backend is unreachable or
 * the stack is missing.
 *
 * Exits 1 (config absent) or 1 (backend unreachable) — the two hard blockers a
 * pilot-light failover cannot recover from. Returns the persisted pieces the
 * caller needs on success. NOTHING is mutated on any path.
 *
 * @param {string} _envName  Reserved for the caller contract (Task 10 passes
 *   the env name positionally); the probe reads everything it needs from
 *   envConfig + the on-disk project config.
 * @param {object} envConfig
 * @param {{ resolveCreds?: Function, readStackOutputs?: Function }} [deps]  Test
 *   seams; default to the real cred resolver + iac getStackOutputs.
 * @returns {Promise<{ workerSpec: {count:number, serverType:string}, scaleUpList: any[], standbyStack: string, creds: any }>}
 *   `creds` is the ONCE-resolved provider/token/S3 bundle — the caller threads
 *   it into provisionStandbyCapacity so an operator without a creds file is
 *   prompted at most once per failover (Task 9 review finding #1).
 */
export async function preflightPilotFailover(_envName, envConfig, deps = {}) {
  const { resolveCreds = resolveConvergeCreds, readStackOutputs } = deps;
  const ha = envConfig.ha ?? {};
  const workerSpec = ha.standbyWorkerSpec;
  const scaleUpList = ha.scaleUpList;
  const standbyStack = ha.standby?.stack;

  // Config-presence gate: these are written by `vibecarbon deploy` (Task 7).
  // Their absence means this env predates pilot-light HA (or was hand-edited) —
  // there is nothing to provision or scale, so fail fast with a fix-it hint.
  // ha.primary / ha.standby are the role objects the terminal swap rewrites:
  // without both, a promote would end with nothing to persist and the journal
  // left set, so refuse here, before anything is written.
  if (!workerSpec || !Array.isArray(scaleUpList) || !standbyStack || !ha.primary || !ha.standby) {
    p.log.error('Pilot-light failover config missing — run `vibecarbon deploy` first');
    process.exit(1);
  }

  // Backend-reachability probe: reading the standby stack's outputs touches the
  // exact state backend the provisioning converge will drive. A throw here means
  // the backend is unreachable or the stack is missing — surface it now, before
  // any capacity is added. `creds` is resolved HERE (once) and returned.
  const s = spinner();
  s.start(`Verifying standby stack state (${standbyStack})`);
  let creds;
  let standbyOutputs;
  try {
    const projectConfig = loadProjectConfig();
    creds = await resolveCreds({ envConfig, projectConfig });
    const getStackOutputs =
      readStackOutputs ?? (await import('./lib/iac/index.js')).getStackOutputs;
    standbyOutputs = await getStackOutputs(standbyStack, async () => ({}), {
      provider: providerIdFor(envConfig),
      providerToken: creds.apiToken,
      s3Config: buildStateS3Config(envConfig, creds.s3Creds),
      projectName: projectConfig.projectName,
    });
    s.stop(`Standby stack state reachable (${standbyStack})`);
  } catch (err) {
    // The backend answered: this project's passphrase cannot open the
    // state. That error says what it means and what still works, and
    // "unreachable or missing" would send the operator after the wrong fault.
    if (isStatePassphraseFailure(err)) {
      s.stop(`Standby stack state can't be read (${standbyStack})`);
      p.log.error(
        `${/** @type {Error} */ (asStateUndecryptableError(err, standbyStack)).message} Nothing was changed.`,
      );
      process.exit(1);
    }
    // The backend answered here too: another run holds the stack, or the
    // one-time legacy migration stopped. Its own message says what happened
    // and that running this again is the way on.
    if (isStackOpenInterrupted(err)) {
      s.stop(`Standby stack state not read (${standbyStack})`);
      p.log.error(`${firstErrorLine(err)} Failover changed no servers.`);
      process.exit(1);
    }
    s.stop('Standby stack state unreachable');
    p.log.error(
      `Could not read standby stack '${standbyStack}' from the state backend ` +
        `(${firstErrorLine(err)}). The backend is unreachable or the stack is ` +
        `missing, nothing was changed.`,
    );
    process.exit(1);
  }

  // The probe read doubles as a freshness source: the outputs are the LIVE
  // infra truth (private IPs are DHCP-assigned on DO and rot across node
  // replacement), so surface them for the caller to prefer over the
  // deploy-time persisted snapshot.
  return { workerSpec, scaleUpList, standbyStack, creds, standbyOutputs: standbyOutputs ?? {} };
}

/**
 * Bring the pilot-light standby cluster's worker floor 0→N through the hardened
 * IaC converge seam, then wait for those nodes to register Ready. This is the
 * ONLY step in a pilot-light failover that adds cloud capacity, and it runs
 * FIRST — so on ANY failure (converge throw or workers-never-Ready) the still-
 * serving primary is untouched. On failure it best-effort converges the standby
 * back to 0 workers and throws AbortProvisioningError; if the revert ALSO fails
 * it reports the leftover state (stack name + cleanup command) before throwing.
 * A resize the provider stalled (lib/iac/resize-stall.js) is the one failure
 * it does not revert: that converge would touch the stuck server again, and
 * the rerun its hint names uses the workers this one made.
 *
 * It resizes nothing (lib/deploy/failover-sizes.js): the master and the
 * database server keep the size the standby stack's state says they run,
 * read after the refresh an up runs first, and the record counts only where
 * it agrees (a line says so where it does not). The workers come up on
 * `-server-type`, else the spec; workers already up on another size are
 * removed first by a converge to 0 workers, which deletes and never resizes,
 * so `-server-type` applies. Not on a resume: the promoted app may run on
 * the workers, so ones that all run one size stay, `-server-type` or not,
 * the up never goes below their count whatever the spec says, and a failed
 * up goes back to the workers it found, never to 0: only the ones it added
 * are deleted, since one that never joins would hold up every rerun. Every
 * converge it runs (that drain, the up and the revert, on a first run, a
 * rerun or a resumed failover alike) passes those sizes and
 * `keepServerTypes`, whose preview refuses any plan that would still resize
 * a server, before the up: a guard that should never fire. The drain and the
 * up plan from the state the size read just refreshed (`stateRefreshed`), so
 * a resize the provider finishes after that read cannot reach their plan
 * unseen by the preview.
 *
 * @param {object} args
 * @param {string} args.envName
 * @param {object} args.envConfig
 * @param {object} args.projectConfig
 * @param {{ standby: { ip: string, dbIp?: string } }} args.servers
 * @param {{ count: number, serverType: string }} args.workerSpec  Persisted spec.
 * @param {string|null} [args.serverTypeOverride]  `-server-type` — wins over spec.
 * @param {string|null} [args.rerunCommand]  This failover as the operator gave it: a stalled
 *   resize's hint ends with it (failoverRerunCommand).
 * @param {boolean} [args.resuming]  The standby is already promoted (mode 'resume'): workers
 *   the unfinished run brought up that all run one size stay on it, `-server-type` or not,
 *   and the up keeps at least as many as it found, since the promoted app may run on them
 *   (failover-sizes.js keptStandbySizes).
 * @param {{ converge?: Function, kubectl?: Function, sleep?: Function, creds?: any, countStandbyWorkers?: () => Promise<number|null>, standbyLedger?: { invalidateStep: (step: string) => void }, readStandbySizes?: () => Promise<{ servers: Array<{ name: string, role: string|null, type: string|null }>, refreshed: boolean }|null> }} [args.deps]
 *   `deps.creds` is the preflight-resolved provider/token/S3 bundle, threaded in
 *   so this step never re-prompts for object-storage credentials (Task 9 review
 *   finding #1 — an operator without a creds file is prompted at most once).
 *   `countStandbyWorkers` and `standbyLedger` stand in for the state read and
 *   the deploy ledger a stalled resize's stop uses (standbyStallLines).
 *   `readStandbySizes` stands in for the standby stack's state read
 *   (readStandbyServerSizes); null means nothing was read.
 * @returns {Promise<{ provisioned: true, sizes?: { master?: string, db?: string, worker: string }, askedWorker?: string }>}
 *   `sizes`: what the standby runs now, when its state was read. `askedWorker`: a
 *   `-server-type` a resume kept out, for the scale line at the end.
 */
export async function provisionStandbyCapacity(args) {
  const _t = perfTimer('failover.provisionWorkers');
  try {
    return await _provisionStandbyCapacityImpl(args);
  } finally {
    _t.end();
  }
}

async function _provisionStandbyCapacityImpl({
  envName,
  envConfig,
  projectConfig,
  servers,
  workerSpec,
  serverTypeOverride,
  rerunCommand = null,
  resuming = false,
  deps = {},
}) {
  const standbyStack = envConfig.ha?.standby?.stack;
  const clusterRegion = envConfig.ha?.standby?.region;

  // The credentials the state read and the converge both use: resolved ONCE
  // per failover in preflight and threaded in as deps.creds, so an operator
  // without a creds file is prompted at most once (finding #1). Resolved here
  // only for a caller that threaded none. A test that injects deps.converge
  // resolves nothing.
  let creds = deps.creds ?? null;
  if (!creds && !deps.converge) creds = await resolveConvergeCreds({ envConfig, projectConfig });

  // What each standby server runs, from its stack's state after the refresh
  // an up runs first: the sizes every converge below keeps
  // (lib/deploy/failover-sizes.js). The record alone was not enough: an env
  // without ha.standby's types fell back to the primary's, a scale that
  // stopped before its save (a stalled resize) left the record behind the
  // servers, and a resize Vultr finished after the stop is in the state only
  // once a refresh has read it. Nothing has changed if it fails.
  let read;
  try {
    read = await (
      deps.readStandbySizes ??
      (() =>
        readStandbyServerSizes({
          envName,
          envConfig,
          standbyStack,
          creds,
          projectName: projectConfig.projectName,
        }))
    )();
  } catch (err) {
    const line =
      `could not read the standby's servers from its state (${firstErrorLine(err)}), so failover ` +
      "can't tell what size each one runs. nothing was changed.";
    throw new AbortProvisioningError(`Failover aborted: ${line}`, { cause: err, logLines: [line] });
  }
  const standbyServers = read?.servers ?? null;
  // The read's refresh finished: the drain and the up plan from that state
  // instead of refreshing again. Never after a failed refresh, or a test's
  // read, which refreshed nothing.
  const stateRefreshed = read?.refreshed === true;
  const kept = keptStandbySizes({
    servers: standbyServers,
    record: {
      master: envConfig.ha?.standby?.masterServerType,
      db: envConfig.ha?.standby?.dbServerType,
    },
    workerType: workerSpec.serverType,
    override: serverTypeOverride,
    resuming,
    envName,
  });
  for (const line of kept.lines) p.log.info(line);
  const serverType = kept.worker;
  // Workers the standby's state holds now, before any converge.
  const keptWorkers = (standbyServers ?? []).filter((s) => s.role === 'worker').length;
  // The workers the up converges to, and the Ready wait and the lines count:
  // the spec's, except on a resume that keeps the workers it found, which
  // never ups below them, since the promoted app may run on any of them. A
  // first run, a rerun and a drain take the spec's count.
  const count =
    resuming && kept.drain.length === 0
      ? Math.max(workerSpec.count, keptWorkers)
      : workerSpec.count;
  const workers = (n) => `${n} worker${n === 1 ? '' : 's'}`;
  if (count > workerSpec.count) {
    p.log.info(
      `the standby keeps its ${workers(keptWorkers)} rather than the spec's ` +
        `${workerSpec.count}, since the promoted app may run on any of them.`,
    );
  }
  // Pinned on EVERY converge (the up AND the revert), so
  // buildProgramConfig's current-type slots hold what the standby runs and the
  // converge never plans an in-place resize (reboot) of its master or db node
  // mid-failover. Undefined only when neither the state nor the record names
  // one (a test that reads no state).
  const standbyMasterType = kept.master;
  const standbyDbType = kept.db;
  const fromState = "the standby stack's state";

  // Architecture gate on every type that will actually reach Pulumi.
  // `-server-type` was already checked in run(); what this adds is the three
  // PERSISTED types — the worker spec plus the two standby node types read
  // just above — each of which reaches Pulumi verbatim (converge →
  // buildProgramConfig) without passing any filtered option list. On an env
  // deployed before the x86-64 standardization those are the only ways an ARM
  // SKU can still reach real hardware, so all three are asserted: the stated
  // invariant is "no ARM type reaches Pulumi", and guarding one of three paths
  // would only hold because the worker guard happens to fire first on a
  // uniformly-ARM environment. A hand-mixed config (x86 workers, ARM master)
  // would sail through.
  //
  // It rejects rather than rescuing, and it rejects HERE — before the converge
  // seam is even resolved — so this throw provisions nothing and has nothing to
  // revert. The alternative was to silently substitute an x86 SKU
  // (HetznerProvider.resolveServerTypeForRegion still can, for the deploy-time
  // standby fan-out), but a DR action is exactly where a silent substitution is
  // worst: the failover would go on to quiesce the primary and promote the
  // standby database (steps 2-3) and only then discover, at "wait for the
  // promoted API to serve", that the amd64 app image cannot exec on arm64 nodes.
  // That converts a recoverable abort into an unrecoverable one — the old site
  // torn down, the new one unable to serve.
  //
  // Only the worker path has a one-flag escape hatch. `-server-type` overrides
  // the worker type and nothing else, so an ARM standby master or database node
  // has no mid-outage workaround — it already exists as arm64 hardware and
  // Hetzner cannot rescale across architectures. Say so rather than pointing at
  // a flag that would not help.
  const Provider = providerFor(envConfig);
  const liveRole = (role) =>
    kept.live && (standbyServers ?? []).some((s) => s.role === role && s.type);
  const guardedTypes = [
    {
      type: serverType,
      role: 'standby worker',
      source: serverTypeOverride
        ? '-server-type'
        : serverType === workerSpec.serverType
          ? '.vibecarbon/state.json ha.standbyWorkerSpec.serverType'
          : fromState,
      // The worker type is the one `-server-type` overrides, so a re-run with
      // an x86 value unblocks this path whichever source it came from.
      flagFixable: true,
    },
    {
      type: standbyMasterType,
      role: 'standby master',
      source: liveRole('master') ? fromState : '.vibecarbon/state.json ha.standby.masterServerType',
      flagFixable: false,
    },
    {
      type: standbyDbType,
      role: 'standby database',
      source: liveRole('db') ? fromState : '.vibecarbon/state.json ha.standby.dbServerType',
      flagFixable: false,
    },
  ];
  for (const { type, role, source, flagFixable } of guardedTypes) {
    try {
      Provider.assertAmd64ServerType(type, source);
    } catch (err) {
      const suggestion = Provider.armToAmd64Equivalent(type);
      const logLines = [
        firstErrorLine(err),
        flagFixable
          ? `Re-run with an explicit x86 worker type: ` +
            `\`vibecarbon failover ${envName} -server-type ${suggestion}\` ` +
            `(${suggestion} meets or exceeds ${type}'s vCPU and RAM).`
          : `\`-server-type\` cannot unblock this one; it overrides the standby ` +
            `WORKER type only, and the ${role} node already exists on arm64 ` +
            `hardware. Its x86 equivalent is ${suggestion} (meets or exceeds ` +
            `${type}'s vCPU and RAM), but that is a replacement, not a resize.`,
        `Servers cannot be rescaled across architectures, so the permanent fix is to ` +
          `replace this environment's nodes: deploy fresh on x86 types and ` +
          `\`vibecarbon restore\` from a backup. See docs/deploy-${providerIdFor(envConfig)}.md ` +
          `("x86-64 only").`,
      ];
      for (const line of logLines) p.log.error(line);
      throw new AbortProvisioningError(`Failover aborted: ${role} type '${type}' is not amd64.`, {
        cause: err,
        logLines,
      });
    }
  }

  // Resolve the converge seam. Default = the hardened IaC converge bound with
  // this env's provider/token/creds (above), reused for BOTH the up and the
  // revert (s3Creds threaded in → convergeClusterInfra never re-prompts).
  // Tests inject deps.converge (and skip all cred resolution / real Pulumi).
  let converge = deps.converge;
  if (!converge) converge = await makeDefaultConverge(creds);

  const convergeArgs = (overrides, { planOnReadState = false } = {}) => ({
    projectConfig,
    envConfig,
    clusterEnv: standbyStack,
    clusterRegion,
    environment: envName,
    isHA: true,
    // DR-flavored abort wording (the converge module defaults to 'scale'),
    // which a stalled resize's stop also names, with this rerun line.
    action: 'failover',
    rerunCommand,
    side: 'standby',
    // The backstop: the preview refuses any plan that still resizes a server
    // the standby holds, before the up (ServerResizeRefusedError).
    keepServerTypes: true,
    // The drain and the up: the up skips its own refresh and plans from the
    // state the size read refreshed, as the preview did. Never the revert,
    // whose up follows a failed one and must refresh past what it left.
    ...(planOnReadState && stateRefreshed && { stateRefreshed: true }),
    // Pin the sizes the standby runs on both the up and the revert (see
    // kept above), the workers' too. The per-call overrides (minWorkers) win
    // when spread last.
    overrides: {
      ...(standbyMasterType ? { masterServerType: standbyMasterType } : {}),
      ...(standbyDbType ? { dbServerType: standbyDbType } : {}),
      workerServerType: serverType,
      ...overrides,
    },
    label: standbyStack,
  });

  // A worker Node a failed attempt left behind (its machine deleted, the Node
  // still registered) holds its name, and worker names repeat: k3s refuses a
  // new machine that registers under a name with another's node password, so
  // a re-run's worker could never join. Only NotReady ones: a re-run after a
  // failover that got past this step finds its workers live and Ready.
  await reapStaleStandbyWorkers(servers.standby.ip, sshKeyPathFor(envName), {
    onlyNotReady: true,
    deps,
  });

  // Whether the drain below removed the standby's workers: then a refusal
  // that follows did change something, and says so.
  let drained = false;
  try {
    // Workers already up on another size than this failover's: removed
    // first, by a converge to 0 workers (deletes, never a resize), then
    // every worker comes up on one size. Their Nodes go with them, or the
    // new workers, which reuse their names, could not join.
    if (kept.drain.length > 0) {
      await converge(convergeArgs({ minWorkers: 0 }, { planOnReadState: true }));
      drained = true;
      await reapStaleStandbyWorkers(servers.standby.ip, sshKeyPathFor(envName), { deps });
    }
    const up = await converge(convergeArgs({ minWorkers: count }, { planOnReadState: true }));

    // Gate on the freshly-provisioned workers registering Ready before the
    // caller scales the app tier onto them. One that never does is named,
    // with what the provider says about it, before the revert deletes it.
    const Provider = providerFor(envConfig);
    await waitForWorkersReady(servers.standby.ip, sshKeyPathFor(envName), count, {
      deps,
      workerIps: up?.outputs?.workerIps,
      describeServers:
        creds && !deps.converge
          ? (nodes) =>
              describeServersForLog({
                provider: new Provider(resolveProviderToken(providerIdFor(envConfig))),
                Provider,
                nodes,
              })
          : undefined,
      // A worker that never registered, probed from the standby's k3s server
      // (node-join-probe.js), over the same ssh as the worker wait's kubectl.
      // One whose private address answered port 22 is then read from the
      // inside through that server (node-join-read.js), with the standby
      // stack's k3s token redacted from whatever it prints.
      probeFromCluster: !deps.converge
        ? clusterProbe({
            providerName: Provider.NAME,
            run: (script, { timeoutMs }) =>
              sshRun(servers.standby.ip, sshKeyPathFor(envName), ['sh', '-s'], {
                input: script,
                timeout: timeoutMs,
                transportRetry: false,
              }),
            readNode: nodeRead({
              run: nodeReadOverSsh({
                sshKeyPath: sshKeyPathFor(envName),
                hostKeyOpts: buildHostKeyOpts(sshKeyPathFor(envName)),
                masterIp: servers.standby.ip,
              }),
              secrets: [up?.outputs?.k3sToken],
            }),
          })
        : undefined,
    });

    // Best-effort image pre-pull on the standby nodes, overlapping Task 10's
    // app scale-up. Never awaited into the failover critical path; every
    // failure degrades to kubelet on-demand pulls. Skipped when deps.converge
    // is injected (unit tests) — there are no real nodes to reach.
    if (!deps.converge) {
      try {
        prePullStandbyImages({
          servers,
          envName,
          workerIps: up?.outputs?.workerIps,
        }).catch(() => {});
      } catch {
        /* fire-and-forget — a synchronous setup slip must not sink provisioning */
      }
    }

    return {
      provisioned: true,
      ...(kept.live && {
        sizes: {
          ...(standbyMasterType && { master: standbyMasterType }),
          ...(standbyDbType && { db: standbyDbType }),
          worker: serverType,
        },
      }),
      ...(kept.asked && { askedWorker: kept.asked }),
    };
  } catch (err) {
    // The preview planned to resize a server the standby holds, and the
    // converge stopped before its up (keepServerTypes): a guard that should
    // never fire, since every size comes from the state the preview plans
    // on. Nothing changed by that converge, so nothing to revert. Say what it
    // would have resized, that it is a bug, and the way on.
    if (err?.name === 'ServerResizeRefusedError') {
      const logLines = resizeRefusalLines(err.resizes ?? [], { drained });
      throw new AbortProvisioningError(`Failover aborted: ${logLines[0]}`, {
        cause: err,
        logLines,
        hint: resizeGuardHint(rerunCommand ?? `vibecarbon failover ${envName}`, { drained }),
      });
    }
    // The converge stopped before it opened the standby stack: its k3s token
    // probe couldn't read the stack (R22), or the standby's program refused to
    // build from the project's config (ConvergeBuildError). Nothing to revert,
    // and a revert would probe or build the same way again and report
    // leftovers never made. By name: this module takes no top-level
    // iac/index.js or converge-cluster.js import. The lines the failover
    // prints under its own "Failover aborted" line carry only the converge's
    // reason, so the run says it once.
    if (err?.name === 'K3sTokenProbeError' || err?.name === 'ConvergeBuildError') {
      throw new AbortProvisioningError(
        `Failover aborted, the primary is untouched. ${err.message}`,
        { cause: err, logLines: [err.message] },
      );
    }
    // The provider stalled a resize of a standby server and the watch stopped
    // the up (lib/iac/resize-stall.js). No revert: it would reach the stuck
    // server through the same stack again (a db or master's resize planned
    // once more, a worker's delete in the middle of one), and the rerun the
    // hint names wants the workers this run made. By name, as above.
    if (err?.name === 'ResizeStallError') {
      throw new AbortProvisioningError(`Failover aborted: ${err.message}`, {
        cause: err,
        logLines: await standbyStallLines({
          err,
          envName,
          envConfig,
          projectConfig,
          standbyStack,
          count,
          creds,
          deps,
        }),
        hint: err.hint,
      });
    }
    // Generic abort: a provisioning failure converges the standby back to 0
    // workers (this run never touched the primary), then aborts. A resume
    // over the workers it kept goes back to those instead, below.
    const cause = firstErrorLine(err);
    // A worker that never joined: each further one is a line of its own.
    if (err?.name === 'NodesNeverJoinedError') {
      for (const line of err.message.split('\n').slice(1)) p.log.error(line);
    }
    // A resume that kept the workers it found: the promoted app may run on
    // them, so no converge to 0 takes them away, and the rerun that finishes
    // the failover keeps them again (keptStandbySizes). One that added none
    // changes nothing here.
    const keepFound = resuming && kept.drain.length === 0 && keptWorkers > 0;
    if (keepFound && count <= keptWorkers) {
      const kept0 =
        `Provisioning failed (${cause}). The standby keeps its workers rather than going back ` +
        'to 0, since the promoted app may run on them, and the rerun that finishes this ' +
        'failover uses them.';
      p.log.warn(kept0);
      throw new AbortProvisioningError(
        `Failover aborted: standby worker provisioning failed (${cause}).`,
        { cause: err, logLines: [kept0] },
      );
    }
    // One that added workers goes back to the ones it found, never below.
    // An added worker may be a fresh server the provider calls running that
    // never answers: kept, every rerun would keep it and wait on it again,
    // with no way past it, since -server-type does not apply over workers
    // that all run one size. Workers are worker-1..N in every k8s program,
    // so this converge deletes only the ones this run added. A Node one of
    // them registered goes NotReady with its machine, and the rerun's reap
    // (onlyNotReady, above) removes it; the kept ones' Nodes stay.
    const revertTo = keepFound ? keptWorkers : 0;
    const revertNotice = keepFound
      ? `Provisioning failed (${cause}). Converging the standby back to the ` +
        `${workers(keptWorkers)} it had before this run.`
      : `Provisioning failed (${cause}). Converging the standby back to 0 workers, ` +
        `the primary is untouched.`;
    p.log.warn(revertNotice);
    const logLines = [revertNotice];

    try {
      await converge(convergeArgs({ minWorkers: revertTo }));
      if (keepFound) {
        const back =
          `Standby back to its ${workers(keptWorkers)}: the converge removed only workers this ` +
          'run added, since one that never joins would hold up every rerun, and kept the ones ' +
          'the promoted app may run on. The rerun that finishes this failover uses them.';
        p.log.info(back);
        logLines.push(back);
      } else {
        // Pulumi just deleted every worker machine, so every worker Node left
        // is stale: remove them, or a re-run's workers could not join.
        await reapStaleStandbyWorkers(servers.standby.ip, sshKeyPathFor(envName), { deps });
        p.log.info('Standby converged back to 0 workers; no leftover capacity.');
      }
    } catch (revertErr) {
      // Revert ALSO failed — capacity may be stranded. Report the stack + the
      // exact commands to finish the cleanup. Best-effort state summary (real
      // path only; creds is null when a test injects deps.converge).
      // The revert's own preview refusing a resize (the guard above) is
      // named in its own words, the servers it spared on lines of their own.
      const refused = revertErr?.name === 'ServerResizeRefusedError';
      const revCause = refused
        ? `its preview would have resized a server, and ${NEVER_RESIZES_WHY}; this is a bug in vibecarbon, please report it with this log`
        : firstErrorLine(revertErr);
      const summary = creds
        ? await summarizeStandbyStack({
            envConfig,
            standbyStack,
            creds,
            projectName: projectConfig.projectName,
          })
        : [];
      // A resume's standby is already promoted: its rerun finishes the
      // failover, -server-type does not apply over workers that all run one
      // size (keptStandbySizes), and destroy would take the promoted side.
      const leftover = [
        `Revert to ${workers(revertTo)} FAILED (${revCause}).`,
        ...(refused ? resizeRefusalLines(revertErr.resizes ?? []).slice(1) : []),
        ...summary,
        resuming
          ? `Leftover workers may exist in stack ${standbyStack}; re-run ` +
            `\`vibecarbon failover ${envName}\` to finish the failover.`
          : `Leftover workers may exist in stack ${standbyStack}; re-run ` +
            `\`vibecarbon failover ${envName}\` (optionally with \`-server-type <id>\`) ` +
            `or \`vibecarbon destroy ${envName}\` to clean up.`,
      ];
      for (const line of leftover) p.log.error(line);
      logLines.push(...leftover);
    }

    throw new AbortProvisioningError(
      `Failover aborted: standby worker provisioning failed (${cause}).`,
      { cause: err, logLines },
    );
  }
}

/**
 * How many workers the standby stack's state holds, or null with no
 * credentials to read it (a test that injects the converge).
 * @param {{ envConfig: object, standbyStack: string, creds: any, projectName: string }} args
 * @returns {Promise<number|null>}
 */
async function countStandbyWorkers({ envConfig, standbyStack, creds, projectName }) {
  if (!creds) return null;
  const { countStackServers } = await import('./lib/iac/index.js');
  return countStackServers(standbyStack, 'worker', {
    provider: providerIdFor(envConfig),
    providerToken: creds.apiToken,
    s3Config: buildStateS3Config(envConfig, creds.s3Creds),
    projectName,
  });
}

/**
 * Each server the standby stack's state holds, with its role and size, after
 * the refresh an up runs first (lib/iac/index.js readStackServerSizes), or
 * null with no credentials to read it (a test that injects the converge). A
 * reserved IP the refresh takes out of the state goes onto the env's record,
 * as the converge's own surgery does (k8s/retired-reserved-ip.js).
 * `refreshed` says whether that refresh finished (a failed one is logged).
 * @param {{ envName: string, envConfig: object, standbyStack: string, creds: any, projectName: string }} args
 * @returns {Promise<{ servers: Array<{ name: string, role: string|null, type: string|null }>, refreshed: boolean }|null>}
 */
async function readStandbyServerSizes({ envName, envConfig, standbyStack, creds, projectName }) {
  if (!creds) return null;
  const { readStackServerSizes } = await import('./lib/iac/index.js');
  const { recordRetiredReservedIps } = await import('./lib/deploy/k8s/retired-reserved-ip.js');
  return readStackServerSizes(standbyStack, {
    provider: providerIdFor(envConfig),
    providerToken: creds.apiToken,
    s3Config: buildStateS3Config(envConfig, creds.s3Creds),
    projectName,
    recordRetiredAddresses: (addresses) =>
      recordRetiredReservedIps({ environment: envName, stackName: standbyStack, addresses }),
  });
}

/**
 * What a failover stopped by a stalled resize says about the standby it left:
 * how many workers it has running (read from the standby stack's state, since
 * the stopped up may have made fewer than it asked for), why they stay, and
 * how to take the standby back to 0 workers if the operator calls the
 * failover off.
 *
 * That way is a deploy (standDownLines), which converges each cluster to its
 * role, a standby to 0 workers. Its ledger would skip the standby's infra
 * step, though: the step's inputs (0 workers) are what they were, while the
 * failover changed what it produced. So the step is forgotten here, and the
 * next deploy runs the standby's up (StateTracker.invalidateStep says when
 * to).
 *
 * @param {object} args
 * @param {Error & { resizeStall?: { providerName?: string } }} args.err - the ResizeStallError
 * @param {string} args.envName
 * @param {object} args.envConfig
 * @param {{ projectName: string }} args.projectConfig
 * @param {string} args.standbyStack
 * @param {number} args.count - the workers the failover asked for
 * @param {any} args.creds - null when a test injects the converge
 * @param {{ countStandbyWorkers?: () => Promise<number|null>, standbyLedger?: { invalidateStep: (step: string) => void } }} args.deps
 * @returns {Promise<string[]>}
 */
async function standbyStallLines({
  err,
  envName,
  envConfig,
  projectConfig,
  standbyStack,
  count,
  creds,
  deps,
}) {
  // A ledger that cannot be written leaves the deploy skipping the step, so
  // the line that names the deploy is left out.
  let deployReconciles = true;
  try {
    (
      deps.standbyLedger ?? new StateTracker(projectConfig.projectName, standbyStack)
    ).invalidateStep('k3s-infra');
  } catch {
    deployReconciles = false;
  }
  const readCount =
    deps.countStandbyWorkers ??
    (() =>
      countStandbyWorkers({
        envConfig,
        standbyStack,
        creds,
        projectName: projectConfig.projectName,
      }));
  const left = await readCount().catch(() => null);
  if (left === 0) {
    return [err.message, 'The standby has no workers running, so it holds nothing to take back.'];
  }
  const providerName = err.resizeStall?.providerName ?? providerFor(envConfig).NAME;
  const workers = (n) => `${n} worker${n === 1 ? '' : 's'}`;
  const one = left === 1;
  const held =
    left == null
      ? `This failover asked for ${workers(count)} on the standby, and how many it made before the ` +
        'stop could not be read. Whatever it made is left running,'
      : `The standby has ${workers(left)} running, left as ${one ? 'it is' : 'they are'}`;
  return [
    err.message,
    `${held} rather than taken back to 0: that converge would reach the stuck server again, ` +
      `and the rerun uses ${one ? 'it' : 'them'}. ${providerName} bills each worker until it is removed.`,
    ...(deployReconciles ? standDownLines({ envName, envConfig, providerName }) : []),
  ];
}

/**
 * How to call off a failover a stalled resize stopped, and take the standby
 * back to 0 workers: a deploy, which converges each cluster to its role. A
 * deploy refuses while the failover's journal is set (failover-guard.js
 * assertNoFailoverInFlight), as it is when this run resumed an earlier one,
 * so then `failover -abort` comes first, as that refusal names it.
 * @param {{ envName: string, envConfig: object, providerName: string }} args
 * @returns {string[]}
 */
function standDownLines({ envName, envConfig, providerName }) {
  const wait = `wait until ${providerName} has finished or reverted the resize`;
  // Any deploy before then runs the standby's up, which asks for the same
  // resize again and may stop on it again.
  const early = `Any deploy before ${providerName} has finished or reverted the resize asks it for the same resize again, and may stop on it again.`;
  if (!envConfig?.ha?.failoverInFlight) {
    return [
      `To call the failover off instead, ${wait}, then run a deploy, which converges each ` +
        `cluster to its role and so takes the standby back to 0 workers: vibecarbon deploy ${envName}`,
      early,
    ];
  }
  return [
    "This failover's journal is set, from an earlier run of it, so a deploy refuses until the " +
      `failover is finished or called off. To call it off instead, ${wait}, then run: ` +
      `vibecarbon failover ${envName} -abort`,
    'After that, a deploy converges each cluster to its role and so takes the standby back to ' +
      `0 workers: vibecarbon deploy ${envName}`,
    early,
  ];
}

/**
 * Delete the standby's worker Node objects whose machines are gone, so a new
 * worker of the same name can join. k3s keeps a node password per node name
 * (kube-system/<name>.node-password.k3s) and refuses a machine that registers
 * under that name with another password; deleting the Node deletes its
 * password. Worker names repeat on every provider (`<cluster>-worker-1`, and
 * on Linode the same cut label every time), so one worker Node left by a
 * failed failover blocked every re-run's worker from joining.
 *
 * With onlyNotReady, a Ready worker is kept. Best effort: a failure is a
 * warning, and the Ready wait then reports what happened.
 *
 * @param {string} masterIp
 * @param {string} sshKeyPath
 * @param {{ onlyNotReady?: boolean, deps?: { kubectl?: Function } }} [opts]
 * @returns {Promise<string[]>} the Node names deleted
 */
export async function reapStaleStandbyWorkers(
  masterIp,
  sshKeyPath,
  { onlyNotReady = false, deps = {} } = {},
) {
  const kubectl = deps.kubectl ?? ((argv) => sshKubectl(masterIp, sshKeyPath, argv));
  try {
    const out = await kubectl(['get', 'nodes', '-l', WORKER_NODE_SELECTOR, '--no-headers']);
    const stale = String(out ?? '')
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter(([name]) => name)
      .filter(([, status = '']) => !onlyNotReady || !status.split(',').includes('Ready'))
      .map(([name]) => name);
    if (stale.length === 0) return [];
    await kubectl(['delete', 'node', ...stale, '--ignore-not-found']);
    p.log.info(`Removed ${stale.length} stale standby worker node(s): ${stale.join(', ')}`);
    return stale;
  } catch (err) {
    p.log.warn(
      `Could not remove stale standby worker nodes (${firstErrorLine(err)}); a new ` +
        'worker that reuses one of their names cannot join until it is deleted ' +
        '(kubectl delete node <name>).',
    );
    return [];
  }
}

/**
 * Wait until the standby's `count` new workers have registered and are Ready,
 * or throw NodesNeverJoinedError naming each one that has not once the budget
 * has passed (awaitNodesJoined, k8s/node-join.js): by its address when the
 * converge's outputs list `workerIps`, otherwise any `count` nodes picked by
 * label (isWorkerNode, k8s/node-roles.js), never by name: Linode cuts a long
 * instance label, so a worker's name need not say worker. With
 * `describeServers`, the provider's view of each missing one goes into the
 * failure first, and with `probeFromCluster`, what the standby's k3s server
 * sees of each one that never registered (node-join-probe.js). Returns the
 * number of workers it waited for.
 *
 * deps.kubectl (argv) => stdout and deps.sleep (ms) => Promise are injected by
 * tests so no SSH runs and no real 10s waits elapse.
 *
 * @param {string} masterIp
 * @param {string} sshKeyPath
 * @param {number} count
 * @param {{
 *   budgetMs?: number,
 *   workerIps?: string[],
 *   describeServers?: Parameters<typeof awaitNodesJoined>[0]['describeServers'],
 *   probeFromCluster?: Parameters<typeof awaitNodesJoined>[0]['probeFromCluster'],
 *   deps?: { kubectl?: Function, sleep?: Function },
 * }} [opts]
 * @returns {Promise<number>}
 */
export async function waitForWorkersReady(
  masterIp,
  sshKeyPath,
  count,
  { budgetMs = NODE_JOIN_BUDGET_MS, workerIps, describeServers, probeFromCluster, deps = {} } = {},
) {
  const kubectl = deps.kubectl ?? ((argv) => sshKubectl(masterIp, sshKeyPath, argv));
  const ips = Array.isArray(workerIps) && workerIps.length === count ? workerIps : null;
  const expected = Array.from({ length: count }, (_, i) => ({
    role: /** @type {const} */ ('worker'),
    ...(ips && { ip: ips[i] }),
  }));
  await awaitNodesJoined({
    expected,
    readNodes: async () => String((await kubectl(['get', 'nodes', '-o', 'json'])) ?? ''),
    deadline: Date.now() + budgetMs,
    budgetS: Math.round(budgetMs / 1000),
    since: 'the converge created its server',
    // No warnNotReady: the failover scales the app onto these workers, so a
    // NotReady one fails it like one that never registered.
    describeServers,
    probeFromCluster,
    pollMs: NODE_JOIN_POLL_MS,
    ...(deps.sleep && { sleep: deps.sleep }),
  });
  return count;
}

// ============================================================================
// FAILOVER: HA (shared core; per-DNS-provider strategy)
// ============================================================================

/**
 * Per-DNS-provider strategy for the k8s HA failover, derived from the
 * DNS_PROVIDERS registry. The promote / scale / health / readiness core
 * (failoverHA below) is identical across providers — only the DNS flip
 * differs:
 *   - getAuth: resolve the provider API token (env var → prompt;
 *     prompt-cancel exits 0) and zone id. Absent for manual DNS.
 *   - updateDns: flip apex + wildcard A records to the promoted IP via the
 *     backend's upsertApexAndWildcard (each backend keeps its own wire
 *     details: Cloudflare's proxied:false RCA, Hetzner's ttl:60), returning
 *     what each write's response says the record holds. Absent for manual
 *     DNS: the epilogue prints instructions instead.
 *   - readDns: the A records at a name with their ids (readARecords), which
 *     flipAndVerifyDns reads only for records the write did not name.
 *
 * The token prompt is deliberately NOT the provider's guided-setup module
 * (B2): those show multi-step onboarding guides, verify tokens against the
 * API, and offer persistence — deploy-flow UX that doesn't fit an
 * active-incident failover, where the prompt must stay minimal and fast.
 * Operators who want zero prompts set the row's tokenEnv in the shell or
 * the project's .env.local ahead of time (`vibecarbon configure` →
 * Providers). No compute token is in scope here (failover is DNS-only), so
 * resolveDnsToken resolves env-first — for native DNS that env var IS the
 * compute credential, so it's normally already present.
 */
export function dnsStrategyFor(dnsProvider) {
  const row = DNS_PROVIDERS[dnsProvider];
  return {
    async getAuth(envConfig) {
      let token = resolveDnsToken(dnsProvider, {
        computeProviderId: providerIdFor(envConfig),
        computeToken: undefined,
      });
      if (!token) {
        // A prompt that can never be answered must not "cancel" (exit 0) in
        // the middle of an incident: say what to export and fail.
        assertInteractiveStdin({
          what: `the ${row.name} API token`,
          envVar: row.tokenEnv,
        });
        token = await p.text({
          message: `${row.name} API token:`,
          validate: (v) => (!v ? 'Required' : undefined),
        });
        if (p.isCancel(token)) {
          exitCancelled();
        }
        // In-process coherence (A2): make the freshly-entered token visible
        // to any later env-first resolution in this same failover run.
        process.env[row.tokenEnv] = token;
      }
      return { token, zoneId: envConfig.dns.zoneId };
    },
    async updateDns(auth, domain, ip) {
      const dns = await getDnsProvider(dnsProvider);
      return dns.upsertApexAndWildcard(auth, domain, ip);
    },
    async readDns(auth, name) {
      const dns = await getDnsProvider(dnsProvider);
      return dns.readARecords(auth.token, auth.zoneId, name);
    },
  };
}

/** Manual DNS: no auth, no flip — failoverHA prints the epilogue instead. */
const MANUAL_DNS_STRATEGY = {};

/**
 * The provider's catalog: each type's vCPU and RAM (`Provider.SERVER_TYPES`,
 * the offline one at least) and, when the live one could be read, what each
 * location sells (`Provider._locationTypes`, else null). Best-effort: without
 * it the size report leaves the "does it sell it" check to scale, which makes
 * it again.
 * @param {{ envConfig: object, creds?: { apiToken?: string } | null }} args
 * @returns {Promise<{ specs: Record<string, { vcpu?: number, ram?: number }>, sells: Record<string, Set<string>> | null }>}
 */
async function loadProviderCatalog({ envConfig, creds }) {
  const Provider = providerFor(envConfig);
  if (creds?.apiToken) {
    try {
      await Provider.fetchServerTypes(creds.apiToken);
    } catch {
      /* the offline specs below, and no "does it sell it" check */
    }
  }
  return { specs: Provider.SERVER_TYPES ?? {}, sells: Provider._locationTypes ?? null };
}

/**
 * Print each role the promoted side runs on a smaller server than the old
 * primary did, and the scale line that sizes them up (failover-sizes.js
 * promotedSizeReport). Nothing when none does. The catalog is read only when
 * some role runs another type at all.
 * @param {object} args
 * @param {string} args.envName
 * @param {object} args.envConfig - as it stood before the role swap
 * @param {string|undefined} args.promotedRegion
 * @param {{ master?: string, db?: string, worker?: string }} args.promoted
 * @param {string|null} args.serverTypeOverride - the failover's `-server-type`
 * @param {string|null} [args.askedWorker] - a `-server-type` a resume kept out
 * @param {boolean} [args.askedOnly] - say only that one (DNS did not move)
 * @param {() => Promise<{ specs: Record<string, { vcpu?: number, ram?: number }>, sells: Record<string, Set<string>> | null }>} args.loadCatalog
 */
async function printPromotedSizeReport({
  envName,
  envConfig,
  promotedRegion,
  promoted,
  serverTypeOverride,
  askedWorker = null,
  askedOnly = false,
  loadCatalog,
}) {
  const oldPrimary = oldPrimarySizes(envConfig);
  const differs = ['master', 'db', 'worker'].some(
    (role) =>
      promoted[role] &&
      oldPrimary[role] &&
      promoted[role].toLowerCase() !== oldPrimary[role].toLowerCase(),
  );
  const asked = !!askedWorker && askedWorker.toLowerCase() !== promoted.worker?.toLowerCase();
  if (!asked && (askedOnly || !differs)) return;
  let catalog = null;
  try {
    catalog = await loadCatalog();
  } catch {
    catalog = null;
  }
  const sells = promotedRegion ? catalog?.sells?.[promotedRegion] : undefined;
  const report = promotedSizeReport({
    envName,
    promotedRegion,
    promoted,
    oldPrimary,
    serverTypeOverride,
    askedWorker,
    askedOnly,
    specOf: (type) => catalog?.specs?.[type] ?? null,
    sold: (type) => (sells ? sells.has(type) : null),
  });
  if (!report) return;
  p.log.info(report.heading);
  for (const line of report.roles) p.log.message(`  ${line}`);
  if (report.next) p.log.info(report.next);
  if (report.command) p.log.message(`  ${report.command}`);
}

/**
 * What a failover that stopped at its provisioning step (step 2) says about
 * the primary, and the generic way on, true for each mode it stops in. This
 * run changed nothing on the primary, but an earlier run may have:
 *   - resume: it promoted the standby, and the old primary is out of
 *     service; the rerun finishes, and -server-type would not apply over
 *     the workers it kept (failover-sizes.js keptStandbySizes);
 *   - a journal at entry: it quiesced the primary and journaled a promote
 *     that may still land, so the primary stays quiesced (unquiesce);
 *   - unplanned: the primary did not answer when this run started;
 *   - planned, a first run: the primary is untouched and serving.
 * @param {{ envName: string, mode: string, planned: boolean, journalAtEntry: boolean }} args
 * @returns {{ head: string, hint: string }}
 */
function provisionAbortCopy({ envName, mode, planned, journalAtEntry }) {
  const rerun = `\`vibecarbon failover ${envName}\``;
  const withType = `${rerun} (optionally with \`-server-type <id>\`)`;
  if (mode === 'resume') {
    return {
      head:
        'Failover aborted before it finished: an earlier run of it already promoted the ' +
        'standby, and the old primary is out of service, so the site may be down until this ' +
        'failover finishes.',
      hint: `Resolve the issue and re-run ${rerun} to finish the failover.`,
    };
  }
  const notAnswering = planned ? '' : ', which did not answer from here when it started';
  if (journalAtEntry) {
    return {
      head:
        `Failover aborted before this run changed the primary${notAnswering}. An earlier run ` +
        'of this failover journaled a promote that may still land, so ' +
        `${planned ? 'the primary stays quiesced and ' : ''}the site may be down until this ` +
        'failover finishes or is called off.',
      hint:
        `Resolve the issue and re-run ${withType} to finish it, or call it off with ` +
        `\`vibecarbon failover ${envName} -abort\`.`,
    };
  }
  return {
    head: planned
      ? 'Failover aborted before any change to the primary; it is still serving.'
      : `Failover aborted before any change to the primary${notAnswering}.`,
    hint: `Nothing to clean up on the primary. Resolve the issue and re-run ${withType}.`,
  };
}

/** Exchange the 'primary' and 'standby' roles in a servers[] list; other roles ride along. */
function swapServerRoles(servers) {
  const flip = { primary: 'standby', standby: 'primary' };
  return (servers ?? []).map((sv) => (flip[sv.role] ? { ...sv, role: flip[sv.role] } : sv));
}

/**
 * Persist the post-failover role swap — the SINGLE terminal write that lets a
 * later `vibecarbon deploy` converge the recovered ex-primary to pilot-light
 * (Task 6's role reconciler reads ha.{primary,standby}.stack as the role↔stack
 * map, so this write is what points a redeploy at the right clusters).
 *
 * Swaps ha.primary↔ha.standby WHOLESALE — the objects carry their own stack +
 * region + IP fields, which ride along — and the top-level region↔secondaryRegion.
 * Flags the env `replication: 'degraded'` / `degraded: true`: honest until a
 * reconverge deploy re-establishes streaming from the NEW primary. The worker
 * types swap with the roles: the new primary's is the old standby's
 * `standbyWorkerSpec.serverType`, and `standbyWorkerSpec.serverType` becomes
 * the old primary's (`ha.primary.workerServerType`, else the env's top-level
 * `workerServerType` for a record that predates it), so neither side is handed
 * a type its location may not sell. The top-level master, db and worker
 * types follow too: they take the new primary's recorded types, so the top
 * level always describes the serving primary. scaleUpList is role-agnostic
 * and stays.
 *
 * `masterServerType`, `dbServerType` and `workerServerType` are what the
 * promoted side runs, read from its stack's state by the failover
 * (provisionStandbyCapacity's `sizes`); each wins over the record, so a
 * later deploy or scale builds the new primary from the sizes it runs and
 * plans no resize from a record that was behind them.
 *
 * Patches the FRESH project config under the config lock (never a stale
 * in-memory envConfig — the deploy paths save mid-flight). Exported for tests.
 *
 * @param {string} envName
 * @param {{override?: string, masterServerType?: string, dbServerType?: string, workerServerType?: string}} [options]
 */
export function swapHaRoles(
  envName,
  { override, masterServerType, dbServerType, workerServerType } = {},
) {
  let swapped = false;
  updateProjectConfig((config) => {
    const envConfig = config.environments?.[envName];
    // Nothing structured to swap: leave the file untouched (warned below).
    if (!envConfig?.ha?.primary || !envConfig.ha.standby) return;
    swapped = true;
    const ha = envConfig.ha;
    const primaryWorker = ha.primary.workerServerType || envConfig.workerServerType;
    const standbyWorker = workerServerType || ha.standbyWorkerSpec?.serverType;
    // Swap the role objects wholesale (stack / region / IP fields ride along).
    [ha.primary, ha.standby] = [ha.standby, ha.primary];
    // The worker records follow the roles. The standby's worker record is
    // standbyWorkerSpec alone, so the old primary's moves there.
    delete ha.standby.workerServerType;
    if (standbyWorker) ha.primary.workerServerType = standbyWorker;
    // The promoted side's master and db as they run.
    if (masterServerType) ha.primary.masterServerType = masterServerType;
    if (dbServerType) ha.primary.dbServerType = dbServerType;
    if (primaryWorker && ha.standbyWorkerSpec) {
      ha.standbyWorkerSpec = { ...ha.standbyWorkerSpec, serverType: primaryWorker };
    }
    // The top-level types describe the serving primary, as the top-level
    // region does: the deploy wizard reads them as the primary's, and they
    // are what a destroy keeps (env-identity.js, which drops `ha`), so a
    // rebuild after a destroy must not put the old primary's types in the
    // new primary's location.
    for (const key of ['masterServerType', 'dbServerType', 'workerServerType']) {
      if (ha.primary[key]) envConfig[key] = ha.primary[key];
    }
    // servers[] records the same roles; resolvePrimary refuses a config whose
    // two records disagree. db, worker and master entries carry other roles.
    envConfig.servers = swapServerRoles(envConfig.servers);

    // Swap the top-level regions to match the new primary / standby.
    [envConfig.region, envConfig.secondaryRegion] = [envConfig.secondaryRegion, envConfig.region];
    // failoverRegion tracks the standby's region — keep it consistent.
    ha.failoverRegion = envConfig.secondaryRegion;
    // Honest DR posture until a reconverge deploy re-establishes streaming.
    envConfig.replication = 'degraded';
    envConfig.degraded = true;
    // The failback guard compares this with deployedAt: until a deploy
    // reconverges, the new standby is the old primary and holds no replica.
    envConfig.lastFailover = new Date().toISOString();
    // A failover that skipped the replica proof says so on the record.
    if (override) envConfig.lastFailoverOverride = override;
    else delete envConfig.lastFailoverOverride;
    // R2: the journal is cleared by the same save that persists the swap, so no
    // crash can leave a swapped config that still claims a failover in flight.
    delete ha.failoverInFlight;
    // The retired side's read-only state now belongs to the retired-node
    // handling, not to the interrupted-fence marker.
    delete ha.writeFence;
    // An abort's discardable-standby record names the OLD standby, which is
    // now the primary: it must never outlive the role change (standby-lineage.js).
    delete ha.discardableStandby;
  });
  if (!swapped) {
    // The promotion + DNS flip already happened, so warn rather than throw — a
    // role reconcile just can't be persisted here.
    p.log.warn('Could not persist role swap, ha.primary/standby missing from config');
  }
}

/** How long `-abort` waits for the standby's db pod to be gone after the scale to zero. */
export const ABORT_DB_GONE_TIMEOUT_S = 180;

/**
 * The k8s-HA backend of `vibecarbon failover <env> -abort` (failover-abort.js).
 * The standby's db StatefulSet is scaled to zero and its pod proven gone (the
 * StatefulSet is never applied by Flux, so nothing scales it back); its app
 * tier goes to zero and its wal-g role intent to standby, so a later scale up
 * cannot archive. The old primary gets its write fence lifted, its wal-g role
 * back to primary when a failover's demote got that far (the intent and the
 * live role file, no db restart), then its app tier up.
 *
 * @param {object} args
 * @param {string} args.envName
 * @param {object} args.envConfig
 * @param {object} args.strategy - dnsStrategyFor(...) or MANUAL_DNS_STRATEGY
 * @param {object} [args.deps] test seams
 * @returns {import('./lib/deploy/failover-abort.js').AbortBackend}
 */
export function k8sFailoverAbortBackend({ envName, envConfig, strategy, deps = {} }) {
  const sshKeyPath = deps.sshKeyPath ?? sshKeyPathFor(envName);
  const {
    kubectl = (ip, argv, opts) => sshKubectl(ip, sshKeyPath, argv, opts),
    psql = (ip) => k8sPsqlRunner(ip, sshKeyPath),
    isPrimaryReady = (ip) => isPrimaryPostgresReady(ip, sshKeyPath),
    unfenceWrites = (exec) => unfenceDatabaseWrites({ exec }),
    scale = (ip, list, replicas, label) => scaleDeployments(ip, sshKeyPath, list, replicas, label),
  } = deps;
  const servers = identifyServers(envName, envConfig, {});
  if (!servers?.primary?.ip || !servers?.standby?.ip) {
    throw new FailoverRefusedError(
      `Abort refused: the primary and standby clusters of ${envName} could not be read from ` +
        '.vibecarbon/state.json (ha.primary and ha.standby)',
    );
  }
  const scaleUpList = Array.isArray(envConfig.ha?.scaleUpList) ? envConfig.ha.scaleUpList : [];
  const { primary, standby } = servers;
  const ns = ['-n', 'vibecarbon'];
  const quietly = async (fn) => {
    try {
      await fn();
      return true;
    } catch {
      return false;
    }
  };
  return {
    ips: { primary: primary.floatingIp || primary.ip, standby: standby.ip },
    stopDbHint: `ssh root@${standby.ip} 'kubectl scale statefulset/${DB_STATEFULSET} -n vibecarbon --replicas=0'`,
    readStandbyLineage: async () => {
      try {
        return parseDbLineage(await psql(standby.ip)(DB_LINEAGE_SQL));
      } catch {
        return null;
      }
    },
    unfenceHint: `ssh root@${primary.ip} 'kubectl -n vibecarbon exec ${DB_POD} -- ${UNFENCE_SQL_HINT}'`,
    stopStandbyDb: async () => {
      try {
        await kubectl(standby.ip, [
          ...ns,
          'scale',
          `statefulset/${DB_STATEFULSET}`,
          '--replicas=0',
        ]);
      } catch (err) {
        return { ok: false, reason: firstErrorLine(err) };
      }
      // The wait reports a pod already gone as an error on some kubectl
      // versions, so its verdict is the read that follows, not its exit.
      await quietly(() =>
        kubectl(
          standby.ip,
          [...ns, 'wait', '--for=delete', `pod/${DB_POD}`, `--timeout=${ABORT_DB_GONE_TIMEOUT_S}s`],
          { timeout: (ABORT_DB_GONE_TIMEOUT_S + 30) * 1000 },
        ),
      );
      let left;
      try {
        left = String(
          (await kubectl(standby.ip, [
            ...ns,
            'get',
            'pods',
            '-l',
            DB_POD_SELECTOR,
            '-o',
            'name',
          ])) ?? '',
        ).trim();
      } catch (err) {
        return { ok: false, reason: `its pods could not be listed: ${firstErrorLine(err)}` };
      }
      return left === ''
        ? { ok: true }
        : { ok: false, reason: `${left.split('\n').join(', ')} still exists` };
    },
    disarmStandby: async () => {
      await scale(standby.ip, scaleUpList, 0, 'abort: standby app tier to zero');
      // The slot drop and the live write inside fail quietly (its db pod is
      // gone); the standby intent lands, and the db applies it on any later
      // start, so a scale up cannot archive.
      return quietly(() => demoteK8sWalgRole({ ip: standby.ip, kubectl, warn: () => {} }));
    },
    repointDns: strategy?.updateDns
      ? async () => {
          const auth = strategy.getAuth ? await strategy.getAuth(envConfig) : null;
          const domain = envConfig.domain || envConfig.dns?.domain;
          const ip = primary.floatingIp || primary.ip;
          return flipAndVerifyDns({
            update: () => strategy.updateDns(auth, domain, ip),
            read: (name) => strategy.readDns(auth, name),
            domain,
            ip,
          });
        }
      : null,
    primaryReachable: () => isPrimaryReady(primary.ip),
    unfencePrimary: () => unfenceWrites(psql(primary.ip)),
    writeBackupFence: () =>
      (deps.writeFence ?? writeK8sBackupFence)({
        ip: primary.ip,
        sshKeyPath,
        primaryNode: primary.ip,
      }),
    armPrimary: async () => {
      // Armed already when both the intent and the live role file say primary.
      let intent;
      let live;
      try {
        const cm = JSON.parse(
          await kubectl(primary.ip, [
            ...ns,
            'get',
            `configmap/${DB_ROLE_CONFIGMAP}`,
            '-o',
            'json',
            '--ignore-not-found',
          ]),
        );
        intent = cm?.data?.[DB_ROLE_INTENT_KEY];
      } catch {
        // an empty answer (no ConfigMap) or an unreadable one: write it
      }
      try {
        const out = await kubectl(
          primary.ip,
          dbExecArgv(['sh', '-c', walgRoleReadShell(WALG_ROLE_DIR)]),
          { timeout: POD_EXEC_PROBE_MS },
        );
        live = parseWalgRoleReadBack(out);
      } catch {
        // the db does not answer: the write below says so
      }
      if (intent === 'primary' && live === 'primary') return true;
      return quietly(() =>
        setK8sWalgRole({
          ip: primary.ip,
          kubectl,
          role: 'primary',
          requireLive: true,
          envName,
        }),
      );
    },
    startPrimaryWriters: async () => {
      if (scaleUpList.length === 0) return false;
      await scale(primary.ip, scaleUpList, 'up', 'abort: primary app tier back up');
      return true;
    },
  };
}

/**
 * Arm the wal-g write-guard on the standby this failover is about to promote:
 * the `primary` intent, then the live role file, read back (D2). Called right
 * before the promote, while the standby is still in recovery, where
 * archive_command never runs, so the write is inert until the promote makes
 * it true. Nothing restarts. Throws when the live file does not read
 * `primary`, so the failover aborts before promotion.
 *
 * @param {object} args
 * @param {string} args.standbyIp
 * @param {(ip: string, argv: string[], opts?: object) => Promise<string>} args.kubectl
 * @param {string} [args.envName]
 * @returns {Promise<{intent: true, live: true}>}
 */
export function armPromotedWalgRole({ standbyIp, kubectl, envName }) {
  return setK8sWalgRole({ ip: standbyIp, kubectl, role: 'primary', requireLive: true, envName });
}

/**
 * PROVE the wal-g write-guard is on the cluster this failover just promoted,
 * and demote the old primary. See src/lib/deploy/walg-role.js.
 *
 * The promoted side was armed before the promote (armPromotedWalgRole): the
 * intent and the live role file, no db restart. The backup CronJob
 * `kubectl exec`s into the db pod and reads the same file, so the audit here
 * runs in requirePrimary mode: a promoted cluster still reading `standby`
 * fails it instead of passing as a legitimate skip.
 *
 * Returns rather than throws, for the same reason the compose sibling does: the
 * standby is already promoted, so aborting here would strand it behind un-flipped
 * DNS. The caller finishes the failover and fails the command at the end.
 *
 * Two verdicts, independent by construction (H3): the promoted side's audit
 * and disarming the old primary. The disarm runs in a `finally`, so an audit
 * that fails can never skip it. It used to: an early return left the stale
 * ex-primary on the primary role, and its nightly base backups could become
 * LATEST in the shared prefix if it came back.
 *
 * @param {object} args
 * @param {string} args.promotedIp    the promoted cluster's master (old standby)
 * @param {string} args.oldPrimaryIp  demoted best-effort; may be unreachable
 * @param {string} args.sshKeyPath
 * @param {object} [args.deps] injected seams for unit tests
 * @returns {Promise<{promoted: {ok: boolean, error?: Error}, demoted: {ok: boolean, error?: Error}}>}
 */
export async function restorePromotedWalgRole({ promotedIp, oldPrimaryIp, sshKeyPath, deps = {} }) {
  const {
    kubectl = (ip, argv, opts) => sshKubectl(ip, sshKeyPath, argv, opts),
    audit = assertWalgBackupsWorking,
    log = (msg) => p.log.info(msg),
    warn = (msg) => p.log.warn(msg),
  } = deps;

  const asError = (err) => (err instanceof Error ? err : new Error(String(err)));
  const health = { promoted: { ok: false }, demoted: { ok: false } };
  try {
    // requirePrimary: the ONLY reason this audit is here is to catch a promoted
    // node still reading `standby`, which the deploy-time probe treats as a
    // legitimate skip.
    await audit({
      path: 'k8s',
      context: 'failover',
      probe: async () => {
        const out = await kubectl(
          promotedIp,
          k8sWalgAuditArgv(undefined, { requirePrimary: true }),
          { timeout: WALG_AUDIT_PROBE_TIMEOUT_MS },
        );
        return typeof out === 'string' ? out : '';
      },
    });
    log(
      `[walg-role] promoted cluster ${promotedIp} is archiving (wal-g role primary, audit passed).`,
    );
    health.promoted = { ok: true };
  } catch (err) {
    health.promoted = { ok: false, error: asError(err) };
  } finally {
    // Demote the old primary so the two clusters never write the same canonical
    // WAL prefix at once, WHATEVER the promoted side's verdict. Best-effort by
    // design (an unreachable old primary is the usual reason to fail over).
    // The standby intent is what carries it: a db pod that is down applies it
    // on its next start, so a live write that cannot land is logged, not
    // failed. Nothing restarts. demoteK8sWalgRole also drops the old primary's
    // inactive replication slots, which would otherwise pin WAL there.
    try {
      const r = await demoteK8sWalgRole({ ip: oldPrimaryIp, kubectl, warn });
      log(
        r.live
          ? `[walg-role] old primary ${oldPrimaryIp} demoted to the standby write-guard.`
          : `[walg-role] old primary ${oldPrimaryIp}: standby intent set; its db applies it on ` +
              `its next start (live role file not written: ${r.reason}).`,
      );
      health.demoted = { ok: true };
    } catch (err) {
      const error = asError(err);
      warn(
        `Could not demote the old primary's wal-g write-guard (${oldPrimaryIp}): ${error.message}. ` +
          `If it comes back up it may archive into the same backup prefix as the new primary, ` +
          `\`vibecarbon deploy\` fixes this when it converges the ex-primary to pilot-light. ` +
          slotDropSkippedNote(oldPrimaryIp),
      );
      health.demoted = { ok: false, error };
    }
  }
  return health;
}

/**
 * One line per verdict of restorePromotedWalgRole, for the failure banner and
 * the terminal error, so an operator sees which side needs the fix.
 *
 * @param {{promoted: {ok: boolean, error?: Error}, demoted: {ok: boolean, error?: Error}}} health
 * @returns {string}
 */
export function walgVerdictsDetail(health) {
  const promoted = health.promoted.ok
    ? 'promoted cluster: armed (wal-g role primary, audit passed).'
    : `promoted cluster: write-guard not confirmed, ${health.promoted.error?.message ?? 'unknown failure'}.`;
  const demoted = health.demoted.ok
    ? 'old primary: demoted to the standby wal-g role.'
    : `old primary: NOT demoted, ${health.demoted.error?.message ?? 'unknown failure'}; ` +
      'if it comes back it may archive into the shared backup prefix until a deploy converges it.';
  return `${promoted} ${demoted}`;
}

/**
 * Pilot-light HA failover core (shared across DNS-provider strategies). Order:
 *   1. preflight (verify persisted config + probe standby state backend)
 *  1a. live standby app image check                    (refuse = nothing touched; skipped on resume)
 *  1b. replica proof (failover-guard)                  (refuse = nothing touched)
 *   2. provision standby worker capacity 0→N          (abort = clean exit)
 *   3. quiesce + write-fence the primary               (planned only; unproven = abort)
 *   4. catch-up, re-seed, journal, promote standby     (skipped on resume;
 *                                                       unconfirmed = kept fenced)
 *   5. scale up promoted app tier
 *  5b. restore the saved TLS certificate               (best-effort)
 *   6. readiness gate (rollout-status each + public API probe)
 *  6b. scale down old primary                          (unplanned only, best-effort)
 *   7. DNS flip
 *  7b. promote the ACME issuer                         (after the flip, confirmed or not)
 *   8. TERMINAL persist of the role swap
 *
 * All step seams default to the real implementations and are overridable via
 * `deps` for unit tests (the closure-injection pattern) so no ssh / iac / config
 * write runs under test.
 */
export async function failoverHA(
  envName,
  envConfig,
  projectConfig,
  parsed,
  tracker,
  strategy,
  deps = {},
) {
  const {
    identify = identifyServers,
    getKeyPath = sshKeyPathFor,
    keyExists = existsSync,
    preflight = preflightPilotFailover,
    // Dynamic: failover.js imports no k8s deploy module statically (R6a).
    assertStandbyImage = async (srv, key) =>
      (await import('./lib/deploy/k8s/ha/image-copy.js')).assertStandbyHasAppImage({
        standbyIp: srv.standby.ip,
        sshKeyPath: key,
      }),
    provision = provisionStandbyCapacity,
    isPrimaryReady = isPrimaryPostgresReady,
    readStandbyState = (srv, key) => readReplicaState({ exec: k8sPsqlRunner(srv.standby.ip, key) }),
    readPrimaryState = (srv, key) => readReplicaState({ exec: k8sPsqlRunner(srv.primary.ip, key) }),
    scale = scaleDeployments,
    psql = k8sPsqlRunner,
    isStreaming = isStandbyStreaming,
    confirmQuiesced = waitForAppTierGone,
    fenceWrites = (exec) => fenceDatabaseWrites({ exec }),
    unfenceWrites = (exec) => unfenceDatabaseWrites({ exec }),
    assertUnfenced = (exec) => assertStandbyNotWriteFenced({ exec }),
    writeMarker = writeWriteFenceMarker,
    clearMarker = clearWriteFenceMarker,
    liftStranded = liftStrandedWriteFence,
    catchUp = (srv, key) =>
      waitForStandbyCaughtUp({
        primaryExec: psql(srv.primary.ip, key),
        standbyExec: psql(srv.standby.ip, key),
        isStreaming: () => isStreaming(srv.standby.ip, key),
      }),
    reseed = reseedStandbyOrAbort,
    // STEP 1's D1 check: the live-pod guard on the standby db.
    assertReseedCapable: assertReseedCapableDep,
    writeJournal = writeFailoverJournal,
    clearJournal = clearFailoverJournal,
    promote = (srv, key) => promoteStandbyDatabase(srv.standby.ip, key),
    confirmUnproven = confirmUnprovenFailover,
    // kubectl on a cluster's master, sshKubectl-shaped: the wal-g role seams.
    kubectl: kubectlDep,
    armWalgRole = armPromotedWalgRole,
    restoreWalgRole = restorePromotedWalgRole,
    gate = gatePromotedApiReadiness,
    swapRoles = swapHaRoles,
    restoreTls = restorePromotedTls,
    promoteIssuer = promoteAcmeIssuer,
    tlsSnapshotInputs = k8sTlsSnapshotInputs,
    addonRollouts = checkPromotedAddonRollouts,
    writeFence = (srv, key) =>
      writeK8sBackupFence({ ip: srv.standby.ip, sshKeyPath: key, primaryNode: srv.standby.ip }),
    recordFence = recordBackupFence,
    reconcileRetired = () =>
      reconcileRetiredFence({
        environment: envName,
        envConfig: loadProjectConfig()?.environments?.[envName],
        projectConfig,
        tier: 'k8s-ha',
      }),
    pushBaseBackup = pushBaseBackupAfterPromote,
    // The provider's catalog, for the size report's specs and its "does it
    // sell it" check.
    loadSizeCatalog = loadProviderCatalog,
  } = deps;

  const servers = identify(envName, envConfig, projectConfig);
  if (!servers) {
    p.log.error('Could not identify primary and standby servers');
    p.log.info('Ensure HA deployment was set up with vibecarbon deploy');
    process.exit(1);
  }

  const sshKeyPath = getKeyPath(envName);
  if (!keyExists(sshKeyPath)) {
    p.log.error(`SSH key not found: ${sshKeyPath}`);
    process.exit(1);
  }
  const kubectl = kubectlDep ?? ((ip, argv, opts) => sshKubectl(ip, sshKeyPath, argv, opts));
  const assertReseedCapable =
    assertReseedCapableDep ??
    ((srv, env) =>
      assertLiveDbGuardSupportsReseed((argv, opts) => kubectl(srv.standby.ip, argv, opts), {
        envName: env,
      }));

  const auth = strategy.getAuth ? await strategy.getAuth(envConfig) : null;
  const domain = envConfig.domain || envConfig.dns?.domain;
  const standbyFloatingIp = servers.standby.floatingIp || servers.standby.ip;

  // Display current state
  p.log.info(c.bold('Current HA state:'));
  p.log.message(
    `  ${c.dim(`Primary (${servers.primary.region})`.padEnd(22))} ${servers.primary.floatingIp || servers.primary.ip}`,
  );
  p.log.message(
    `  ${c.dim(`Standby (${servers.standby.region})`.padEnd(22))} ${standbyFloatingIp}`,
  );

  // Pilot-light failover plan (the standby cluster is cold: worker floor 0, app
  // tier scaled to 0 until we promote).
  p.log.info(c.bold('This will (pilot-light failover):'));
  p.log.message('  1. Provision standby worker capacity (0 → N nodes)');
  p.log.message('  2. Quiesce the primary app tier (planned failover: brief write outage)');
  p.log.message('  3. Re-seed + promote the standby database');
  p.log.message('  4. Scale up the promoted app tier');
  p.log.message('  5. Wait for the promoted API to serve (rollout + health/auth)');
  p.log.message(
    strategy.updateDns
      ? `  6. Update DNS A record → ${standbyFloatingIp}`
      : '  6. Print DNS update instructions for you to complete',
  );
  p.log.message('  7. Persist the role swap (standby becomes primary)');

  // Dry run stops here
  if (parsed.dryRun) {
    p.log.info(c.dim('Dry run: no changes made'));
    return;
  }

  // Confirmation
  if (!parsed.yes) {
    const confirm = await p.confirm({
      message: `Execute failover for ${c.bold(envName)}?`,
    });
    // Ctrl-C/ESC and an explicit "no" are different answers: one is an
    // interrupt, the other a considered refusal. Both stop the run.
    if (p.isCancel(confirm)) {
      exitCancelled();
    }
    if (!confirm) {
      exitDeclined();
    }
  }

  const s = tracker.spinner();

  // STEP 1 — Preflight: verify the persisted pilot-light config + probe the
  // standby state backend BEFORE mutating anything. Resolves the converge creds
  // ONCE and returns them (threaded into provisioning below so an operator
  // without a creds file is prompted at most once). Exits 1 on either blocker.
  const { workerSpec, scaleUpList, creds, standbyOutputs } = await preflight(envName, envConfig);

  // The promote arms the standby's wal-g role in its live role file (D2), which
  // only a db pod that mounts the role directory can take: an exec write into
  // one from before the mount lands in its container overlay and reads back
  // as a false success. Refuse that cluster here, before anything changes
  // (C18). A pod that cannot be read is left to the replica proof below. A
  // resumed failover already promoted, so it is let finish: its audit reports
  // the role.
  if (!envConfig?.ha?.failoverInFlight) {
    let pod = null;
    try {
      pod = await kubectl(
        servers.standby.ip,
        ['-n', 'vibecarbon', 'get', 'pod', DB_POD, '-o', 'json'],
        { timeout: 30_000 },
      );
    } catch {
      // unreadable: the replica proof names the standby's state
    }
    if (pod != null && !podMountsWalgRoleDir(pod)) {
      throw new FailoverRefusedError(
        `Failover refused: the standby cluster's db predates the live wal-g role (no ` +
          `${WALG_ROLE_DIR} mount on ${DB_POD}); run \`vibecarbon deploy ${envName}\` once ` +
          `(one db restart), then retry. ${FAILOVER_NOT_STARTED}`,
      );
    }
    // D1: a reseed here is in place, behind db-guard.sh in the RUNNING
    // standby db pod. A pod from before it refuses now, before the replica
    // proof, provisioning or quiesce, even when the standby streams (the
    // reseed would be skipped, but D2's arm needs the same template). Only
    // the pre-release refusal stops here: an unreadable pod or a guard that
    // fails for another reason is left to the replica proof and to the
    // reseed's own guard.
    try {
      await assertReseedCapable(servers, envName);
    } catch (err) {
      if (err instanceof DbGuardMissingError) {
        throw new FailoverRefusedError(`Failover refused: ${err.message}. ${FAILOVER_NOT_STARTED}`);
      }
      p.log.warn(
        `Could not confirm the standby takes an in-place reseed (${err instanceof Error ? err.message : String(err)}); ` +
          'the replica proof decides next, and a reseed checks again before it acts.',
      );
    }
  }

  // Freshness refresh: prefer the LIVE stack output over the persisted
  // deploy-time snapshot for the standby database node's private IP — the
  // re-seed dials it, and on DO it is DHCP-assigned (a droplet replacement
  // hands out a new one, silently rotting the persisted value). Hetzner pins
  // it statically, so fresh === persisted there and this is a no-op.
  const freshDbPrivateIp = standbyOutputs?.dbPrivateIp;
  if (freshDbPrivateIp) {
    if (servers.standby.dbPrivateIp && servers.standby.dbPrivateIp !== freshDbPrivateIp) {
      p.log.warn(
        `Standby database private IP moved since deploy ` +
          `(${servers.standby.dbPrivateIp} → ${freshDbPrivateIp}); ` +
          `using the live stack output.`,
      );
    }
    servers.standby.dbPrivateIp = freshDbPrivateIp;
  }

  // Whether the old primary answers: planned (a switchover) or unplanned.
  const planned = await isPrimaryReady(servers.primary.ip, sshKeyPath);

  // STEP 1a — the standby's registry must hold the image its app Deployment
  // names, or the promoted standby serves nothing. Read live, before the first
  // write (liftStranded), and ruled like the recorded standby-image-missing
  // cause: planned refuses (a deploy copies it), unplanned needs
  // -force-unproven. A resumed failover already promoted, so it is let finish
  // (R6); its readiness gate reports a missing image.
  // `present` (an external image included) overrides a recorded
  // standby-image-missing; `ruled` means the rule below already spoke.
  let standbyImageLive;
  if (!envConfig?.ha?.failoverInFlight) {
    let gap = null;
    try {
      await assertStandbyImage(servers, sshKeyPath);
      standbyImageLive = 'present';
    } catch (err) {
      gap = liveStandbyImageGap(err);
    }
    if (gap) {
      try {
        assertStandbyImageRule({
          ...gap,
          environment: envName,
          planned,
          forceUnproven: !!parsed.forceUnproven,
        });
      } catch (err) {
        p.log.error(err.message);
        process.exit(1);
      }
      standbyImageLive = 'ruled';
    }
  }

  // STEP 1b — Positive replica proof (R1), before any cloud change, quiesce or
  // kubectl write. Reads the standby's recovery flag, system identifier and
  // walreceiver, plus the primary's identifier when it answers (planned mode).
  // A refusal throws FailoverRefusedError naming the reason and the deploy that
  // fixes it; `resume` means a previous run of THIS failover (its journal) already
  // promoted the standby, so reseed and promote are skipped.
  const primaryPsql = psql(servers.primary.ip, sshKeyPath);
  // A planned run that died between its database fence and its journal left
  // the primary read-only with nothing promoted: lift it first (a journal
  // means the promote may have started, and the journal flow owns it).
  if (planned) {
    await liftStranded({
      environment: envName,
      envConfig,
      rolePrimary: { ip: servers.primary.ip },
      exec: primaryPsql,
      log: (line) => p.log.info(line),
    });
  } else if (envConfig?.ha?.writeFence && !envConfig?.ha?.failoverInFlight) {
    p.log.warn(
      'an interrupted failover left a write fence on the primary, which does not answer; ' +
        'the next deploy or failover that reaches it lifts it',
    );
  }
  const standbyState = await readStandbyState(servers, sshKeyPath);
  // R8: "unreachable from here" is not "dead". A standby still streaming fresh
  // WAL from the primary proves it alive behind a partition; refuse unless the
  // operator passed -force-unplanned.
  assertFailoverClassified(classifyFailover({ primaryReachable: planned, standbyState }), parsed);
  const primaryState = planned ? await readPrimaryState(servers, sshKeyPath) : null;
  // Whether an earlier run left a journal: only without one can a promote this
  // run never sent prove that nothing will promote the standby.
  const journalAtEntry = !!envConfig?.ha?.failoverInFlight;
  const { mode, unproven } = assertFailoverPreconditions({
    envConfig,
    environment: envName,
    standbyState,
    tier: 'k8s-ha',
    planned,
    primaryState,
    forceUnproven: !!parsed.forceUnproven,
    allowDegraded: !!parsed.allowDegraded,
    standbyImageLive,
  });
  if (unproven) {
    // The operator asked to skip the identifier proof on a dead primary. Say the
    // risk once, and make them type the env name (or pass -y) before anything moves.
    p.log.warn(UNPROVEN_RISK_LINE);
    await confirmUnproven(envName, parsed);
  }
  if (mode === 'resume') {
    p.log.info(
      'Standby already promoted by an unfinished run of this failover (journal set), ' +
        'resuming after the promote',
    );
  }

  // STEP 2 — Provision standby worker capacity (0→N). The ONLY step that adds
  // cloud capacity, and it runs FIRST: on ANY failure here (an
  // AbortProvisioningError OR a pre-converge cred-resolution throw) the
  // primary is untouched by this run. Clean abort — replay the abort's
  // logLines, say what state the primary is in for this mode
  // (provisionAbortCopy), exit 1.
  /** @type {{ sizes?: { master?: string, db?: string, worker?: string }, askedWorker?: string } | undefined} */
  let provisioned;
  try {
    provisioned = await provision({
      envName,
      envConfig,
      projectConfig,
      servers,
      workerSpec,
      serverTypeOverride: parsed.serverType,
      rerunCommand: failoverRerunCommand(envName, parsed),
      // Already promoted: the workers an unfinished run brought up may carry
      // the app, so they keep their size unless -server-type says otherwise.
      resuming: mode === 'resume',
      deps: { creds },
    });
  } catch (err) {
    const lines = Array.isArray(err?.logLines) ? err.logLines : [firstErrorLine(err)];
    const copy = provisionAbortCopy({ envName, mode, planned, journalAtEntry });
    p.log.error(copy.head);
    for (const line of lines) p.log.message(`  ${line}`);
    // A failure that names its own next step (a stalled resize) says it;
    // the rest get the generic one.
    p.log.info(typeof err?.hint === 'string' ? err.hint : copy.hint);
    process.exit(1);
  }

  /**
   * STEP 4: final catch-up gate, re-seed, journal, promote. Until the journal is
   * written nothing is promoted, so any throw un-quiesces the primary (planned)
   * and aborts. From the journal write on only two verdicts are answers (R3): a
   * proven 'promoted', and a 'not-issued' (this run sent nothing) on a run that
   * started with no journal, which clears the journal and un-quiesces. Anything
   * else keeps the old primary fenced, leaves the journal set and exits
   * non-zero, and the rerun resumes from the journal. With a journal from an
   * earlier run, 'not-issued' proves nothing: that run's promote may be landing.
   */
  /**
   * Put the standby's wal-g role back to standby after an abort that armed it
   * and promoted nothing (best-effort; the intent is what a restart applies).
   * Returns the sentence that says how far it got.
   */
  async function disarmStandby() {
    try {
      const r = await setK8sWalgRole({ ip: servers.standby.ip, kubectl, role: 'standby' });
      return r.live
        ? 'The standby was disarmed (wal-g role standby).'
        : `The standby's wal-g intent was set back to standby; its live role file was not ` +
            `(${r.reason}).`;
    } catch (disarmErr) {
      return (
        `The standby could NOT be disarmed (${firstErrorLine(disarmErr)}): run ` +
        `\`vibecarbon deploy ${envName}\` before it can push a backup.`
      );
    }
  }

  /**
   * With a journal from an earlier run, that run's promote may still be
   * landing on the standby: it is never disarmed then. `primary` is inert
   * while it is in recovery (archive_command never runs, and the backup
   * CronJob checks pg_is_in_recovery), and `standby` on a node that is
   * promoting would drop its .history and .partial files.
   */
  const keptArmedLine = () =>
    'An earlier run of this failover journaled a promote that may still land, so the ' +
    `standby keeps the primary wal-g role; ${failoverInFlightNextStep(envName)}.`;

  async function armBeforePromote() {
    try {
      await armWalgRole({ standbyIp: servers.standby.ip, kubectl, envName });
    } catch (err) {
      const cause = `the wal-g role could not be armed on the standby (${firstErrorLine(err)})`;
      if (journalAtEntry) {
        throw new Error(`Failover aborted before this run's promote: ${cause}. ${keptArmedLine()}`);
      }
      // Never leave a half-armed standby.
      throw new Error(
        `Failover aborted before promotion: ${cause}. ${await disarmStandby()} Nothing was ` +
          `promoted; fix it and rerun vibecarbon failover ${envName}`,
      );
    }
  }

  async function catchUpReseedAndPromote() {
    try {
      // STEP 3b (PLANNED only): zero-data-loss gate. The primary is quiesced, so
      // wait for the STREAMING standby to replay the primary's WAL up to its
      // quiesce-time position (R1d); its captured LSN goes into the journal. A
      // standby that is not streaming cannot catch up: the reseed below copies
      // it in full from the quiesced primary.
      let primaryLsn = null;
      let caughtUp = null;
      if (planned) {
        s.start("Verifying the standby replayed the primary's final WAL (zero-data-loss)");
        try {
          const caught = await catchUp(servers, sshKeyPath);
          primaryLsn = caught.primaryLsn;
          caughtUp = caught.caughtUp;
          s.stop(
            caught.caughtUp
              ? 'Standby caught up to the primary: safe to promote'
              : 'Standby not streaming, it is re-seeded from the quiesced primary',
          );
        } catch (cuErr) {
          s.stop('Standby did not catch up, aborting failover');
          throw cuErr;
        }
      }
      // A reseed rewrites the standby's identity: the journal must name what
      // was just seeded, not the pre-reseed reading.
      let seededSysid = null;
      let reseeded = false;
      await reseed(servers, sshKeyPath, s, {
        envName,
        // A volume attach the provider refuses for good stops the standby
        // db's wait at once, by name.
        attachRefusals: attachRefusalsOf(providerFor(envConfig)),
        // A standby the gate found not streaming has no catch-up proof, so a
        // later streaming read must not skip its reseed.
        mustReseed: planned && caughtUp === false,
        onSeeded: (sysid) => {
          reseeded = true;
          seededSysid = sysid;
          recordSystemIdentifier({ environment: envName }, sysid);
        },
      });
      // The basebackup copied the fenced primary's postgresql.auto.conf; the
      // staged script strips the fence from it. Prove that before the promote,
      // or the promoted primary would come up read-only.
      if (reseeded && planned) {
        try {
          await assertUnfenced(psql(servers.standby.ip, sshKeyPath));
        } catch (err) {
          throw new Error(`Failover aborted before promotion: ${err.message}`);
        }
      }
      // D2: the promoted side's wal-g role is armed before the promote, while
      // the standby is still in recovery (archive_command never runs there),
      // so the promotion's own .history and .partial files are archived. A
      // failed arm aborts here, before promotion, and disarms the standby.
      await armBeforePromote();
      // R2: the journal goes down immediately before the promote call.
      try {
        await writeJournal(
          { environment: envName },
          {
            target: 'standby',
            primaryLsn: primaryLsn ?? null,
            systemIdentifier: seededSysid ?? standbyState.systemIdentifier,
            ...(unproven && { override: 'force-unproven' }),
          },
        );
      } catch (err) {
        // The arm landed and nothing will promote: disarm it, unless an
        // earlier run's journaled promote may still land.
        throw new Error(
          `${firstErrorLine(err)}. ${journalAtEntry ? keptArmedLine() : await disarmStandby()}`,
        );
      }
    } catch (err) {
      // An aborted failover must not leave the site down. The error already
      // states the world (standby NOT promoted, DNS NOT flipped) and the retry
      // guidance, so rethrow it for the top-level handler.
      await unquiesce();
      throw err;
    }

    // STEP 4a: promote. The deadline bounds RTO only; the verdict decides.
    s.start('Promoting standby database');
    let verdict;
    try {
      verdict = await promote(servers, sshKeyPath);
    } catch {
      verdict = 'unknown';
    }
    if (verdict === 'promoted') {
      s.stop('Standby database promoted to primary');
      return;
    }
    // 'not-issued' un-fences only when this run started with no journal: then
    // nothing anywhere asked the standby to promote. With a journal from an
    // earlier run, its promote may still be landing, so it reads as 'unknown'.
    if (verdict === 'not-issued' && !journalAtEntry) {
      s.stop('Promote never sent, aborting failover');
      // Un-fence first, and independently: a failed journal clear must not
      // leave the serving primary read-only (unquiesce never throws).
      await unquiesce();
      await clearJournal({ environment: envName }).catch((err) =>
        p.log.warn(`Could not clear the failover journal: ${firstErrorLine(err)}`),
      );
      throw new Error(promotionNotIssuedMessage(envName, servers.standby.ip));
    }
    s.stop('Promotion could not be confirmed, old primary kept fenced');
    throw new Error(promotionUnknownMessage(envName));
  }

  // STEP 3 — Quiesce the primary app tier (PLANNED failover only). Scaling the
  // scale-up list to 0 stops every writer while leaving postgres (a StatefulSet,
  // not in the list) up for the final catch-up re-seed. THE WRITE OUTAGE OPENS
  // HERE: quiesce-BEFORE-promote is what makes this a true zero-data-loss
  // upgrade (no writer can commit past the final catch-up). Unplanned (primary
  // unreachable) skips quiesce; the old primary's app tier is scaled down after
  // the gate instead (step 6b). On resume the scale to 0 re-applies the fence.
  //
  // The scale is only the outward signal (scaleDeployments returns before pods
  // terminate and swallows failures). The fence is proven: every quiesced
  // Deployment's pods are gone, then the database itself is fenced (read-only
  // default, client sessions terminated). Only then is the primary's WAL
  // position final. A fence that cannot be proven aborts a promote-mode run.
  let dbFenceAttempted = false;

  /**
   * Lift the fence after an abort that promoted nothing: only when this run
   * started with no journal (R3). With an earlier run's journal its promote may
   * still land, so the old primary stays quiesced. Never throws, so it cannot
   * mask the abort it runs for.
   */
  const unquiesce = async () => {
    if (!planned) return;
    if (journalAtEntry) {
      p.log.warn(
        'The old primary stays quiesced: an earlier run of this failover journaled a promote ' +
          'that may still land.',
      );
      return;
    }
    p.log.warn('Failover aborted after quiesce, lifting the fence on the primary.');
    try {
      if (dbFenceAttempted) {
        if (await unfenceWrites(primaryPsql)) {
          clearMarker({ environment: envName });
        } else {
          const pod = await getPostgresPod(servers.primary.ip, sshKeyPath).catch(() => '');
          p.log.warn(
            `Could not lift the database write fence on the primary (${servers.primary.ip}). ` +
              `Lift it by hand: ssh root@${servers.primary.ip} 'kubectl -n vibecarbon exec ` +
              `${String(pod || '').trim() || '<db pod>'} -- ${UNFENCE_SQL_HINT}'`,
          );
        }
      }
      await scale(
        servers.primary.ip,
        sshKeyPath,
        scaleUpList,
        'up',
        'un-quiesce primary (failover aborted)',
      );
      p.log.info('Primary app tier restored; the original primary is serving again.');
    } catch (err) {
      p.log.warn(`Could not lift the fence on the primary: ${firstErrorLine(err)}`);
    }
  };

  if (planned) {
    s.start('Quiescing primary app tier (write outage begins)');
    try {
      await scale(servers.primary.ip, sshKeyPath, scaleUpList, 0, 'quiesce primary app tier');
      const gone = await confirmQuiesced(servers.primary.ip, sshKeyPath, scaleUpList);
      if (!gone.ok) {
        throw new Error(
          `the quiesced app tier on the primary did not stop (still running: ` +
            `${gone.remaining.join(', ') || 'unknown'})`,
        );
      }
      // Recorded BEFORE it is applied: an interrupted run then leaves a marker
      // the next failover or deploy lifts (write-fence.js).
      writeMarker({ environment: envName }, { node: servers.primary.ip, ip: servers.primary.ip });
      dbFenceAttempted = true;
      await fenceWrites(primaryPsql);
      s.stop('Primary fenced: app tier gone, database read-only');
    } catch (err) {
      s.stop('Primary NOT fenced');
      if (mode === 'promote') {
        await unquiesce();
        throw new Error(
          `Failover aborted: ${firstErrorLine(err)}. Nothing was promoted; fix it and rerun ` +
            `vibecarbon failover ${envName}`,
        );
      }
      p.log.warn(`Could not prove the primary fenced: ${firstErrorLine(err)}`);
    }
  }

  if (mode === 'promote') {
    await catchUpReseedAndPromote();
  }

  // STEP 4a2 — The backup-prefix fence (backup-fence.js), before the DNS flip
  // and the swap save: an old primary that reboots unreached refuses its own
  // pushes once it reads this. On resume it is written again (idempotent).
  const fenceWrite = await writeFence(servers, sshKeyPath);
  if (!fenceWrite.ok) p.log.warn(backupFenceWarning(servers.standby.ip, fenceWrite.reason));
  recordFence({ environment: envName }, fenceWrite);

  // STEP 4b — Prove the wal-g WRITE-GUARD on the promoted cluster (armed before
  // the promote, D2) with the requirePrimary audit, and demote the old primary.
  // A promoted cluster still reading standby would skip every base backup and
  // WAL segment on the cluster that from here on holds the only live copy of
  // the data. Nothing restarts. Never throws: see restorePromotedWalgRole.
  s.start('Checking the wal-g write-guard on the promoted cluster');
  const backupHealth = await restoreWalgRole({
    promotedIp: servers.standby.ip,
    oldPrimaryIp: servers.primary.ip,
    sshKeyPath,
  });
  // Each verdict on its own: the old primary is disarmed whatever the promoted
  // side's outcome, and a failed disarm is named even when the arm is clean.
  s.stop(
    `${
      backupHealth.promoted.ok
        ? 'wal-g write-guard moved, promoted cluster is archiving'
        : 'wal-g write-guard NOT confirmed on the promoted cluster'
    }; ${backupHealth.demoted.ok ? 'old primary disarmed' : 'old primary NOT disarmed'}`,
  );
  if (!backupHealth.promoted.ok) {
    p.log.error(
      walgRoleDegradedMessage({
        path: 'k8s',
        envName,
        promotedIp: servers.standby.ip,
        detail: walgVerdictsDetail(backupHealth),
      }),
    );
  }

  // STEP 5 — Scale up the promoted app tier from the persisted list ('up' = each
  // entry's own deploy-rendered replica count), on the promoted cluster. The
  // primary-only add-ons (n8n, metabase) are held back to STEP 6c: they run
  // cron and webhooks against the database, so they start only once the old
  // primary's copies are scaled down. Add-ons that follow the app tier (redis)
  // come up with it.
  const primaryOnlyKeys = new Set(
    k8sPrimaryOnlyWorkloads(declaredAddonNames()).map((w) => `${w.namespace}/${w.name}`),
  );
  const isPrimaryOnly = (dep) =>
    dep.addon === true && primaryOnlyKeys.has(`${dep.namespace || 'vibecarbon'}/${dep.name}`);
  const primaryOnlyAddons = scaleUpList.filter(isPrimaryOnly);
  s.start('Scaling up the promoted app tier');
  await scale(
    servers.standby.ip,
    sshKeyPath,
    scaleUpList.filter((dep) => !isPrimaryOnly(dep)),
    'up',
    'scale up promoted app tier',
  );
  s.stop('Promoted app tier scaled up');

  // STEP 5b — TLS certificate reuse, before the DNS flip: the env's saved
  // certificate goes into the promoted cluster's vibecarbon-tls Secret and
  // its Certificate is re-created on the ACME issuer, finding a Secret that
  // matches it, so the promoted site serves a trusted certificate the moment
  // DNS moves (restorePromotedTls). Bounded per piece and best-effort. With
  // no restorable snapshot nothing changes here: the Certificate stays on the
  // standby self-signed issuer until the promote after the flip (STEP 7b).
  s.start('Restoring the saved TLS certificate on the promoted cluster');
  const restored = await restoreTls({
    promotedIp: servers.standby.ip,
    sshKeyPath,
    snapshot: await tlsSnapshotInputs({
      envName,
      envConfig,
      projectName: projectConfig?.projectName,
    }),
  });
  s.stop(
    restored.restored.length > 0
      ? `Saved TLS certificate restored (${restored.restored.join(', ')})`
      : 'No saved TLS certificate restored',
  );
  if (restored.tls) p.log.info(k8sTlsRestoreLine(restored.tls));

  // STEP 6 — Readiness gate: rollout-status each scaled deployment on the
  // promoted cluster, then gate on the public API actually serving. Best-effort;
  // for manual DNS the probe still works via `--resolve …:127.0.0.1`.
  await gate(domain, servers.standby.ip, sshKeyPath, s, { scaleUpList });

  // STEP 6b — Split-brain prevention (UNPLANNED only, best-effort). In planned
  // mode the primary is already quiesced; when it was unreachable we could not
  // quiesce pre-promotion, so scale its app tier down NOW — after the gate,
  // BEFORE the DNS flip. If the old primary is still unreachable this no-ops.
  // An old cluster that answered but did not scale everything down may still
  // run its primary-only add-ons: starting ours too would fire the same cron
  // and webhooks twice, so STEP 6c holds them back. One that never answered
  // keeps today's behaviour (it is fenced when it comes back).
  let oldPrimaryStillWriting = false;
  if (!planned) {
    s.start('Scaling down the old primary app tier (best-effort split-brain prevention)');
    const down = await scale(
      servers.primary.ip,
      sshKeyPath,
      scaleUpList,
      0,
      'scale-down old primary (best-effort)',
    );
    oldPrimaryStillWriting = Boolean(down?.reached && down.failed?.length > 0);
    s.stop(
      oldPrimaryStillWriting
        ? `Old primary app tier NOT fully scaled down (${down.failed.join(', ')})`
        : 'Old primary app tier scaled down (best-effort)',
    );
  }

  // STEP 6c — Start the primary-only add-ons on the promoted cluster, now that
  // the old primary's are scaled down (unplanned, STEP 6b, a no-op when it is
  // unreachable) or quiesced (planned, STEP 2). Starting them earlier would
  // leave two n8n instances firing the same cron and webhooks while the old
  // primary still answers. Not awaited here: checkPromotedAddonRollouts names
  // a slow one after the DNS flip.
  if (primaryOnlyAddons.length > 0 && oldPrimaryStillWriting) {
    const startCmd = primaryOnlyAddons
      .map((d) =>
        replicasCommand({
          namespace: d.namespace || 'vibecarbon',
          name: d.name,
          replicas: d.replicas ?? 1,
        }),
      )
      .join(' && ');
    p.log.warn(
      `Not starting the primary-only add-ons (${primaryOnlyAddons.map((d) => d.name).join(', ')}) ` +
        `on the promoted cluster: the old primary (${servers.primary.ip}) answered but did not ` +
        'scale everything down, so both would run them. Once its app tier and add-ons are at ' +
        `zero, start them: ssh root@${servers.standby.ip} ${shEscape(startCmd)}`,
    );
  } else if (primaryOnlyAddons.length > 0) {
    s.start('Starting the primary-only add-ons on the promoted cluster');
    await scale(
      servers.standby.ip,
      sshKeyPath,
      primaryOnlyAddons,
      'up',
      'start primary-only add-ons on the promoted cluster',
    );
    s.stop(`Primary-only add-ons scaled up: ${primaryOnlyAddons.map((d) => d.name).join(', ')}`);
  }

  // STEP 7 — Switch apex + wildcard A records to the standby floating IP.
  // Manual DNS skips this — instructions are printed in the epilogue.
  let dnsFlip = { ok: true };
  if (strategy.updateDns) {
    s.start('Updating DNS A record');
    dnsFlip = await flipAndVerifyDns({
      update: () => strategy.updateDns(auth, domain, standbyFloatingIp),
      read: (name) => strategy.readDns(auth, name),
      domain,
      ip: standbyFloatingIp,
    });
    if (dnsFlip.ok) {
      s.stop(`DNS updated and verified: ${domain} → ${standbyFloatingIp}`);
    } else {
      s.stop('DNS update not confirmed');
      p.log.error(dnsFlip.reason);
    }
  }

  // STEP 7b — Single-ACME-issuer policy, promote half (d4 2026-08-28): the
  // pilot-standby deploy pointed this cluster's Certificate at the local
  // self-signed issuer, since a cluster DNS does not point at can never pass
  // HTTP-01. Patch issuerRef back to the ACME issuer stamped in the promote
  // annotation only now that the failover has reached its DNS step: Let's
  // Encrypt fetches the challenge from the address the domain resolves to, so
  // an order placed before the flip would race it. Confirmed or not, and on
  // manual DNS too: cert-manager self-checks the challenge before it asks
  // Let's Encrypt to validate, so while DNS still points elsewhere the order
  // waits for propagation and spends no failed validation. Never promoting
  // would be worse: the cluster would never get a trusted certificate until a
  // deploy. Before the swap save, so a run that dies here keeps its journal
  // and the rerun promotes. Best-effort inside (a promoted site serving on the
  // self-signed cert is strictly better than an aborted failover, and the
  // reconverge redeploy repairs issuer ownership).
  s.start('Promoting ACME issuer on the promoted cluster');
  const promoted = await promoteIssuer({ promotedIp: servers.standby.ip, sshKeyPath });
  s.stop(
    promoted.patched.length > 0
      ? `ACME issuer promoted (${promoted.patched.join(', ')})`
      : 'ACME issuer already in place',
  );

  // TERMINAL WRITE: persist the role swap LAST, after the DNS flip. A rerun
  // BEFORE this point keeps the ORIGINAL direction (identifyServers reads the
  // unswapped config), so a mid-flow crash re-runs the SAME failover, and the
  // journal written before the promote lets that rerun resume instead of
  // promoting again. The same save clears the journal. One write, here.
  // On resume the override was recorded by the run that skipped the proof.
  const override = unproven
    ? 'force-unproven'
    : mode === 'resume'
      ? envConfig?.ha?.failoverInFlight?.override
      : undefined;
  // The promoted side's sizes as it runs them (provisionStandbyCapacity read
  // them from its state, and its workers came up on the size it names), so
  // the record tells the truth to the next deploy or scale.
  const promotedSizes = provisioned?.sizes;
  const swapOptions = {
    ...(override && { override }),
    ...(promotedSizes?.master && { masterServerType: promotedSizes.master }),
    ...(promotedSizes?.db && { dbServerType: promotedSizes.db }),
    ...(promotedSizes?.worker && { workerServerType: promotedSizes.worker }),
  };
  swapRoles(envName, Object.keys(swapOptions).length > 0 ? swapOptions : undefined);
  // The old primary is now the retired side: fence it (marker, app at zero,
  // the standby wal-g role) if it answers. One that does not is fenced by the next
  // status, failover or deploy that reaches it, before it can push a backup.
  // Never fails the failover: it has completed, and the terminal checks below
  // must still report.
  try {
    await reconcileRetired();
  } catch (err) {
    p.log.warn(
      `could not fence the retired node (${String(err?.message ?? err).split('\n')[0]}); the ` +
        'next status, failover or deploy that reaches it fences it',
    );
  }

  // Every add-on's rollout, now that it no longer holds the outage open.
  // Warn-only: a not-ready add-on never fails a completed failover.
  if (scaleUpList.some((dep) => dep.addon === true)) {
    s.start('Checking the add-on rollouts on the promoted cluster');
    try {
      const { notReady } = await addonRollouts(servers.standby.ip, sshKeyPath, scaleUpList);
      s.stop(
        notReady.length === 0
          ? 'Add-ons rolled out on the promoted cluster'
          : `Add-ons not ready yet: ${notReady.join(', ')}`,
      );
    } catch (err) {
      s.stop('Add-on rollouts not checked');
      p.log.warn(`could not check the add-on rollouts: ${firstErrorLine(err)}`);
    }
  }

  // The first base backup on the new timeline (post-promote-backup.js): after
  // the DNS flip, the add-ons, the wal-g role check and the swap save, so it never
  // holds the outage open. Not attempted while the promoted cluster still reads
  // standby (it would skip), nor after a DNS flip that was not confirmed (the
  // site is down, and minutes of upload would only delay the error that says
  // so): the degraded and DNS errors below name the missing base.
  let basePush = { ok: true };
  if (backupHealth.promoted.ok && dnsFlip.ok) {
    s.start('Pushing the first base backup on the new timeline');
    try {
      const { name } = await pushBaseBackup({
        tier: 'k8s',
        ip: servers.standby.ip,
        sshKeyPath,
        envName,
      });
      s.stop(`Base backup ${name} pushed on the new timeline`);
    } catch (err) {
      s.stop('First base backup on the new timeline NOT pushed');
      p.log.error(err.message);
      basePush = { ok: false, error: err };
    }
  }

  if (!dnsFlip.ok) {
    p.log.warn(
      'The standby is promoted and the roles are saved, but DNS still points at the old primary.',
    );
  } else if (strategy.updateDns) {
    p.log.success('Failover complete');
    p.log.info(c.bold('Recovery instructions:'));
    p.log.message(
      `  Re-run \`vibecarbon deploy ${envName}\`; it converges the recovered ex-primary ` +
        `(${servers.primary.ip}) to pilot-light and re-establishes streaming.`,
    );
    p.log.message(
      `  If ${servers.primary.ip} was down, run \`vibecarbon status ${envName}\` as soon as it ` +
        'answers: that fences it (backups and writes refused) before it can push a backup.',
    );
  } else {
    const displayDomain = domain || '<your-domain>';
    p.log.success('Standby region activated');
    p.log.info(c.bold('Update DNS to complete failover:'));
    p.log.message(`  ${c.dim('Domain'.padEnd(14))} ${c.bold(displayDomain)}`);
    p.log.message(`  ${c.dim('New IP'.padEnd(14))} ${c.bold(standbyFloatingIp)} (promoted master)`);
    p.log.info(c.bold('Steps:'));
    p.log.message('  1. Log into your DNS provider');
    p.log.message(`  2. Update the A record for ${displayDomain} to ${c.bold(standbyFloatingIp)}`);
    p.log.message(`  3. Wait for DNS propagation (check: ${c.dim(`dig ${displayDomain}`)})`);
    p.log.info(
      `  Then re-run \`vibecarbon deploy ${envName}\` to converge the ex-primary to ` +
        `pilot-light and re-establish streaming.`,
    );
  }

  // The promoted side kept the sizes it ran as the standby: where it runs
  // smaller servers than the old primary did, say so, with the scale line
  // that sizes them up, and so for a -server-type a resume kept out. After a
  // DNS flip that was not confirmed only that -server-type is carried: the
  // error that says so comes next, and the site comes first.
  const askedWorker = provisioned?.askedWorker ?? null;
  if (promotedSizes && (dnsFlip.ok || askedWorker)) {
    await printPromotedSizeReport({
      envName,
      envConfig,
      promotedRegion: servers.standby.region,
      promoted: promotedSizes,
      serverTypeOverride: parsed.serverType ?? null,
      askedWorker,
      askedOnly: !dnsFlip.ok,
      loadCatalog: () => loadSizeCatalog({ envConfig, creds }),
    });
  }

  // TERMINAL: the failover itself succeeded (promoted, scaled, DNS flipped, role
  // swap persisted, recovery steps printed above) but its backups did not. Throw
  // LAST so the command exits non-zero — a failover that leaves the new primary
  // archiving nothing must never be reported as a clean success, and an
  // automated caller has to be able to see that.
  if (!dnsFlip.ok) {
    throw new FailoverDnsError(
      dnsDidNotMessage({
        domain,
        ip: standbyFloatingIp,
        reason: dnsFlip.reason,
        noBaseFor: envName,
      }),
    );
  }
  if (!backupHealth.promoted.ok) {
    throw new Error(
      walgRoleDegradedMessage({
        path: 'k8s',
        envName,
        promotedIp: servers.standby.ip,
        detail: walgVerdictsDetail(backupHealth),
      }),
    );
  }
  if (!basePush.ok) throw basePush.error;
}

// ============================================================================
// FAILOVER: SINGLE SERVER (RECOVERY GUIDE)
// ============================================================================

async function failoverSingleServer(envName, envConfig) {
  p.log.warn('This environment has no standby region');
  p.log.info('Recovery requires deploying a new server and restoring from backup');

  // The restorable base backups, read from the backup bucket's stop sentinels
  // (the listing restore resolves from). Never SSH: the server may be the
  // thing that is gone. The legacy `/backups/*_full.tar.gz` + `*.sql.gz`
  // objects are not wal-g backups and restore cannot replay them, so they are
  // never offered here.
  const s = spinner();
  s.start('Checking for available backups');
  const projectName = loadProjectConfig()?.projectName || 'project';
  try {
    const listing = await readEnvBaseBackups({
      envName,
      envConfig,
      projectName,
      // The lost server's database: its recorded lineage, never resolved.
      live: true,
      // A recovery guide never stops to ask: env vars or nothing.
      skipPrompts: true,
    });
    s.stop('Backup check complete');
    if (listing.s3Config) {
      printBaseBackupList({
        backups: listing.backups,
        envName,
        location: listing.location,
        limit: 5,
      });
    } else {
      p.log.info(
        `Export ${backupCredentialVars(envConfig)} to list the backups ${c.info(`vibecarbon restore ${envName}`)} can use.`,
      );
    }
  } catch (err) {
    s.stop('Backup check failed');
    p.log.warn(
      `Could not read the base backups from the backup bucket: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  p.log.info(c.bold('Recovery steps:'));
  p.log.message(`  1. ${c.info(`vibecarbon deploy ${envName}`)}`);
  p.log.message(`  2. ${c.info(`vibecarbon restore ${envName}`)}`);
  p.log.message(`  3. ${c.info(`vibecarbon status ${envName}`)}`);
  logFailoverModeHint(envConfig, p.log.message);
}

/**
 * How a single-server environment's operator gets one-command failover, named
 * only from the offered tiers (OFFERED_TIERS). The saved mode wins over
 * `-mode` (resolveDeployMode), so the answer is a new environment, never a
 * redeploy of this one.
 *
 * @param {object} envConfig
 * @param {(line: string) => void} logCommand - prints the command line
 */
export function logFailoverModeHint(envConfig, logCommand) {
  const Provider = providerFor(envConfig);
  if (OFFERED_TIERS.includes('k8s-ha') && Provider.SUPPORTED_TIERS.includes('k8s-ha')) {
    p.log.info(
      'For one-command failover, deploy a new environment in k8s-ha mode (an environment keeps the mode of its first deploy):',
    );
    logCommand(`  ${c.info('vibecarbon deploy <new-env> -mode k8s-ha')}`);
    return;
  }
  p.log.info(
    `${Provider.NAME} has no failover mode yet, so recovery is a new server and a restore.`,
  );
}

// ============================================================================
// ABORT
// ============================================================================

/**
 * `vibecarbon failover <env> -abort`, both HA tiers. Refuses on a non-HA env,
 * and (inside abortFailover) when no journal is set or the standby's database
 * cannot be proven down.
 *
 * @param {{ envName: string, envConfig: object, projectConfig: object, parsed: object }} args
 * @param {object} [deps] test seams: backend, abort
 */
export async function runFailoverAbort({ envName, envConfig, projectConfig, parsed }, deps = {}) {
  const tier = haTierOf(envConfig);
  if (!tier) {
    p.log.error(`-abort applies to an HA environment only; ${envName} has no standby`);
    process.exit(1);
  }
  const { abort = abortFailover } = deps;
  p.log.info(c.bold('This will (call off the failover in flight):'));
  p.log.message("  1. Stop the standby's database and prove it down, so it cannot promote");
  p.log.message('  2. Point DNS back at the old primary (managed DNS)');
  p.log.message("  3. Lift the old primary's write fence and start its app tier");
  p.log.message('  4. Clear the failover journal and mark replication degraded');
  if (parsed.dryRun) {
    p.log.info(c.dim('Dry run: no changes made'));
    return;
  }
  // No journal: abortFailover refuses and says why, with nothing to confirm.
  if (envConfig?.ha?.failoverInFlight && !parsed.yes) {
    const confirm = await p.confirm({
      message: `Call off the failover of ${c.bold(envName)} and keep the old primary?`,
    });
    if (p.isCancel(confirm)) exitCancelled();
    if (!confirm) exitDeclined();
  }
  let backend = deps.backend;
  if (!backend) {
    if (tier === 'compose-ha') {
      const { composeFailoverAbortBackend } = await import('./lib/deploy/compose/ha.js');
      backend = composeFailoverAbortBackend({
        envName,
        envConfig,
        projectName: projectConfig.projectName,
        sshKeyPath: sshKeyPathFor(envName),
      });
    } else {
      const scenario = detectScenario(envConfig);
      backend = k8sFailoverAbortBackend({
        envName,
        envConfig,
        strategy:
          scenario === 'ha_dns' ? dnsStrategyFor(envConfig.dns.provider) : MANUAL_DNS_STRATEGY,
      });
    }
  }
  await abort({
    environment: envName,
    envConfig,
    backend,
    log: (line) => p.log.info(line),
    warn: (line) => p.log.warn(line),
  });
  p.outro(c.success('Done'));
}

// ============================================================================
// MAIN
// ============================================================================

/**
 * The command that runs this failover again, as the operator gave it: what a
 * stalled resize's hint ends with (lib/iac/resize-stall.js). `-confirm` is
 * left out: production's type-to-confirm is meant to be given each time, so
 * the rerun asks again (or, with no terminal, says to pass it).
 *
 * @param {string} envName
 * @param {{ serverType?: string|null, forceUnproven?: boolean, forceUnplanned?: boolean, allowDegraded?: boolean, yes?: boolean }} parsed
 */
export function failoverRerunCommand(envName, parsed) {
  return [
    `vibecarbon failover ${envName}`,
    ...(parsed.serverType ? [`-server-type ${parsed.serverType}`] : []),
    ...(parsed.forceUnproven ? ['-force-unproven'] : []),
    ...(parsed.forceUnplanned ? ['-force-unplanned'] : []),
    ...(parsed.allowDegraded ? ['-allow-degraded'] : []),
    ...(parsed.yes ? ['-y'] : []),
  ].join(' ');
}

export async function run(args) {
  const { values, positional, handled } = parseFlagsOrExit(args, SPEC);
  if (handled) return;

  // Project guard runs before banner so an accidental `vibecarbon
  // failover` from a parent directory emits the canonical message.
  const projectConfig = assertInProjectDir();

  introCommand('failover');

  // Single-server Compose only ever reaches failoverSingleServer(), a
  // printed recovery guide.
  const { envName, envConfig } = await resolveEnvContext({
    actionVerb: 'fail over',
    envRequirement: 'name an environment to fail over',
    values,
    positional,
    projectConfig,
  });
  // This environment's recorded versions, never the channel: only a deploy
  // takes new ones (src/lib/version-channel.js).
  useRecordedImageSet(envConfig, { note: (line) => p.log.info(line) });

  // Compatibility shim — the existing failover orchestration helpers
  // read `parsed.dryRun` and `parsed.yes` from the legacy struct shape.
  // Build that shape from the new flag values without changing the
  // helpers (each is hundreds of lines and well-tested).
  const parsed = {
    env: envName,
    dryRun: !!values.dry,
    yes: !!values.y,
    confirm: values.confirm ?? undefined,
    // Pilot-light failover worker server-type override. Consumed by
    // Task 10's provisioning step (provisionStandbyCapacity's
    // serverTypeOverride) — null means "use the persisted standbyWorkerSpec".
    serverType: values['server-type'] || null,
    forceUnproven: !!values['force-unproven'],
    forceUnplanned: !!values['force-unplanned'],
    allowDegraded: !!values['allow-degraded'],
    abort: !!values.abort,
  };

  // `-server-type` is raw operator input that goes straight to the converge as
  // workerServerType, so it never passes through a filtered option list.
  // vibecarbon is x86-64 only (src/lib/deploy/platform.js) — reject a non-amd64
  // SKU up front rather than provisioning standby workers the app image can't
  // run on, mid-failover.
  //
  // This catches the flag only. The PERSISTED `ha.standbyWorkerSpec.serverType`
  // reaches the converge just as verbatim and is guarded separately, inside
  // provisionStandbyCapacity (which sees the flag-vs-persisted resolution) —
  // see the comment there for why an ARM standby spec is rejected rather than
  // silently rescued. Nothing on this path calls
  // HetznerProvider.resolveServerTypeForRegion.
  try {
    providerFor(envConfig).assertAmd64ServerType(parsed.serverType, '-server-type');
  } catch (err) {
    p.log.error(err.message);
    process.exit(1);
  }

  // Template lockstep: this CLI moves the wal-g role through a file the
  // project's scripts parse, and a failover arms it. A scaffold from before
  // that file reads a role env this CLI no longer sets. Checked before the
  // firewall refresh, the first remote change. A resumed failover already
  // promoted, so it is let finish; non-HA environments have nothing to move.
  {
    const haTier = haTierOf(envConfig);
    if (haTier && !envConfig?.ha?.failoverInFlight) {
      try {
        assertScaffoldSupportsRoleFile(process.cwd(), haTier);
      } catch (err) {
        p.log.error(err.message);
        process.exit(1);
      }
    }
  }

  // Failover hits the active and standby clusters via SSH + kubectl, so the
  // operator's IP must be in the firewall allowlist for both.
  await requireOperatorIpAccess({
    projectConfig,
    environment: envName,
    isHA: true,
    apiToken: resolveProviderToken(providerIdFor(envConfig)),
    yes: !!parsed.yes,
  });

  // -abort: call off a failover whose journal is set (failover-abort.js). It
  // keeps the old primary, so it runs before the retirement fence and every
  // promote step, behind the same production confirmation as a failover.
  if (parsed.abort) {
    if (!parsed.dryRun && envConfig?.ha?.failoverInFlight) {
      await confirmProdOrExit(envName, {
        actionLabel: 'failover -abort',
        yes: !!parsed.yes,
        confirm: parsed.confirm,
      });
    }
    await runFailoverAbort({ envName, envConfig, projectConfig, parsed });
    return;
  }

  // Re-apply the retirement fence first (R7): a side a past failover retired
  // that has come back must refuse its backups before anything else runs.
  if (!parsed.dryRun) {
    const haTier = haTierOf(envConfig);
    if (haTier) {
      await reconcileRetiredFence({ environment: envName, envConfig, projectConfig, tier: haTier });
    }
  }

  // Single-server compose has no failover target
  if (tierOrNull(envConfig) === 'compose') {
    p.log.info('Failover is not available for single-server Compose deployments.');
    p.log.info(`Environment "${envName}" uses Docker Compose on a single VPS.`);
    p.log.info('');
    logFailoverModeHint(envConfig, p.log.info);
    p.outro('');
    return;
  }

  // SECURITY: production type-to-confirm runs UNCONDITIONALLY here — even with
  // -y — for any DESTRUCTIVE failover (compose-HA or an HA k8s scenario), so a
  // scripted `failover -y prod` can never silently promote/flip production. This
  // is deliberately OUTSIDE every `if (!parsed.yes)` soft-confirm block (those
  // are skippable with -y; this hard gate is not). Mirrors restore/destroy.
  // Skipped for -dry (previews nothing destructive) and for the single-server
  // recovery guide (informational only — no promotion/DNS change).
  const isDestructiveFailover =
    tierOrNull(envConfig) === 'compose-ha' || detectScenario(envConfig) !== 'single_server';
  if (!parsed.dryRun && isDestructiveFailover) {
    await confirmProdOrExit(envName, {
      actionLabel: 'failover',
      yes: !!parsed.yes,
      confirm: parsed.confirm,
    });
  }

  // Compose-HA failover uses docker compose exec instead of kubectl
  if (tierOrNull(envConfig) === 'compose-ha') {
    const composeHATracker = createTracker('failover', {
      environment: envName,
      scenario: 'compose_ha',
    });
    const { failoverComposeHA } = await import('./lib/deploy/compose/ha.js');
    await failoverComposeHA(envName, envConfig, projectConfig, parsed, composeHATracker);
    composeHATracker.finish();
    p.outro(c.success('Done'));
    return;
  }

  // Detect scenario
  const scenario = detectScenario(envConfig);
  const tracker = createTracker('failover', { environment: envName, scenario });

  switch (scenario) {
    case 'ha_dns': {
      const dnsRow = DNS_PROVIDERS[envConfig.dns.provider];
      p.log.info(`Scenario: ${c.bold(`HA + ${dnsRow.name}`)} (automatic DNS failover)`);
      await failoverHA(
        envName,
        envConfig,
        projectConfig,
        parsed,
        tracker,
        dnsStrategyFor(envConfig.dns.provider),
      );
      break;
    }

    case 'ha_manual':
      p.log.info(`Scenario: ${c.bold('HA + Manual DNS')}`);
      await failoverHA(envName, envConfig, projectConfig, parsed, tracker, MANUAL_DNS_STRATEGY);
      break;

    case 'single_server':
      p.log.info(`Scenario: ${c.bold('Single Server')} (no HA configured)`);
      await failoverSingleServer(envName, envConfig);
      break;
  }

  tracker.finish();
  p.outro(c.success('Done'));
}

// Exported for tests. (failoverHA, swapHaRoles, gatePromotedApiReadiness,
// waitForPromotedApiServing, promotedProbeArgv,
// preflightPilotFailover, provisionStandbyCapacity, and AbortProvisioningError
// are exported inline at their definitions above.)
export { getReplPasswordFromSecret, reseedStandbyFromPrimary, reseedStandbyOrAbort, SPEC };
