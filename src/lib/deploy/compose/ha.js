/**
 * Docker Compose HA Deployment Module
 *
 * Deploys Vibecarbon to 2 VPS in different regions with:
 * - Docker Compose on both servers
 * - PostgreSQL streaming replication (primary → standby)
 * - Cloudflare health checks + failover (or manual DNS instructions)
 */

import { existsSync, rmSync } from 'node:fs';
import { isIP } from 'node:net';
import * as p from '@clack/prompts';
import { errorFirstLine } from '../../cli/error-line.js';
import { resolvePair } from '../../cli/resolve-primary.js';
import { environmentServerNames } from '../../destroy/server-naming.js';
import { waitForDNSPropagation } from '../../dns-propagation.js';
import {
  DNS_PROVIDERS,
  dnsRecordsByHandHint,
  dnsRefusedHint,
  findZoneForDomain,
  getDnsProvider,
  hasAutomatedDns,
  resolveDnsToken,
} from '../../dns-provider.js';
import { socatImageRef } from '../../images.js';
import { providerFor, providerIdFor } from '../../providers/index.js';
import { hasSentinelLine, sentinelLinePayload } from '../../remote-sentinel.js';
import { addonJobStartCmd, mintAttemptId } from '../../services/addon-start.js';
import {
  composePromotionServices,
  composeWriterServices,
  enabledAddonNames,
} from '../../services/standby-policy.js';
import { shEscape, shJoin } from '../../shell.js';
import { sshKeyPathFor } from '../../ssh.js';
import { pushBaseBackupAfterPromote } from '../../walg/post-promote-backup.js';
import { armComposeAcme, disarmComposeAcme } from '../acme-role.js';
import { writeComposeBackupFence } from '../backup-fence.js';
import { runFailover, waitForPromotedApiServing } from '../failover-flow.js';
import {
  FailoverRefusedError,
  flipAndVerifyDns,
  readReplicaState,
  recordSystemIdentifier,
} from '../failover-guard.js';
import {
  buildNodePgdataSwapScript,
  buildPrimaryConninfo,
  buildReplicationHbaLines,
  buildStagedBasebackupScript,
  promoteWithProof,
  READ_WRITE_PGOPTIONS,
  REPL_PORT,
  UNFENCE_SQL_HINT,
  unfenceDatabaseWrites,
  waitForStandbyCaughtUp,
} from '../replication.js';
import {
  dropInactiveReplicationSlots,
  ensureReplicationSlotSql,
  primaryReplicationSql,
  slotDropSkippedNote,
  slotDropWarning,
} from '../replication-slot.js';
import { DB_LINEAGE_SQL, parseDbLineage, standbyLineageVerdict } from '../standby-lineage.js';
import { TLS_FIRST_LOOK_BUDGET_MS, waitForTrustedTls } from '../tls-ready.js';
import { readReplPassword } from '../utils.js';
import {
  assertWalgBackupsWorking,
  composeWalgAuditShell,
  WALG_AUDIT_PROBE_TIMEOUT_MS,
} from '../walg-audit.js';
import {
  COMPOSE_WALG_ROLE_HOST_DIR,
  composeDbMountsWalgRoleDir,
  FAILOVER_NOT_STARTED,
  parseWalgRoleReadBack,
  WALG_ROLE_DIR,
  walgRoleDegradedMessage,
  walgRoleReadShell,
  writeComposeWalgRole,
} from '../walg-role.js';
import {
  exchangeAndBringUpTunnel,
  REPL_GATEWAY_PORT,
  WG_SUBNET_CIDR,
  wgIpOf,
} from '../wireguard.js';
import { assertNoScaleCutoverInFlight } from '../write-fence.js';
import { VC_COMPOSE } from './command.js';
import {
  assertNoComposeHaRoleSwap,
  composeHaFailoverRecoveryInstructions,
  composeHaStackOf,
} from './ha-role-swap.js';
import { sshRun, sshRunAsync, sshRunChecked } from './index.js';
import { restoreFailoverTls } from './tls-restore.js';

/**
 * Resolve the VPS set that destroyComposeHA should delete.
 *
 * envConfig.servers is the canonical source when deploy completed and wrote
 * it back. But when deploy gets canceled after Pulumi creates the VMs and
 * before envConfig is persisted (the 2026-05-16 compose-ha matrix stall at
 * "Waiting for primary services to initialize"), .vibecarbon.json never
 * gets the IDs — destroy then sees `servers: []`, deletes nothing, and the
 * test runner's orphan sweep has to mop up the leak.
 *
 * Fall back to name-based discovery: the Pulumi program names servers
 * deterministically as `${projectName}-${environment}-(primary|standby)`,
 * so a fresh Hetzner lookup recovers what envConfig is missing. Mirrors
 * the pattern already used for firewall cleanup below.
 *
 * The names walked are the WHOLE lifecycle family (server-naming.js), not just
 * the deploy's pair. `scale` provisions its blue-green replacement outside
 * Pulumi as `<name>-new` and only renames it on success, so a killed mid-scale
 * run leaves a live server under a name the deploy never creates — and, since
 * it was never a Pulumi resource, in no state file either. Walking only the
 * deploy's two names is how a destroy shipped a clean leak report over two
 * running VMs on 2026-08-10.
 *
 * A `-new` name is checked even when the permanent server is already known:
 * mid-scale, BOTH exist (scale persists the swap only after it completes), so
 * "we already have the primary" says nothing about its replacement.
 *
 * Exported for unit-test access; in production it's called only from
 * destroyComposeHA.
 *
 * @param {object} args
 * @param {string} args.projectName
 * @param {string} args.environment
 * @param {object} args.envConfig
 * @param {import('../../providers/base.js').BaseProvider|null} args.provider
 * @returns {Promise<Array<{id: number|string, name?: string, providerServerName?: string}>>}
 */
export async function resolveHaServers({ projectName, environment, envConfig, provider }) {
  const expectedNames = environmentServerNames({
    projectName,
    environment,
    roles: (envConfig?.servers || []).map((s) => s?.role),
  });

  const knownById = new Map(
    (envConfig?.servers || []).filter((s) => s?.id && provider).map((s) => [String(s.id), s]),
  );

  if (!provider) return Array.from(knownById.values());

  for (const name of expectedNames) {
    const alreadyKnown = [...knownById.values()].some(
      (s) => s.providerServerName === name || s.name === name,
    );
    if (alreadyKnown) continue;
    try {
      const found = await provider.findServersByName(name);
      for (const server of found) {
        knownById.set(String(server.id), { id: server.id, name, providerServerName: name });
      }
    } catch {
      // Discovery is best-effort — keep moving with whatever envConfig had.
    }
  }

  return Array.from(knownById.values());
}

// ============================================================================
// POSTGRESQL STREAMING REPLICATION SETUP
// ============================================================================

// WAL-G / ARCHIVING DOVETAIL INVARIANTS (wal-g unify, 2026-05-31)
//
// Invariant 1 — archiving survives failover.
//   carbon/docker-compose.yml hardcodes `archive_mode=on` and
//   `archive_command=bash /etc/postgresql/wal-archive.sh %p` in the db
//   container's `command:`. A promoted standby runs the SAME image/command,
//   so it starts archiving WAL on the new timeline immediately after promotion.
//   No extra step is needed.
//   WALG_S3_PREFIX_BASE is derived from S3_BACKUP_BUCKET + PROJECT_NAME (see
//   docker-compose.yml) and is identical on both nodes — same .env is
//   deployed to both servers via setupServerFiles — and both nodes hold one
//   database (one system identifier), so walg-env.sh resolves the same
//   lineage folder on either. The WAL timeline is therefore
//   continuous across failover: pre-promotion WAL is on TL1, post-promotion WAL
//   is on TL2, both under the same S3 prefix.
//   Note: a PostgreSQL standby with archive_mode=on does NOT archive while it is
//   in recovery — only the primary archives. There is no double-archive risk
//   before failover.
//
// Invariant 2 — backup guard means only the active primary backs up.
//   carbon/backup/compose-backup.sh checks `pg_is_in_recovery()='f'` before
//   calling `wal-g backup-push` (and self-skips with exit 0 when no S3 backup
//   target / credentials are configured). Before failover: standby cron is a
//   no-op; primary cron backs up. After failover: promoted standby cron backs
//   up; old primary (if still alive) is now a standby, so its cron is a no-op.
//   The scheduled backup cron is installed on BOTH nodes at the end of the
//   compose-ha deploy (see the setupComposeBackupCron fan-out after
//   replication verification in effects/compose-ha.js). The standby's cron is a guarded no-op until it is promoted —
//   installing on both means the survivor always has the cron after a failover,
//   so scheduled backups don't silently stop when DNS flips to the standby.
//
// Invariant 3 — restore seeds the primary; standby is REBUILT afterward.
//   compose restore (restoreCompose in compose/index.js) rewinds the primary's
//   data directory and replays WAL from S3. A standby that was streaming from the
//   old (pre-restore) primary then has WAL *ahead* of the restored primary's LSN
//   and CANNOT resume streaming — PG would reject it with "requested timeline
//   does not contain minimum recovery point" (timeline divergence). The correct
//   post-restore sequence is:
//     1. Restore the primary (restoreCompose → backup-fetch + archive recovery).
//     2. Re-seed the standby via configureStandbyReplication (pg_basebackup
//        from the now-restored primary). This wipes the diverged standby state
//        and brings it in sync with the new primary timeline.
//   This is wired in restore.js:runComposeRestore — after restoreCompose on the
//   primary, it re-runs configureStandbyReplication against the standby whenever
//   deployMode === 'compose-ha' (skipped for single-region compose, which has no
//   standby). configureStandbyReplication is exported from this file for that.

/**
 * Build the compose replication overlay (`docker-compose.replication.yml`) for
 * ONE node, with that node's own WireGuard tunnel IP baked into the relay.
 *
 * Two pieces:
 *   1. `db` publishes the raw replication port (REPL_PORT=5433 → container 5432)
 *      so the local socat relay has a plaintext postgres to forward to. It is
 *      the one replication port both HA modes share (replication.js); the host
 *      firewall never opens it, so the relay below is its only way in.
 *   2. `repl-gateway` — a socat relay on the HOST network namespace (so it sees
 *      the host's `wg0`, brought up by exchangeAndBringUpTunnel) that binds this
 *      node's OWN tunnel IP (`selfWgIp:REPL_GATEWAY_PORT`) and forwards to the
 *      local db (`127.0.0.1:REPL_PORT`). Binding the tunnel IP (not 0.0.0.0)
 *      means the relay is reachable ONLY over wg0 — never on the public IP — so
 *      it needs no firewall rule of its own. NO `NET_ADMIN`/in-container
 *      WireGuard: the tunnel lives on the host, the container is a pure relay.
 *      `restart: unless-stopped` so a transient socat exit self-heals.
 *
 * Each node self-exposes its LOCAL db at `<self-tunnel-ip>:REPL_GATEWAY_PORT`,
 * which makes the transport symmetric for failover: whichever node is currently
 * standby dials the current primary's tunnel IP over wg0 (docker bridge → host
 * wg0), and the promoted node already exposes its db on its own tunnel IP.
 *
 * The socat image is pinned rather than floating: this
 * container relays Postgres replication over the WireGuard tunnel, and an
 * untagged `alpine/socat` meant each node cached whatever `:latest` resolved to
 * on ITS first pull, so two nodes in one HA pair could run different builds.
 *
 * Pulled from our ghcr mirror (socatImageRef, src/lib/images.js), pinned by
 * tag AND upstream's amd64 digest, so neither a retagged tag nor a Docker Hub
 * rate limit can reach a node, and both nodes run the one ref the deploy
 * resolved.
 *
 * @param {string} selfWgIp - this node's WireGuard tunnel IP, from its BIRTH stack
 *   (wgIpOf): it never changes with the node's role, so a failover never
 *   rewrites this overlay or recreates the serving primary's db (R11)
 * @returns {string} the YAML overlay content
 */
export function buildReplicationOverlay(selfWgIp) {
  return `services:
  db:
    ports:
      - "${REPL_PORT}:5432"
  repl-gateway:
    image: ${socatImageRef()}
    network_mode: host
    restart: unless-stopped
    command:
      - "TCP-LISTEN:${REPL_GATEWAY_PORT},bind=${selfWgIp},fork,reuseaddr"
      - "TCP:127.0.0.1:${REPL_PORT}"
`;
}

/**
 * Configure the primary PostgreSQL server for streaming replication.
 *
 * 1. Bring up the point-to-point WireGuard tunnel (host wg0, UDP 51821) between
 *    the two nodes and start the primary's `repl-gateway` socat relay
 * 2. Create a dedicated replication user
 * 3. Allow replication from the WireGuard tunnel subnet in pg_hba.conf (plain
 *    `host` — WireGuard encrypts the wire, so Postgres doesn't also need TLS)
 *
 * The db is never restarted: wal_level, max_wal_senders and the rest of the
 * replication settings are on the db command line (carbon/docker-compose.yml),
 * so the primary that is serving traffic keeps serving through a deploy.
 */
export async function configurePrimaryReplication(
  primaryIp,
  standbyIp,
  sshKeyPath,
  projectName,
  { tunnel } = {},
) {
  // Establish the WireGuard replication transport. Keys are generated on-node
  // (private key never leaves the node); only the derived public keys transit
  // the orchestrator. Endpoints/SSH targets are the two VPS PUBLIC IPs. This
  // must run BEFORE starting the socat relay, since the relay binds the tunnel
  // IP (10.99.0.x) which only exists once `wg0` is up.
  // A deploy that started the tunnel early passes its promise: await it, so a
  // failure surfaces here with its own message. Without one (restore, scale,
  // every other caller) the tunnel runs here, as it always did.
  await (tunnel ?? exchangeAndBringUpTunnel({ primaryIp, standbyIp, sshKeyPath }));

  await ensurePrimaryReplicationAccess(primaryIp, sshKeyPath, projectName);

  // No app-layer TLS. Replication runs over the WireGuard tunnel (brought up
  // above), which encrypts the wire, so Postgres itself speaks plaintext — the
  // retired verify-ca transport's cert install + `ALTER SYSTEM SET ssl='on'`
  // are gone (public-IP-era plumbing).
}

/**
 * The primary side of replication that needs no restart: start this node's
 * `repl-gateway` on its own tunnel address, create or update the `replicator`
 * role and the `vibecarbon_standby_slot` physical slot, and admit replication
 * in pg_hba (applied with `pg_reload_conf()`). Run on whichever node is the
 * ROLE primary: `configurePrimaryReplication` on a first deploy, and the
 * role-aware compose-HA reconverge on a promoted node, whose db must never be
 * restarted (it is serving).
 *
 * @param {string} primaryIp - the role primary's public IP
 * @param {string} sshKeyPath
 * @param {string} projectName
 */
export async function ensurePrimaryReplicationAccess(primaryIp, sshKeyPath, projectName) {
  const remoteDir = `/opt/${projectName}`;
  // Start the primary's repl-gateway (socat, host netns). The overlay file was
  // written to the node earlier in the deploy flow; `up -d repl-gateway` binds
  // this node's own tunnel address (its overlay's selfWgIp, from wgIpOf) on
  // REPL_GATEWAY_PORT → 127.0.0.1:REPL_PORT now that wg0 exists.
  await sshRunChecked(
    primaryIp,
    sshKeyPath,
    `cd ${remoteDir} && ${VC_COMPOSE} up -d repl-gateway 2>&1`,
    { timeout: 60_000, what: "primary's repl-gateway start" },
  );
  // replPassword is generated at create time from crypto.randomBytes and is
  // restricted to base64url characters — no shell escaping needed.
  // Read from process.env first (CI), then the project's .env, the file
  // every mode ships (readReplPassword).
  const replPassword = readReplPassword();
  if (!replPassword) {
    throw new Error(
      "REPL_PASSWORD is not set in your shell or in the project's .env file. HA deploys need the replication password written there when the project was created.",
    );
  }

  // Create or update replication user + physical replication slot.
  //
  // Without a replication slot, the standby's WAL follow position isn't
  // persisted on the primary — if the standby falls behind by more than
  // `wal_keep_size` (512MB), primary recycles WAL segments and streaming
  // breaks silently. The standby keeps appearing "up" but stops receiving
  // updates. A physical slot (vibecarbon_standby_slot) tells primary to
  // hold WAL until the standby confirms receipt, closing the drift
  // window.
  //
  // The SQL (which embeds the replication password) is piped to psql via STDIN
  // (`input:`), so it never appears in argv / the ssh command string / the
  // remote shell's /proc/cmdline. `docker compose exec -T` forwards our stdin
  // straight into psql. primaryReplicationSql silences the statement log for
  // the session and keeps the password out of any DO block, so a failure
  // (a write-fenced primary, say) cannot put it in the db log, which reaches
  // Loki.
  const createRoleSql = primaryReplicationSql(replPassword);
  await sshRunChecked(
    primaryIp,
    sshKeyPath,
    `cd ${remoteDir} && ${VC_COMPOSE} exec -T db psql -U postgres -d postgres`,
    { timeout: 30_000, input: createRoleSql, what: 'replicator role + replication slot creation' },
  );

  // Update pg_hba.conf to allow replication from the WireGuard tunnel subnet
  // (WG_SUBNET_CIDR) AND from the db container's docker network subnet(s).
  //
  // WHY the bridge subnet: the replication connection is relayed — standby db
  // → host wg0 → primary socat (host netns) → 127.0.0.1:5433 published port →
  // docker-proxy NAT into the db container — so the primary's postgres sees
  // the PROJECT NETWORK'S BRIDGE GATEWAY as the source, not a tunnel IP (same
  // NAT-source class as the k8s pod-CIDR RCA 2026-07-06; the pg_isready probe
  // cannot catch this — it never authenticates, so it sails through pg_hba).
  // Resolve the db container's ACTUAL network subnets live via docker
  // inspect; fall back to docker's default-address-pool supernet
  // (172.16.0.0/12) only if resolution yields nothing.
  //
  // Security: bridge subnets are host-internal, non-routable sources; the only
  // cross-host path into them remains the WireGuard tunnel (UDP 51821, peer-
  // scoped firewall), and auth remains scram-sha-256 with the per-deploy
  // random REPL_PASSWORD.
  //
  // Resolve the hba path at runtime via SHOW hba_file rather than assuming
  // one. Our postgres:17 image keeps it at $PGDATA/pg_hba.conf, but the
  // previous image overrode it to /etc/postgresql/pg_hba.conf, and appending to
  // a file postgres never reads rejects every replication connection with "no
  // pg_hba.conf entry" (RCA: compose-ha 2026-05-01 fanout12). Appends are
  // idempotent (grep -qxF) so re-deploys / failover re-seeds don't grow the
  // file.
  const netOut = await sshRun(
    primaryIp,
    sshKeyPath,
    `cd ${remoteDir} && for NET in $(docker inspect -f '{{ range $k,$v := .NetworkSettings.Networks }}{{ $v.NetworkID }} {{ end }}' $(${VC_COMPOSE} ps -q db)); do ` +
      `docker network inspect -f '{{ range .IPAM.Config }}{{ .Subnet }} {{ end }}' "$NET"; done`,
    { timeout: 30_000 },
  );
  const ipv4Cidr = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\/\d{1,2}$/;
  const resolvedSubnets = [
    ...new Set(
      (typeof netOut === 'string' ? netOut : '')
        .split(/\s+/)
        .map((s) => s.trim())
        .filter((s) => ipv4Cidr.test(s)),
    ),
  ];
  const bridgeCidrs = resolvedSubnets.length > 0 ? resolvedSubnets : ['172.16.0.0/12'];
  const hbaLines = buildReplicationHbaLines([WG_SUBNET_CIDR, ...bridgeCidrs]);
  const hbaAppendCmds = hbaLines
    .map((l) => `grep -qxF '${l}' $HBA_FILE || echo '${l}' >> $HBA_FILE`)
    .join('; ');
  const hbaOut = await sshRun(
    primaryIp,
    sshKeyPath,
    `cd ${remoteDir} && HBA_FILE=$(${VC_COMPOSE} exec -T db psql -U postgres -d postgres -tAc 'SHOW hba_file;' | tr -d '[:space:]') && ` +
      `${VC_COMPOSE} exec -T db sh -c "${hbaAppendCmds}; ` +
      `psql -U postgres -d postgres -tAc 'SELECT pg_reload_conf();'"`,
    { timeout: 15_000 },
  );
  if (hbaOut === false) {
    // sshRun returns false on failure (it never throws). Without this check a
    // failed hba update surfaces only as the reseed's pg_basebackup FATAL
    // minutes later.
    throw new Error(
      `configurePrimaryReplication: updating pg_hba on ${primaryIp} failed; replication ` +
        `connections would be rejected with "no pg_hba.conf entry".`,
    );
  }
}

/**
 * What a compose-ha cold deploy says when the STANDBY's db cannot be read:
 * the manual rebuild (docs/technical.md, "Rebuilding a compose-ha standby
 * whose db cannot start"). On the standby server only, the db container and
 * its volume go; the deploy's compose up creates a fresh volume (initdb, its
 * own system identifier) and the cold reseed seeds it from the primary, the
 * path a new standby server takes. The container is `<project>-db`
 * (container_name) and the volume `<project>_db_data` (the compose project is
 * the /opt/<project> directory, volume db_data).
 *
 * @param {string} projectName
 * @param {string} [envName]
 * @returns {string}
 */
function composeStandbyDbRebuildHint(projectName, envName) {
  return (
    "If the standby's postgres cannot start at all (a crash loop, a damaged data directory), " +
    'rebuild its db on the STANDBY server (never the primary) with ' +
    `\`docker rm -f ${projectName}-db\` then \`docker volume rm ${projectName}_db_data\` and then ` +
    `\`vibecarbon deploy ${envName || '<env>'}\` seeds it from the primary (docs/technical.md, ` +
    '"Rebuilding a compose-ha standby whose db cannot start")'
  );
}

/** How long the compose lineage read waits for a just-recreated db to accept connections. */
const COMPOSE_LINEAGE_READY_WAIT_S = 60;

/**
 * One compose node's db lineage (standby-lineage.js DB_LINEAGE_SQL), read in
 * its db container after one bounded wait for postgres to accept TCP
 * connections (a db the deploy just recreated may still be starting; a
 * first-boot temporary init server is socket-only, so only the real server
 * passes). A condition poll with a deadline, never a retry. Unread parts are
 * null; it never throws.
 *
 * @param {string} ip
 * @param {string} sshKeyPath
 * @param {string} projectName
 * @param {{ run?: typeof sshRun }} [deps]
 * @returns {Promise<ReturnType<typeof parseDbLineage> & { dbReady: boolean|null }>}
 */
export async function readComposeDbLineage(ip, sshKeyPath, projectName, { run = sshRun } = {}) {
  const inner =
    `vc_ready=0; vc_i=0; while [ "$vc_i" -lt ${COMPOSE_LINEAGE_READY_WAIT_S} ]; do ` +
    'if pg_isready -q -h 127.0.0.1 -U postgres; then vc_ready=1; break; fi; ' +
    'vc_i=$((vc_i + 1)); sleep 1; done; ' +
    `printf 'ready=%s\\n' "$vc_ready"; ` +
    `printf 'lineage=%s\\n' "$(psql -U postgres -d postgres -tAc '${DB_LINEAGE_SQL}' 2>/dev/null)"`;
  const out = await run(
    ip,
    sshKeyPath,
    `cd /opt/${projectName} && ${VC_COMPOSE} exec -T db sh -c ${shEscape(inner)}`,
    { timeout: (COMPOSE_LINEAGE_READY_WAIT_S + 60) * 1000 },
  );
  const text = typeof out === 'string' ? out : '';
  const ready = /^ready=(.*)$/m.exec(text)?.[1]?.trim();
  return {
    dbReady: ready === '1' ? true : ready === '0' ? false : null,
    ...parseDbLineage(/^lineage=(.*)$/m.exec(text)?.[1] ?? ''),
  };
}

/**
 * The compose twin of the k8s cold reseed's lineage check
 * (assertStandbyNotPromotedOutside, k8s/ha/index.js), over the same verdict
 * (standby-lineage.js): a standby promoted outside the CLI is never
 * overwritten, unless it is exactly the copy `failover -abort` recorded as
 * discardable. Throws before anything is staged or stopped.
 *
 * @param {object} o
 * @param {ReturnType<typeof parseDbLineage> & { dbReady?: boolean|null }} o.target the standby's lineage
 * @param {ReturnType<typeof parseDbLineage>} o.source the primary's lineage
 * @param {string} o.standbyIp
 * @param {string} o.primaryIp
 * @param {string} o.projectName
 * @param {string} [o.envName]
 * @param {object|null} [o.discardable] the env's ha.discardableStandby
 * @returns {'standby'|'fresh'|'retired'|'discardable'}
 */
export function assertComposeStandbyNotPromotedOutside({
  target,
  source,
  standbyIp,
  primaryIp,
  projectName,
  envName,
  discardable = null,
}) {
  const verdict = standbyLineageVerdict({ target, source, standbyIp, discardable });
  const env = envName || '<env>';
  if (verdict === 'target-unread') {
    const why =
      target?.dbReady === false
        ? `its db did not accept connections within ${COMPOSE_LINEAGE_READY_WAIT_S}s`
        : `its recovery state, system identifier and timeline could not be read`;
    throw new Error(
      `reseed refused: the standby ${standbyIp} is not proven in recovery and ${why}, so it ` +
        'cannot be told apart from a primary promoted outside vibecarbon. Nothing was staged or ' +
        `stopped. Check that its db answers (ssh root@${standbyIp} 'cd /opt/${projectName} && ` +
        `${VC_COMPOSE} exec -T db psql -U postgres -c "SELECT 1"'), then rerun \`vibecarbon deploy ${env}\`. ` +
        composeStandbyDbRebuildHint(projectName, envName),
    );
  }
  if (verdict === 'source-unread') {
    throw new Error(
      `reseed refused: the primary ${primaryIp}'s system identifier and timeline could not be read, ` +
        `so the standby ${standbyIp} (not in recovery) cannot be proven safe to overwrite. Nothing was ` +
        `staged or stopped. Rerun \`vibecarbon deploy ${env}\` once the primary's db answers.`,
    );
  }
  if (verdict === 'promoted') {
    throw new Error(
      `reseed refused: the standby ${standbyIp} looks promoted outside vibecarbon. It is not in ` +
        `recovery and runs timeline ${target.timeline} of the same database (system identifier ` +
        `${target.systemIdentifier}) as the configured primary ${primaryIp}, which is on timeline ` +
        `${source.timeline}: it has taken writes the primary never saw, and reseeding it would ` +
        'overwrite them. Nothing was staged or stopped. If it should be the primary, adopt it with ' +
        `\`vibecarbon failover ${env}\`; otherwise decide by hand which copy to keep (back it up ` +
        `first), then rerun \`vibecarbon deploy ${env}\`.`,
    );
  }
  return verdict;
}

/**
 * Configure the standby PostgreSQL server as a hot standby replica.
 *
 * 1. Stage pg_basebackup (with standby.signal + primary_conninfo) into a
 *    PGDATA subdir while the standby postgres is still running
 * 2. Resolve the db volume's host path, `docker compose stop db` (host-side)
 * 3. Atomically swap PGDATA on the HOST (shared buildNodePgdataSwapScript)
 * 4. `docker compose start db` and wait (loudly) for recovery mode
 */
export async function configureStandbyReplication(
  standbyIp,
  primaryIp,
  sshKeyPath,
  projectName,
  { primaryHost } = {},
) {
  // The role primary's tunnel address, from its stack identity (wgIpOf). No
  // default: the address follows the node's birth stack, not its role, so a
  // constant here would dial the retired node after a failover (R11).
  if (!primaryHost) {
    throw new Error(
      'configureStandbyReplication: primaryHost is required (the role primary tunnel ' +
        'address, wgIpOf({ stackIdentity }) of its stack)',
    );
  }
  const remoteDir = `/opt/${projectName}`;
  // replPassword is generated at create time from crypto.randomBytes and is
  // restricted to base64url characters — no shell escaping needed.
  // Read from process.env first (CI), then the project's .env, the file
  // every mode ships (readReplPassword).
  const replPassword = readReplPassword();
  if (!replPassword) {
    throw new Error(
      "REPL_PASSWORD is not set in your shell or in the project's .env file. HA deploys need the replication password written there when the project was created.",
    );
  }

  // Ensure the physical replication slot exists on the PRIMARY before the
  // standby streams. configurePrimaryReplication creates it at deploy time, but
  // a wal-g RESTORE overwrites the primary's PGDATA — which includes pg_replslot
  // — so the slot is wiped. The reseeded standby streams through this persistent
  // slot post-swap (primary_slot_name in its auto.conf); without it, it connects
  // and errors `replication slot "vibecarbon_standby_slot" does not exist` and
  // never streams. (The basebackup itself uses a TEMPORARY slot now — see
  // buildStagedBasebackupScript — so it no longer depends on this slot; streaming
  // does.) Idempotent (IF NOT EXISTS), so it's a safe no-op on the deploy path
  // where the slot already exists. RCA 2026-06-01: compose-ha failover after
  // wal-g restore. It also drops a LOST slot (its WAL passed the
  // max_slot_wal_keep_size cap), so this reseed streams through a fresh one.
  const ensureSlotB64 = Buffer.from(ensureReplicationSlotSql()).toString('base64');
  await sshRunChecked(
    primaryIp,
    sshKeyPath,
    `cd ${remoteDir} && echo ${ensureSlotB64} | base64 -d | ${VC_COMPOSE} exec -T db psql -U postgres -d postgres`,
    { timeout: 30_000, what: 'replication-slot re-create on the primary' },
  );

  // Start the standby's repl-gateway (socat, host netns). The tunnel (host wg0)
  // is already up — configurePrimaryReplication brought it up on both nodes at
  // deploy time, and it persists across the restore/re-seed re-entry. Binding
  // its own tunnel address on REPL_GATEWAY_PORT self-exposes the standby's LOCAL
  // db over the tunnel so the transport is symmetric after a failover (the
  // promoted standby is then the primary, and the old primary streams from the
  // promoted node's own address).
  await sshRunChecked(
    standbyIp,
    sshKeyPath,
    `cd ${remoteDir} && ${VC_COMPOSE} up -d repl-gateway 2>&1`,
    { timeout: 60_000, what: "standby's repl-gateway start" },
  );

  // 2026-07-06 restructure (same bug class as the k8s reseed fix): the old flow
  // stopped db FIRST, then wiped + swapped PGDATA in-place from a throwaway
  // `docker compose run` container, with primary_conninfo appended as a script
  // tail. Any failure in that window (and sshRun's false-not-throw contract
  // swallowed them all — the old "silent:true makes sshRun THROW" comment
  // predates the async exec migration) left the standby restarting as a plain
  // independent primary with no standby.signal and no conninfo. New flow:
  //   1. STAGE the basebackup while the standby postgres is still RUNNING
  //      (`docker compose exec` into the live db container), into a staging
  //      subdir of PGDATA (on the db volume → same filesystem for an atomic
  //      host-side rename). standby.signal + the explicit primary_conninfo are
  //      written INTO the staging by the shared builder, so everything the
  //      standby needs exists before anything is stopped.
  //   2. Resolve the db volume's host mountpoint (while the container exists).
  //   3. Host-side `docker compose stop db` (with the replication overlay
  //      flags), atomic host-side PGDATA swap (shared buildNodePgdataSwapScript
  //      — same primitive as the k8s node-side swap), `start db`.
  //   4. The existing loud wait-for-recovery probe below.
  // Every step is sentinel-checked (sshRun returns false on failure — it does
  // NOT throw), so a failed stage/stop/swap aborts loudly instead of booting a
  // silently-independent standby.
  //
  // The connection targets the PRIMARY's WireGuard tunnel address
  // (`primaryHost`) on the repl-gateway relay port (REPL_GATEWAY_PORT), NOT the
  // primary's public IP: the standby db container reaches it via the host's wg0
  // (docker bridge → host route → wg0), where the primary's socat relay
  // forwards to the primary db (127.0.0.1:REPL_PORT). Tunnel addresses are bound
  // to the node's BIRTH stack, not its role (exchangeAndBringUpTunnel gives the
  // `-primary` stack's node the first address forever), so after a failover the
  // role primary is the node born as the standby and the caller passes its
  // address (wgIpOf of the role primary's stack). probeFirst aborts cleanly
  // (exit 0, nothing staged, db never stopped) when the primary's gateway is
  // unreachable.
  // Plaintext (no PGSSLMODE/PGSSLROOTCERT) — WireGuard is the encryption layer.
  const stagingDir = '/var/lib/postgresql/data/.reseed_staging';
  const basebackupScript = `${buildStagedBasebackupScript({
    replPassword,
    primaryHost,
    primaryPort: String(REPL_GATEWAY_PORT),
    probeFirst: true,
    swap: false,
    stagingDir,
    // Pin primary_conninfo explicitly in the STAGING dir (last entry in
    // postgresql.auto.conf wins): pg_basebackup -R records a conninfo from the
    // backup connection, but we write our own anyway so it's byte-identical to
    // what the shared builder produces.
    primaryConninfo: buildPrimaryConninfo({
      primaryHost,
      port: REPL_GATEWAY_PORT,
      replPassword,
    }),
    label: 'compose-ha-repl',
  })}
echo COMPOSE_RESEED_STAGED
`;
  // Stage into the RUNNING db container. Use bash, not sh: an image whose
  // /bin/sh is dash rejects `set -o pipefail` and silently neuters every
  // failure check (RCA: compose-ha 2026-05-01 fanout10 failover, previous image).
  // The script (which embeds the replication password in PGPASSWORD +
  // primary_conninfo) is piped to bash via STDIN (`input:`), so it never appears
  // in argv / the ssh command string. `-T` forwards stdin. `|| true` keeps the
  // remote exit 0 so sshRun returns the OUTPUT even on failure (instead of a
  // detail-free `false`) — success/skip/failure is classified via the sentinel
  // marker + the probe's skip message.
  const stageOut = await sshRun(
    standbyIp,
    sshKeyPath,
    `cd ${remoteDir} && ${VC_COMPOSE} exec -T db bash 2>&1 || true`,
    // 300s basebackup budget + the probe's retry budget (12 × 10s ≈ 2 min) —
    // the probe must never eat into the basebackup's transfer window.
    { timeout: 420_000, input: basebackupScript },
  );
  const stageText = typeof stageOut === 'string' ? stageOut : '';
  if (stageText.includes('skipping pg_basebackup')) {
    // probeFirst skip: primary gateway unreachable from the standby db
    // container. Nothing was staged and the db was never stopped — the standby
    // keeps serving its independent postgres. Loud (the caller decides whether
    // to warn-and-continue), and faster than burning the 180s recovery budget.
    throw new Error(
      `configureStandbyReplication: primary's repl-gateway (${primaryHost}:${REPL_GATEWAY_PORT}) ` +
        `is not reachable from the standby db container: pg_basebackup skipped, standby ` +
        `left untouched. Check the WireGuard tunnel (wg show) and the repl-gateway ` +
        `services on both nodes.`,
    );
  }
  if (!hasSentinelLine(stageText, 'COMPOSE_RESEED_STAGED')) {
    throw new Error(
      `configureStandbyReplication: staging the basebackup on ${standbyIp} failed. The ` +
        `standby db is still running on its previous PGDATA (nothing was stopped or ` +
        `swapped).\n--- staging output ---\n${stageText.trim() || '(no output)'}`,
    );
  }

  // Resolve the db volume's HOST mountpoint BEFORE stopping — docker inspect
  // needs the container, and the host-side swap below needs the node-local
  // PGDATA path. `.Source` of the /var/lib/postgresql/data mount is the named
  // volume's _data dir on the host filesystem.
  const volOut = await sshRun(
    standbyIp,
    sshKeyPath,
    `cd ${remoteDir} && docker inspect -f ` +
      `'{{ range .Mounts }}{{ if eq .Destination "/var/lib/postgresql/data" }}{{ .Source }}{{ end }}{{ end }}' ` +
      `"$(${VC_COMPOSE} ps -q db)"`,
    { timeout: 30_000 },
  );
  const pgdataHostPath = typeof volOut === 'string' ? volOut.trim() : '';
  if (!pgdataHostPath.startsWith('/')) {
    throw new Error(
      `configureStandbyReplication: could not resolve the standby db volume's host path ` +
        `(docker inspect returned ${JSON.stringify(pgdataHostPath)}). Refusing to stop the ` +
        `db without a swap target, standby left running on its previous PGDATA.`,
    );
  }

  try {
    // Host-side stop of the db container: compose owns
    // the container lifecycle (never an in-container pg_ctl stop — postgres is
    // the container's PID 1, so that kills the container out from under us).
    // vc-compose, like every other Compose call on the node: the same file set,
    // replication overlay included (walg gotcha: an overlay-less recreate drops
    // the 5433 mapping; stop/start do not recreate, but the set stays one).
    const stopRes = await sshRun(
      standbyIp,
      sshKeyPath,
      `cd ${remoteDir} && ${VC_COMPOSE} stop db`,
      { timeout: 120_000 },
    );
    if (stopRes === false) {
      throw new Error(
        `configureStandbyReplication: '${VC_COMPOSE} stop db' failed on ${standbyIp}, so it ` +
          `refused the host-side PGDATA swap while the db may still be running.`,
      );
    }

    // Atomic host-side swap (shared primitive with the k8s node-side swap):
    // verified staging → three same-filesystem renames; the previous PGDATA
    // survives at <path>.old until the next reseed. No secrets in this script.
    const swapOut = await sshRun(standbyIp, sshKeyPath, 'bash -s 2>&1', {
      timeout: 60_000,
      input: buildNodePgdataSwapScript({ pgdataDir: pgdataHostPath }),
    });
    const swapText = typeof swapOut === 'string' ? swapOut : '';
    if (!hasSentinelLine(swapText, 'RESEED_SWAPPED')) {
      // The stage step verified the staging above, so SKIPPED (or any failure)
      // here means it vanished/corrupted between steps — a real failure. The
      // old PGDATA is untouched (the swap is ordered rename-last).
      throw new Error(
        `configureStandbyReplication: host-side PGDATA swap did not complete on ` +
          `${standbyIp}; the standby keeps its previous PGDATA.\n--- swap output ---\n` +
          `${swapText.trim() || '(no output)'}`,
      );
    }
  } finally {
    // Always start the db back up — on any failure above the previous PGDATA is
    // intact and boots the standby's prior state (sshRun never throws, so this
    // best-effort start cannot mask the in-flight error).
    await sshRun(standbyIp, sshKeyPath, `cd ${remoteDir} && ${VC_COMPOSE} start db`, {
      timeout: 120_000,
    });
  }

  // Verify the standby is in recovery mode.
  //
  // Two independent signals — either is sufficient:
  //   1. standby's pg_is_in_recovery() returns 't' (requires hot_standby on
  //      AND consistent recovery state — can take 60-180s after fresh
  //      basebackup of the primary, especially under fanout-3 load)
  //   2. primary's pg_stat_replication has a row with client_addr matching
  //      this standby AND state in ('streaming','catchup','startup')
  //
  // The standby probe alone is fragile: with hot_standby still applying
  // initial WAL, psql gets "Hot standby mode is disabled / database system
  // is not accepting connections" — sshRun returns false (without
  // silent:true), result becomes empty, the 60s budget burns through, and
  // failover (which calls this function for re-seed) hard-fails with
  // "did not enter recovery mode" even though the standby is fine.
  //
  // RCA: compose-ha 2026-05-01 fanout13 — replication was actively
  // streaming (verifyReplication on the primary saw "Streaming replication
  // active") but failover's re-seed still aborted because the standby's
  // psql probe returned empty for the entire 60s. Bumped the budget to
  // 180s and added the primary-side signal.
  const PROBE_BUDGET_S = 180;
  const PROBE_INTERVAL_S = 3;
  let lastProbeResult = '';
  let lastPrimarySignal = '';
  for (let i = 0; i < PROBE_BUDGET_S / PROBE_INTERVAL_S; i++) {
    try {
      const result = await sshRun(
        standbyIp,
        sshKeyPath,
        `cd ${remoteDir} && ${VC_COMPOSE} exec -T db psql -U postgres -d postgres -tAc 'SELECT pg_is_in_recovery()'`,
        { timeout: 10_000 },
      );
      lastProbeResult = typeof result === 'string' ? result.trim() : '';
      if (lastProbeResult === 't') return true;
    } catch {
      // Retry — database may still be applying initial WAL, hot_standby off
    }
    try {
      const primaryResult = await sshRun(
        primaryIp,
        sshKeyPath,
        `cd ${remoteDir} && ${VC_COMPOSE} exec -T db psql -U postgres -d postgres -tAc "SELECT state FROM pg_stat_replication WHERE client_addr = '${standbyIp}'::inet"`,
        { timeout: 10_000 },
      );
      lastPrimarySignal = typeof primaryResult === 'string' ? primaryResult.trim() : '';
      if (
        lastPrimarySignal === 'streaming' ||
        lastPrimarySignal === 'catchup' ||
        lastPrimarySignal === 'startup'
      ) {
        return true;
      }
    } catch {
      // Retry
    }
    await new Promise((r) => setTimeout(r, PROBE_INTERVAL_S * 1000));
  }

  throw new Error(
    `configureStandbyReplication: standby ${standbyIp} did not enter recovery mode ` +
      `within ${PROBE_BUDGET_S}s after pg_basebackup. Last standby pg_is_in_recovery() = ` +
      `${JSON.stringify(lastProbeResult)}, last primary pg_stat_replication.state for this ` +
      `standby = ${JSON.stringify(lastPrimarySignal)}. SSH in and check: cd ${remoteDir} && ` +
      `${VC_COMPOSE} exec db psql -U postgres -d postgres -tAc 'SELECT pg_is_in_recovery()' and ` +
      `ls /var/lib/postgresql/data/standby.signal`,
  );
}

// ============================================================================
// FIREWALL: OPEN REPLICATION PORT BETWEEN SERVERS
// ============================================================================

/**
 * Open the WireGuard tunnel port (UDP 51821) from the HA peer in UFW.
 *
 * Replication no longer traverses a public TCP port — it runs over a
 * point-to-point WireGuard tunnel between the two nodes' public IPs. The only
 * inbound the peer needs is the WG handshake/data on UDP 51821 (51820 is
 * flannel-wg's in k3s; compose uses 51821 for parity). Scoped to the peer's IP,
 * never the public internet. The raw replication port (5433) is no longer
 * exposed to the peer at the host firewall — the socat relay binds the tunnel
 * IP and is reachable only over wg0.
 *
 * The allow follows the CURRENT peer: every other 51821/udp allow (an old
 * peer after a server replacement or role swap) is deleted first, see
 * ufwWireguardPeerCommands.
 */
export async function openWireguardPortUfw(ip, peerIp, sshKeyPath) {
  const status = await sshRunAsync(ip, sshKeyPath, 'ufw status', { timeout: 15_000 });
  for (const command of ufwWireguardPeerCommands(String(status ?? ''), peerIp)) {
    await sshRunAsync(ip, sshKeyPath, command, { timeout: 15_000 });
  }
}

/**
 * The UFW commands that make the current peer the only source allowed on
 * udp/51821: one `ufw delete` per other 51821/udp allow listed in
 * `ufw status` (an old peer after a server replacement or role swap, or an
 * any-source allow), then the peer's allow. `ufw allow` is idempotent, so the
 * current peer's rule is re-added harmlessly and never deleted.
 *
 * Every source parsed from the status output is validated before it reaches a
 * command; an unrecognized one throws instead of leaving a rule we cannot read.
 * @param {string} ufwStatus - `ufw status` output from the node.
 * @param {string} peerIp - The current peer's public IPv4.
 * @returns {string[]}
 */
function ufwWireguardPeerCommands(ufwStatus, peerIp) {
  const deletes = new Set();
  for (const line of ufwStatus.split('\n')) {
    const m = line.match(/^51821\/udp(\s+\(v6\))?\s+ALLOW(?:\s+IN)?\s+(\S+)/);
    if (!m) continue;
    const source = m[2];
    if (source === 'Anywhere') {
      deletes.add('ufw delete allow 51821/udp');
      continue;
    }
    const [addr, prefix] = source.split('/');
    if (!isIP(addr) || (prefix !== undefined && !/^\d{1,3}$/.test(prefix))) {
      throw new Error(`ufw lists a 51821/udp allow from an unrecognized source: ${source}`);
    }
    if (source === peerIp) continue;
    deletes.add(`ufw delete allow from ${source} to any port 51821 proto udp`);
  }
  return [...deletes, `ufw allow from ${peerIp} to any port 51821 proto udp`];
}

/**
 * Open the WireGuard tunnel port (UDP 51821) scoped to the peer's IP on a
 * server's Hetzner Cloud firewall. UFW alone isn't enough — the Cloud Firewall
 * sits in front of the host and drops the packet before it ever reaches UFW.
 * Without this, the WG handshake from the peer never lands, the tunnel never
 * comes up, and pg_basebackup over the relay times out.
 *
 * The bootstrap writer, as openReplicationFirewallForPeers is k8s-ha's: every
 * compose program but Vultr's declares this rule from the peer's RECORDED
 * address (replicationPeerIpFor), so a later up keeps it, but the first
 * deploy's ups run before either peer is on record, and a scale or a
 * reconverge replaces a server, so its peer's address changes. This writes the
 * rule then and is a no-op otherwise. On Vultr it is the rule's only writer
 * (vultr-compose.js). Called after both stacks are up. Uses the provider's
 * own buildReplicationFirewallRules (see BaseProvider's doc — moved onto the
 * provider class since the rule-JSON shape is provider wire knowledge) so
 * compose-ha and k8s-ha compute the exact same rule set for a given provider
 * (peer-scoped udp/51821 + Hetzner's scrub of stale tcp 5432/5433/30432 rules
 * from the retired public-IP TLS transport).
 *
 * Idempotent: buildReplicationFirewallRules returns null when the rule already
 * exists and no stale rules remain. Non-fatal on error — the deploy continues
 * with a warning; HA replication just won't work until 51821 is open (B0-1:
 * previously the docstring claimed this but any throw aborted the deploy
 * through haSetupServerFiles' bare Promise.all, and a non-2xx set_rules was
 * silently swallowed — both now land in the warning path).
 */
export async function openWireguardPortHetznerFirewall(serverName, peerIp, provider) {
  if (!provider) return;
  const firewallName = `${serverName}-firewall`;
  try {
    const firewall = await provider.findFirewallByName(firewallName);
    if (!firewall) return;
    const updatedRules = provider.buildReplicationFirewallRules(firewall, peerIp);
    if (!updatedRules) return; // already correct
    // The read the rules were built from: Vultr deletes only what it held.
    await provider.setFirewallRules(firewall.id, updatedRules, firewall);
  } catch (err) {
    p.log.warn(
      `Could not open WireGuard port 51821 on cloud firewall ${firewallName}: ${err.message}. ` +
        `HA replication won't work until UDP 51821 is open to the peer.`,
    );
  }
}

/**
 * Check whether the primary server is reachable and its Postgres accepting
 * connections. Short timeout — the failover flow needs to decide in seconds
 * whether to attempt a re-seed or skip it and promote with current state.
 *
 * Returns true only when both the SSH connection works AND Postgres inside
 * the db container reports ready. A firewall-level reachable + Postgres-
 * unhealthy state should be treated the same as unreachable, since a
 * re-seed would stall.
 */
async function isPrimaryReachable(primaryIp, sshKeyPath, remoteDir) {
  try {
    const result = await sshRun(
      primaryIp,
      sshKeyPath,
      `cd ${remoteDir} && ${VC_COMPOSE} exec -T db pg_isready -h 127.0.0.1 -U postgres -t 3`,
      { timeout: 10_000 },
    );
    return result?.includes('accepting connections') ?? false;
  } catch {
    return false;
  }
}

// ============================================================================
// DESTROY
// ============================================================================

/**
 * Destroy a Compose HA environment (both VPS, firewalls, SSH keys, DNS/LB)
 *
 * EVERY delete below runs under `Promise.allSettled` on purpose: one refusal
 * must not strand the rest of the teardown. What changed is that the
 * settlements are no longer DISCARDED. They are collected and returned, because
 * `allSettled` + a caller that never inspected the results is precisely how a
 * compose-ha destroy could leave both servers, three firewalls and the shared
 * SSH key running and still report "Compose HA environment destroyed" with exit
 * 0 (the 2026-07-22 leak class). destroy.js folds the returned verdicts into
 * its leak report and exit code.
 *
 * @param {object} options
 * @param {string} options.projectName
 * @param {string} options.environment
 * @param {object} options.envConfig
 * @param {string[]} [options.healthChecks] - the deploy's health checks, by name
 *   (destroy's planDestroyTargets)
 * @param {string} options.providerToken
 * @param {Function} [options.onProgress]
 * @returns {Promise<{ leaks: Array<{ resourceClass: string, resource: string, reason: string }> }>}
 *   One entry per resource this teardown could not confirm gone. Empty on a
 *   clean teardown.
 */
export async function destroyComposeHA(options) {
  const {
    projectName,
    environment,
    envConfig,
    healthChecks = [],
    providerToken,
    onProgress = () => {},
  } = options;

  const sshKeyPath = sshKeyPathFor(environment);
  const provider = new (providerFor(envConfig))(providerToken);

  /** @type {Array<{ resourceClass: string, resource: string, reason: string }>} */
  const leaks = [];
  const noteLeak = (resourceClass, resource, reason, hint) =>
    leaks.push({ resourceClass, resource, reason, ...(hint && { hint }) });

  // Stop compose services on both servers in parallel
  onProgress('Stopping services on all servers...');
  if (existsSync(sshKeyPath)) {
    await Promise.allSettled(
      (envConfig.servers || [])
        .filter((s) => s.ip)
        .map((server) =>
          sshRunAsync(
            server.ip,
            sshKeyPath,
            `cd /opt/${projectName} && ${VC_COMPOSE} down -v --remove-orphans 2>/dev/null; rm -rf /opt/${projectName}`,
            { timeout: 120_000, ignoreError: true },
          ),
        ),
    );
  }

  // Delete both VPS in parallel.
  //
  // Hetzner's DELETE /servers/{id} is async: it returns 202 immediately
  // and the actual VM removal continues for several seconds afterwards.
  // The previous code only awaited the 202 — Pulumi state was wiped
  // moments later when the S3 bucket got deleted, then compose-ha
  // restore re-ran the deploy with a fresh Pulumi stack and tried to
  // create a server with the same `${projectName}-${environment}-primary`
  // name. Hetzner rejected with HTTP 409 'server name is already used
  // (uniqueness_error)' because the old VM was still draining
  // (observed in compose-ha restore matrix runs).
  //
  // provider.deleteServer(id, {waitUntilGone: true}) (C10a) issues the
  // DELETE and then polls GET /servers/{id} itself until it returns 404
  // (90s budget, 2s interval — same numbers this file used inline before).
  // Running one such call per server under Promise.allSettled is
  // concurrency-equivalent to the old batch-DELETE-then-shared-poll-loop:
  // both dispatch every server's DELETE immediately and both cap total wall
  // time at ~90s regardless of server count. A rejected deleteServer (a
  // non-404 DELETE error) is swallowed by allSettled exactly as the old
  // `.catch(() => {})` on the DELETE swallowed it — the caller never
  // inspects settlement results either way.
  onProgress('Deleting VPS...');
  const serversToDelete = await resolveHaServers({
    projectName,
    environment,
    envConfig,
    provider,
  });
  if (serversToDelete.length > 0) {
    onProgress('Waiting for VPS deletion to complete...');
  }
  const serverOutcomes = await Promise.allSettled(
    serversToDelete.map((server) =>
      provider.deleteServer(server.id, {
        waitUntilGone: true,
        // A billed resource the delete left behind (Scaleway's detached SBS
        // volumes) is a leak line like the rest.
        onLeftover: (line) => leaks.push(line),
      }),
    ),
  );
  serverOutcomes.forEach((outcome, index) => {
    if (outcome.status !== 'rejected') return;
    const server = serversToDelete[index];
    noteLeak(
      'server',
      `${server.name ?? `id ${server.id}`}${server.name ? ` (id ${server.id})` : ''}`,
      `delete failed: ${outcome.reason?.message ?? outcome.reason}`,
    );
  });

  // Delete firewalls — delete matching in parallel.
  // The Pulumi program (hetzner-compose.js) names firewalls
  //   `${projectName}-${stackEnv}-firewall`
  // where stackEnv is `${environment}-primary` or `${environment}-standby`
  // (set by the compose-ha deploy in effects/compose-ha.js). Earlier the names tried below were
  // `vibecarbon-${projectName}-${environment}[-primary|-standby]` — none of
  // those match what Pulumi created, so destroy left every firewall behind
  // and the next deploy hit "name is already used (uniqueness_error)" on
  // pulumi up. Match the actual Pulumi naming convention.
  //
  // provider.deleteFirewallByName(name) (C10a) does the detach-then-poll
  // dance this file used to do inline: looks up the firewall by its exact
  // `?name=` (no pagination concern), detaches any still-attached servers
  // (server deletion above is async, so the firewall can still be
  // `applied_to` a deleting server when we hit DELETE — a 409 there means
  // "still attached", which the old `.catch(() => {})` on the DELETE was
  // silently swallowing, leaving the firewall behind and the next re-deploy
  // hitting "name is already used (uniqueness_error)" on Pulumi up), then
  // polls DELETE until it actually removes it. Its richer
  // {deleted, everExisted, apiError} return is now READ: `apiError` is exactly
  // the "delete never confirmed" case that leaves a firewall behind and fails
  // the NEXT deploy with uniqueness_error, and it used to be discarded here.
  onProgress('Deleting firewalls...');
  const fwNames = [
    `${projectName}-${environment}-primary-firewall`,
    `${projectName}-${environment}-standby-firewall`,
    `${projectName}-${environment}-firewall`,
  ];
  const fwOutcomes = await Promise.allSettled(
    fwNames.map((name) => provider.deleteFirewallByName(name)),
  );
  fwOutcomes.forEach((outcome, index) => {
    const name = fwNames[index];
    if (outcome.status === 'rejected') {
      noteLeak('firewall', name, `delete threw: ${outcome.reason?.message ?? outcome.reason}`);
      return;
    }
    // `everExisted: false` is the normal case for two of these three names —
    // only one naming convention matches any given deploy. Not a leak.
    if (outcome.value?.apiError) {
      noteLeak('firewall', name, `delete did not complete: ${outcome.value.apiError.message}`);
    }
  });

  // Delete the SSH key, then DNS (in that order; see below)
  onProgress('Cleaning up resources...');
  await Promise.allSettled([
    // SSH key deletion. The compose-ha deploy creates a SHARED ssh key named
    //   `${projectName}-${environment}-key`
    // (effects/compose-ha.js — `provider.createSSHKey(sharedSshKeyName, ...)`)
    // and passes its ID into both Pulumi programs as existingSshKeyId so
    // Pulumi never creates per-cluster keys. The old name pattern here
    // (`vibecarbon-${projectName}-${environment}`) didn't match anything
    // Pulumi or HA actually created — the shared key always leaked.
    //
    // provider.deleteSSHKeyByName(name) (C10a) uses Hetzner's `?name=<exact>`
    // filter instead of listing every key unfiltered/unpaginated and
    // client-side-matching by name (SANCTIONED DEVIATION #2 — RCA-mirror of
    // destroy's 2026-04-27 firewall pagination fix): once the project (or
    // e2e matrix) accumulates 25+ ssh keys, the shared key falls off page 1
    // of the old unfiltered `/ssh_keys` list and destroy silently no-ops on
    // it, leaking the key. False on no match. It can throw: on Scaleway
    // when SCALEWAY_DEFAULT_PROJECT_ID is not set (its listing refuses,
    // since a key can see other projects' keys too), and on any provider
    // when a request fails outright. The catch below records the key as a
    // leak.
    (async () => {
      const sshKeyName = `${projectName}-${environment}-key`;
      try {
        await provider.deleteSSHKeyByName(sshKeyName);
      } catch (error) {
        // Non-fatal for the rest of the teardown, but never silent: this key is
        // created OUTSIDE Pulumi, so nothing else will ever reap it.
        noteLeak('ssh-key', sshKeyName, `delete failed: ${error.message}`);
      }
    })().then(() =>
      // DNS goes only after the shared key (the last compute resource) is gone:
      // never delete a record while anything that could still validate or serve
      // it is alive.
      // DNS resource deletion (ownership-filtered — only records pointing at
      // this env's server IPs are removed; shared zones keep their other
      // tenants' records intact). Registry-driven: every DNS_PROVIDERS backend
      // exposes deleteApexAndWildcard (root + wildcard — M3 Task 9i: deploy
      // creates both records, so destroy must delete both, or the wildcard
      // orphans at a released IP). Token resolution is env-first under the
      // same-token rule; a missing token is a LEAK entry, never a silent skip.
      (async () => {
        const ownedIps = (envConfig.servers || []).map((srv) => srv.ip).filter(Boolean);
        // Nested persisted block first, else the pre-deploy flat binding — a
        // compose-ha deploy that died before its mid-deploy persist leaves
        // only the flat key (same class destroy.js's cleanupDnsRecords covers;
        // observed live 2026-08-08 on the compose-single path).
        const dnsProvider = envConfig.dns?.provider ?? envConfig.dnsProvider;
        if (!hasAutomatedDns(dnsProvider) || !envConfig.domain) return;
        const row = DNS_PROVIDERS[dnsProvider];
        const token = resolveDnsToken(dnsProvider, {
          computeProviderId: providerIdFor(envConfig),
          computeToken: providerToken,
        });
        if (!token) {
          noteLeak(
            'dns-record',
            `${envConfig.domain} (${row.name})`,
            `no ${row.tokenEnv} available for DNS cleanup`,
            dnsRecordsByHandHint(envConfig.domain, row.name),
          );
          return;
        }
        let zoneId = envConfig.dns?.zoneId ?? null;
        try {
          const dns = await getDnsProvider(dnsProvider);
          if (!zoneId) {
            const zone = findZoneForDomain(await dns.getZones(token), envConfig.domain);
            zoneId = zone ? String(zone.id) : null;
            if (!zoneId) return;
          }
          // The 0.0.0.0 warm-up sentinel is always ours to reap — a deploy
          // that died pre-provision leaves records no server ever "owned".
          const { failed } = await dns.deleteApexAndWildcard(token, zoneId, envConfig.domain, [
            ...ownedIps,
            '0.0.0.0',
          ]);
          // A refused delete leaves the record in place, at an address this
          // teardown releases: a leak, by record (a 404 is never one).
          for (const { name, target, reason } of failed) {
            noteLeak(
              'dns-record',
              `${name} → ${target} (${row.name} zone ${zoneId})`,
              `delete refused: ${reason}`,
              dnsRefusedHint(name, row.name),
            );
          }
          if (typeof dns.deleteHealthCheck === 'function') {
            await Promise.allSettled(
              healthChecks.map((name) => dns.deleteHealthCheck(token, zoneId, name)),
            );
          }
        } catch (error) {
          noteLeak(
            'dns-record',
            `${envConfig.domain} (${row.name} zone ${zoneId})`,
            `delete failed: ${error.message}`,
            dnsRecordsByHandHint(envConfig.domain, row.name),
          );
        }
      })(),
    ),
  ]);

  // Clean up local SSH key files
  for (const f of [sshKeyPath, `${sshKeyPath}.pub`]) {
    if (existsSync(f)) {
      try {
        rmSync(f);
      } catch {
        // Non-fatal — a stale local key file leaks nothing billable.
      }
    }
  }

  // `handledServerIds` lets destroy's backstop sweep (lib/destroy/server-sweep.js)
  // tell "a server this teardown already deleted, still showing in a lagging
  // listing" apart from "a server nobody reaped" — without it, listing lag
  // reads as a fresh discovery on every compose-ha destroy.
  return { leaks, handledServerIds: serversToDelete.map((server) => server.id) };
}

// ============================================================================
// FAILOVER
// ============================================================================

/**
 * The app-tier services a compose failover restarts on the new primary
 * (container names are `${projectName}-<svc>`). The app is the only service in
 * the tier that holds database connections: db and traefik are not app-tier,
 * and docker-socket-proxy never touches the database. The serve gate after the
 * restart (failover-flow.js waitForPromotedApiServing) proves the app through
 * its health and ready endpoints; the e2e health check reads this list too.
 */
export const APP_TIER_RESTART_SERVICES = ['app'];

/**
 * Arm the wal-g write-guard on the standby this failover is about to promote:
 * write `primary` into its role file (`/opt/<project>/.vibecarbon-role`, on
 * the host, bound read-only into the db container) and read it back through
 * the one parser (writeComposeWalgRole). Called before the promote, while the
 * standby is still in recovery, where archive_command never runs, so the write
 * is inert until the promote makes it true (D2): the promotion's own .history
 * and .partial files are archived. Nothing restarts.
 *
 * Throws when the role file does not read back `primary`, so the failover
 * aborts before promotion.
 *
 * @param {object} args
 * @param {string} args.promotedIp    the standby about to be promoted
 * @param {string} args.sshKeyPath
 * @param {string} args.projectName
 * @param {{roleRun?: Function}} [args.deps] roleRun: ssh.js's argv sshRun, for tests
 * @returns {Promise<void>}
 */
async function armComposeWalgRole({ promotedIp, sshKeyPath, projectName, deps = {} }) {
  await writeComposeWalgRole({
    ip: promotedIp,
    sshKeyPath,
    projectName,
    role: 'primary',
    run: deps.roleRun,
  });
}

/**
 * PROVE the wal-g write-guard is on the node this failover just promoted. The
 * arm wrote `primary` before the promote (armComposeWalgRole); this reads the
 * role file back and runs the deploy-time backup audit in `requirePrimary`
 * mode, so a promoted node still reading `standby` fails instead of passing
 * as a legitimate skip. It writes nothing and restarts nothing.
 *
 * Returns rather than throws. By the time this runs the standby is already
 * promoted, so there is no half-failover left to prevent: aborting here would
 * strand a promoted database behind un-flipped DNS, which is strictly worse than
 * finishing the failover and reporting loudly that its backups are dead. The
 * caller carries the verdict to the end of the flow and fails the command there.
 *
 * `rolePrimary` says whether the role file read `primary`: until it does,
 * the node's reconcile (standby-scale.sh, the same file) holds the
 * primary-only add-ons at zero.
 *
 * @param {object} args
 * @param {string} args.promotedIp    the new primary (the old standby)
 * @param {string} args.sshKeyPath
 * @param {string} args.projectName
 * @param {object} [args.deps] injected seams for unit tests
 * @returns {Promise<{ok: boolean, error?: Error, rolePrimary?: boolean}>}
 */
export async function auditComposeWalgRole({ promotedIp, sshKeyPath, projectName, deps = {} }) {
  const {
    run = sshRunAsync,
    audit = assertWalgBackupsWorking,
    log = (msg) => p.log.info(msg),
  } = deps;
  const remoteDir = `/opt/${projectName}`;
  let rolePrimary;
  try {
    // One attempt: the DR path must not stretch over a node that does not answer.
    const out = await run(promotedIp, sshKeyPath, composeDbRoleProbeShell(projectName), {
      timeout: 20_000,
      retries: 1,
    });
    const role = roleFileValue(out);
    rolePrimary = role === 'primary';
    if (!rolePrimary) {
      throw new Error(
        role === undefined
          ? `the wal-g role file on ${promotedIp} could not be read`
          : `the wal-g role file on ${promotedIp} reads ${JSON.stringify(role)}, not primary`,
      );
    }
    // requirePrimary: the ONLY reason this audit is here is to catch a promoted
    // node still reading `standby`, which the deploy-time probe treats as a
    // legitimate skip.
    await audit({
      path: 'compose',
      context: 'failover',
      probe: async () => {
        const out = await run(
          promotedIp,
          sshKeyPath,
          `cd ${remoteDir} && ${composeWalgAuditShell({ requirePrimary: true })}`,
          { timeout: WALG_AUDIT_PROBE_TIMEOUT_MS },
        );
        return typeof out === 'string' ? out : '';
      },
    });
    log(`[walg-role] new primary ${promotedIp} is archiving (wal-g role primary, audit passed).`);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err : new Error(String(err)),
      ...(rolePrimary !== undefined && { rolePrimary }),
    };
  }
}

/**
 * POSIX sh that prints `WALG_ROLE_FILE=<role>` for a compose node's role file
 * (`/opt/<project>/.vibecarbon-role/walg-role`), read on the host through the
 * one parser. `<role>` is empty for a missing or unparseable file.
 *
 * @param {string} projectName
 * @returns {string}
 */
function composeDbRoleProbeShell(projectName) {
  return walgRoleReadShell(`/opt/${projectName}/${COMPOSE_WALG_ROLE_HOST_DIR}`);
}

/**
 * The role a composeDbRoleProbeShell answer names: `primary`, `standby`, ''
 * (missing or unparseable), or undefined when the node did not answer.
 *
 * @param {string|false|undefined} out
 * @returns {string|undefined}
 */
function roleFileValue(out) {
  return parseWalgRoleReadBack(out);
}

/**
 * Demote the old primary's wal-g write-guard so the two nodes never write the
 * same canonical WAL prefix at once. Its database keeps running after a
 * failover, out of recovery and still reading `primary`, so without this it
 * carries on pushing WAL into the stream the NEW primary now owns. One host
 * write of `standby` into its role file, read back; nothing restarts.
 *
 * Best-effort by design (an unreachable old primary is the usual reason to
 * fail over) and NEVER called before the old primary's writers are stopped:
 * compose-HA keeps the old primary serving until the promoted node is
 * confirmed, and a node reading `standby` drops every WAL segment it
 * completes.
 *
 * Then it drops the old primary's inactive replication slots: the standby
 * that streamed through them is the new primary, so they would only pin WAL
 * on this node up to the slot cap. A failed drop warns and leaves the verdict.
 *
 * @param {object} args
 * @param {string} args.oldPrimaryIp
 * @param {string} args.sshKeyPath
 * @param {string} args.projectName
 * @param {object} [args.deps] injected seams for unit tests (roleRun: ssh.js's argv sshRun)
 * @returns {Promise<boolean>} whether the demote landed
 */
export async function demoteComposeWalgRole({ oldPrimaryIp, sshKeyPath, projectName, deps = {} }) {
  const {
    run = sshRunAsync,
    roleRun,
    log = (msg) => p.log.info(msg),
    warn = (msg) => p.log.warn(msg),
  } = deps;
  const remoteDir = `/opt/${projectName}`;
  const ip = oldPrimaryIp;
  // DEMOTION_ORDER, as demoteK8sWalgRole (walg-role.js): the role first (the
  // write-guard that stops this node archiving into the new primary's prefix),
  // then the slot drop (only this node's disk). A failed role write skips it.
  try {
    await writeComposeWalgRole({ ip, sshKeyPath, projectName, role: 'standby', run: roleRun });
    log(`[walg-role] old primary ${oldPrimaryIp} demoted to the standby write-guard.`);
  } catch (err) {
    warn(
      `Could not demote the old primary's wal-g write-guard (${oldPrimaryIp}): ${err.message}. ` +
        `If it comes back up it may archive into the same backup prefix as the new primary, ` +
        `\`vibecarbon deploy\` fixes this when it converges the ex-primary to standby. ` +
        slotDropSkippedNote(oldPrimaryIp),
    );
    return false;
  }
  // Nobody streams from the old primary's slot now, and it would pin WAL there
  // up to the slot cap. A db that is down fails the drop: it warns and leaves
  // the demotion verdict alone.
  const slots = await dropInactiveReplicationSlots((sql) =>
    run(oldPrimaryIp, sshKeyPath, `cd ${remoteDir} && ${composeDbPsqlShell(sql)}`, {
      timeout: 30_000,
      retries: 1,
    }),
  );
  if (!slots.ok) warn(slotDropWarning(oldPrimaryIp, slots.error));
  return true;
}

/**
 * `docker compose exec` psql for one statement with no quotes in it (the
 * caller's SQL is wrapped in double quotes for the remote shell).
 *
 * @param {string} sql
 * @returns {string}
 */
function composeDbPsqlShell(sql) {
  if (/["'$`\\]/.test(sql)) throw new Error('composeDbPsqlShell: SQL must carry no quotes');
  return `${VC_COMPOSE} exec -T db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -tAc "${sql}"`;
}

/**
 * A psql runner for a compose node's db container: `exec(sql) -> Promise<string>`,
 * the shape failover-guard's readReplicaState takes. sshRun answers `false` on
 * a remote failure, which readReplicaState reads as unknown.
 *
 * @param {string} ip
 * @param {string} sshKeyPath
 * @param {string} remoteDir
 * @returns {(sql: string) => Promise<string>}
 */
export function composePsqlRunner(ip, sshKeyPath, remoteDir) {
  return async (sql, { readWrite = false } = {}) => {
    const quoted = `'${sql.replaceAll("'", "'\\''")}'`;
    // readWrite: a session that must write on a write-fenced server (the un-fence).
    const env = readWrite ? `-e PGOPTIONS='${READ_WRITE_PGOPTIONS}' ` : '';
    const out = await sshRun(
      ip,
      sshKeyPath,
      `cd ${remoteDir} && ${VC_COMPOSE} exec -T ${env}db psql -U postgres -d postgres -tAc ${quoted}`,
      { silent: true, timeout: 10_000 },
    );
    return typeof out === 'string' ? out : '';
  };
}

/**
 * Promote the compose standby: SQL `pg_promote(wait => false)` in its db
 * container, proven by promoteWithProof (a reading in recovery right before the
 * call, then one out of recovery before the deadline). No retry. `wait => false`
 * returns once the request is signalled, so promoteWithProof's one deadline
 * bounds the whole window (a server-side wait would stack a second budget on it).
 *
 * SQL, not `pg_ctl promote`: pg_ctl only writes the signal file and can no-op
 * against a postmaster that has not bound its socket yet (compose-ha
 * 2026-04-29), while pg_promote runs inside the server through a live
 * connection. hot_standby=on (carbon/docker-compose.yml) is what lets psql in.
 *
 * @param {string} standbyIp
 * @param {string} sshKeyPath
 * @param {string} remoteDir
 * @param {object} opts - promoteWithProof's options, minus issuePromote
 * @returns {Promise<'promoted'|'not-issued'|'unknown'>}
 */
export async function promoteComposeStandby(standbyIp, sshKeyPath, remoteDir, opts = {}) {
  return promoteWithProof({
    ...opts,
    issuePromote: () =>
      sshRun(
        standbyIp,
        sshKeyPath,
        `cd ${remoteDir} && ${VC_COMPOSE} exec -T db psql -U postgres -d postgres -tAc "SELECT pg_promote(wait => false)"`,
        { silent: true, timeout: 30_000 },
      ),
  });
}

/**
 * Stop the old primary's writers (the app and the enabled primary-only
 * add-ons), by CONTAINER name: bare `docker compose stop <svc>` could not
 * resolve an overlay-only service and exited in ~2s having stopped NOTHING
 * (2026-08-09, the compose-invocation census bans that shape). An add-on that
 * is not deployed is skipped (see stopOldPrimaryWriters); only a running
 * container that will not stop, or an unconfirmed session, fails the call.
 *
 * @param {string[]} [services] defaults to the app tier
 * @returns {Promise<{ ok: boolean, reached: boolean }>} ok is false when the
 *   stop could not be confirmed; reached is true when the stop loop ran on
 *   the node (it answered), so `!ok && reached` is a node that refused
 */
export async function stopOldPrimaryApp(
  ip,
  sshKeyPath,
  projectName,
  services = APP_TIER_RESTART_SERVICES,
) {
  const { ok, reached } = await stopOldPrimaryWriters(ip, sshKeyPath, projectName, services);
  return { ok, reached };
}

/**
 * The compose services a planned failover stops on the old primary before its
 * write fence, and that a promoted node runs: the app plus the enabled
 * primary-only add-ons, read from their `standby` declarations. Stopping them
 * is the outward signal; the database fence (fenceDatabaseWrites) is the
 * guarantee. The e2e health check excuses exactly these on the retired node.
 *
 * @param {object} envConfig the environment's persisted config
 * @returns {string[]}
 */
export function failoverFenceServices(envConfig) {
  return composeWriterServices(enabledAddonNames(envConfig));
}

/**
 * The command that starts the primary-only add-ons on a freshly promoted node,
 * or null when there are none. It runs vc-compose, the node's own `-f` set with
 * its replication overlay, so the rendered config matches what the next
 * reconcile hashes. `--no-deps` never touches db, and a node without
 * vc-compose fails the command rather than guessing a set (a guessed one would
 * recreate db).
 *
 * @param {string} projectName
 * @param {string[]} services compose services to start (never the `*-setup` jobs)
 * @returns {string|null}
 */
export function composeStartPrimaryOnlyCmd(projectName, services) {
  if (services.length === 0) return null;
  return `cd /opt/${projectName} && ${VC_COMPOSE} up -d --no-deps ${services.join(' ')}`;
}

/**
 * The add-on job (services/addon-start.js) on a node a failover promoted,
 * detached: it never ran there (reconcile.sh starts it on the role primary
 * only), so without this the node has no current add-on status. `promoted`
 * mode runs no one-shot setup: the replicated database already holds their
 * work. A no-op on a node deployed before the job existed.
 */
export function composeStartAddonJobCmd(projectName, attemptId) {
  return addonJobStartCmd(projectName, attemptId, 'promoted');
}

/**
 * Stop the old primary's writers, by container name. Fail closed: only docker's
 * "No such container" skips an absent add-on; any other inspect error, or an
 * existing container whose stop fails, fails the call. Every
 * container is tried, so `stopped` names all that did stop even on a failure.
 *
 * @param {string[]} services the writer services (failoverFenceServices)
 * @returns {Promise<{ ok: boolean, stopped: string[], reached: boolean }>} the
 *   containers this call stopped, which the un-fence starts again; reached
 *   is true when the loop ran to its end on the node
 */
export async function stopOldPrimaryWriters(ip, sshKeyPath, projectName, services) {
  const containers = services.map((svc) => `${projectName}-${svc}`).join(' ');
  const out = await sshRun(
    ip,
    sshKeyPath,
    // Fail closed: only docker's own "No such container" is absent. Any other
    // inspect error is FAILED, and an existing container is always stopped,
    // whatever its status (a restarting one included). STOPPED names what was
    // live (any status but exited or created), which is what the un-fence
    // starts again.
    `for c in ${containers}; do ` +
      `if st=$(docker container inspect -f '{{.State.Status}}' "$c" 2>&1); then ` +
      `if docker stop "$c" >/dev/null; then ` +
      `case "$st" in exited|created) ;; *) echo "STOPPED $c" ;; esac; ` +
      `else echo "FAILED $c"; fi; ` +
      `else case "$st" in *[Nn]"o such container"*) ;; *) echo "FAILED $c" ;; esac; fi; ` +
      `done; echo FENCE_DONE`,
    { timeout: 120_000 },
  );
  const lines = String(out === false ? '' : (out ?? ''))
    .split('\n')
    .map((l) => l.trim());
  const named = (tag) =>
    lines.filter((l) => l.startsWith(`${tag} `)).map((l) => l.slice(tag.length + 1));
  const stopped = named('STOPPED');
  // FENCE_DONE proves the loop ran to its end over a live ssh session.
  const reached = hasSentinelLine(out, 'FENCE_DONE');
  const ok = reached && named('FAILED').length === 0;
  return { ok, stopped, reached };
}

/**
 * Start again the containers stopOldPrimaryWriters stopped: the un-fence of a
 * planned failover that promoted nothing. `docker start` by container name; it
 * never runs app-migrate (the database it serves did not change).
 *
 * @returns {Promise<boolean>} false when the start could not be confirmed
 */
export async function startOldPrimaryWriters(ip, sshKeyPath, containers) {
  if (containers.length === 0) return true;
  const started = await sshRun(ip, sshKeyPath, `docker start ${containers.join(' ')}`, {
    timeout: 120_000,
  });
  return started !== false;
}

/**
 * The managed-DNS flip: every backend's upsertApexAndWildcard repoints apex +
 * wildcard at the promoted node (per-provider wire details live with the
 * backends), and flipAndVerifyDns judges each record by the write's own
 * response, listing the names only for records it did not write. No compute
 * token is in scope (failover is DNS-only), so resolveDnsToken resolves
 * env-first. A missing token is a failed flip, never a silent skip.
 *
 * @param {object} envConfig
 * @param {string} ip - promoted node
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export async function flipComposeDns(envConfig, ip) {
  const dnsProvider = envConfig.dns.provider;
  const token = resolveDnsToken(dnsProvider, {
    computeProviderId: providerIdFor(envConfig),
    computeToken: undefined,
  });
  if (!token) {
    return { ok: false, reason: `${DNS_PROVIDERS[dnsProvider].tokenEnv} is not set` };
  }
  return flipComposeDnsWith({
    dnsProvider,
    token,
    zoneId: envConfig.dns.zoneId,
    domain: envConfig.domain,
    ip,
  });
}

/**
 * The managed-DNS flip with resolved credentials (deploy has them in hand):
 * apex + wildcard upserted at `ip`, proven by flipAndVerifyDns.
 *
 * @param {{ dnsProvider: string, token: string, zoneId: string, domain: string, ip: string }} args
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export async function flipComposeDnsWith({ dnsProvider, token, zoneId, domain, ip }) {
  const auth = { token, zoneId };
  const dns = await getDnsProvider(dnsProvider);
  return flipAndVerifyDns({
    update: () => dns.upsertApexAndWildcard(auth, domain, ip),
    read: (name) => dns.readARecords(token, zoneId, name),
    domain,
    ip,
  });
}

/**
 * The compose-HA backend of `vibecarbon failover <env> -abort` (failover-abort.js).
 * By container name throughout (`container_name: ${PROJECT_NAME}-<svc>`), so no
 * compose file resolution is involved. The standby's db is stopped: its
 * `unless-stopped` policy keeps a stopped container down through a daemon
 * restart. A host reboot runs the bundle's `compose up` unit, which would
 * start it again, so its wal-g role file also reads standby (it can archive
 * nothing) until the next deploy reseeds it.
 *
 * @param {object} args
 * @param {string} args.envName
 * @param {object} args.envConfig
 * @param {string} args.projectName
 * @param {string} args.sshKeyPath
 * @param {object} [args.deps] test seams
 * @returns {import('../failover-abort.js').AbortBackend}
 */
export function composeFailoverAbortBackend({
  envName,
  envConfig,
  projectName,
  sshKeyPath,
  deps = {},
}) {
  const {
    run = sshRun,
    // ssh.js's argv sshRun, for the role-file writes (writeComposeWalgRole).
    roleRun,
    reachable = isPrimaryReachable,
    psql = composePsqlRunner,
    unfenceWrites = (exec) => unfenceDatabaseWrites({ exec }),
    rearmWalg = armComposeWalgRole,
    armAcme = armComposeAcme,
    disarmAcme = disarmComposeAcme,
    flipDns = flipComposeDns,
    writeFence = writeComposeBackupFence,
  } = deps;
  // A pair not on record keeps the refusal below; one naming a stack twice
  // throws from the resolver.
  const pair = resolvePair(envConfig, { env: envName });
  const primaryServer = pair?.primary?.entry;
  const standbyServer = pair?.standby?.entry;
  if (!primaryServer?.ip || !standbyServer?.ip) {
    throw new FailoverRefusedError(
      `Abort refused: the primary and standby of ${envName} could not be read from ` +
        '.vibecarbon/state.json (ha.primary and ha.standby)',
    );
  }
  const remoteDir = `/opt/${projectName}`;
  const dbCt = `${projectName}-db`;
  const writers = failoverFenceServices(envConfig).map((svc) => `${projectName}-${svc}`);
  const quiet = { log: () => {}, warn: () => {} };
  const ok = (out, tag) =>
    String(out === false ? '' : (out ?? ''))
      .split('\n')
      .some((l) => l.trim() === tag);

  return {
    ips: { primary: primaryServer.ip, standby: standbyServer.ip },
    stopDbHint: `ssh root@${standbyServer.ip} 'docker stop ${dbCt}'`,
    readStandbyLineage: async () => {
      try {
        return parseDbLineage(await psql(standbyServer.ip, sshKeyPath, remoteDir)(DB_LINEAGE_SQL));
      } catch {
        return null;
      }
    },
    unfenceHint: `ssh root@${primaryServer.ip} 'cd ${remoteDir} && ${VC_COMPOSE} exec -T db ${UNFENCE_SQL_HINT}'`,
    stopStandbyDb: async () => {
      const out = await run(
        standbyServer.ip,
        sshKeyPath,
        // Only docker's own "No such container" counts as absent: any other
        // inspect failure (daemon down, permissions) proves nothing.
        `docker stop ${dbCt} >/dev/null 2>&1; ` +
          `if out=$(docker container inspect -f '{{.State.Running}}' ${dbCt} 2>&1); then ` +
          `echo "DB_RUNNING=$out"; else case "$out" in *[Nn]"o such container"*) ` +
          `echo DB_RUNNING=absent ;; *) echo DB_RUNNING=unknown ;; esac; fi`,
        { timeout: 120_000 },
      );
      const line = String(out === false ? '' : (out ?? ''))
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l.startsWith('DB_RUNNING='));
      const state = line?.slice('DB_RUNNING='.length);
      if (state === 'false' || state === 'absent') return { ok: true };
      if (state === 'unknown') {
        return { ok: false, reason: 'docker could not inspect its db container' };
      }
      return {
        ok: false,
        reason: line ? `its db container still reads running=${state}` : 'the node did not answer',
      };
    },
    disarmStandby: async () => {
      const stop = await run(
        standbyServer.ip,
        sshKeyPath,
        `docker stop ${writers.join(' ')} >/dev/null 2>&1; echo WRITERS_DONE`,
        { timeout: 120_000 },
      );
      // The role file, read back; its db is stopped, so nothing restarts.
      const ip = standbyServer.ip;
      let roleSet = true;
      try {
        await writeComposeWalgRole({ ip, sshKeyPath, projectName, role: 'standby', run: roleRun });
      } catch {
        roleSet = false;
      }
      const acme = await disarmAcme({
        oldPrimaryIp: standbyServer.ip,
        sshKeyPath,
        projectName,
        deps: quiet,
      });
      return ok(stop, 'WRITERS_DONE') && roleSet && acme;
    },
    repointDns:
      hasAutomatedDns(envConfig.dns?.provider) && envConfig.dns?.zoneId && envConfig.domain
        ? () => flipDns(envConfig, primaryServer.ip)
        : null,
    primaryReachable: () => reachable(primaryServer.ip, sshKeyPath, remoteDir),
    unfencePrimary: () => unfenceWrites(psql(primaryServer.ip, sshKeyPath, remoteDir)),
    writeBackupFence: () =>
      writeFence({
        ip: primaryServer.ip,
        sshKeyPath,
        projectName,
        primaryNode: primaryServer.name ?? primaryServer.ip,
      }),
    armPrimary: async () => {
      // Write primary only when the role file lost it: a failover that got
      // past its demote step left it on standby. One host write, no restart.
      const out = await run(primaryServer.ip, sshKeyPath, composeDbRoleProbeShell(projectName), {
        timeout: 20_000,
      });
      let walg = roleFileValue(out) === 'primary';
      if (!walg) {
        try {
          await rearmWalg({
            promotedIp: primaryServer.ip,
            sshKeyPath,
            projectName,
            deps: { roleRun },
          });
          walg = true;
        } catch {
          // a role file that does not read back primary: armed stays false
        }
      }
      const acme = await armAcme({
        promotedIp: primaryServer.ip,
        sshKeyPath,
        projectName,
        deps: quiet,
      });
      return walg && acme;
    },
    startPrimaryWriters: async () => {
      // Every writer that exists and is stopped; an add-on that is not deployed is skipped.
      const out = await run(
        primaryServer.ip,
        sshKeyPath,
        `for c in ${writers.join(' ')}; do ` +
          `s=$(docker container inspect -f '{{.State.Running}}' "$c" 2>/dev/null) || continue; ` +
          `if [ "$s" != true ] && ! docker start "$c" >/dev/null; then echo "FAILED $c"; fi; ` +
          'done; echo START_DONE',
        { timeout: 120_000 },
      );
      return ok(out, 'START_DONE') && sentinelLinePayload(out, 'FAILED') === null;
    },
  };
}

/**
 * `vibecarbon failover <env>` on compose-ha: the shared flow
 * (failover-flow.js runFailover) through composeFailoverBackend.
 *
 * @param {object} [deps] test seams; production passes none
 */
export async function failoverComposeHA(
  envName,
  envConfig,
  projectConfig,
  parsed,
  tracker,
  deps = {},
) {
  await runFailover({
    environment: envName,
    envConfig,
    projectConfig,
    parsed,
    tracker,
    deps,
    backend: composeFailoverBackend({ envName, envConfig, projectConfig, deps }),
  });
}

/**
 * The compose-ha backend of the one failover flow (failover-flow.js
 * FailoverBackend). Refuses a role-swapped environment and a scale stopped
 * mid-cutover before any ssh call, a dry run included (R4), and exits 1 when
 * the pair or the ssh key is missing.
 *
 * By container name throughout (`container_name: ${PROJECT_NAME}-<svc>`), so
 * no compose file resolution is involved. What is compose's own: the db
 * role-bind refusal, the writers as containers, the reseed over the role
 * primary's tunnel, the wal-g role file on the host, the TLS restore and app
 * restart on the promoted node, the add-on job, the old primary's demote and
 * ACME disarm before the flip, the DNS wait and ACME arm after it, and the
 * trusted-TLS gate after the swap. `app-migrate` is never re-run: the promoted
 * standby replicated an already-migrated primary.
 *
 * @param {object} args
 * @param {string} args.envName
 * @param {object} args.envConfig
 * @param {{ projectName: string }} args.projectConfig
 * @param {object} [args.deps] test seams
 * @returns {import('../failover-flow.js').FailoverBackend}
 */
export function composeFailoverBackend({ envName, envConfig, projectConfig, deps = {} }) {
  const projectName = projectConfig.projectName;
  // C2/R4: until a deploy reconverges a swapped env, the node with role standby
  // is the retired node, frozen at the last failover. Refuse before any ssh
  // call, a dry run included. A reconverged pair passes: the reseed dials the
  // role primary's own tunnel address.
  assertNoComposeHaRoleSwap({ projectName, environment: envName, envConfig });
  // A compose scale stopped mid-cutover may have moved the primary already.
  assertNoScaleCutoverInFlight({ environment: envName, envConfig, action: 'fail over' });
  // This failover's attempt id: its add-on job on the promoted node writes it,
  // and the swap save records it (services/addon-start.js).
  const attemptId = mintAttemptId();
  // A pair not on record keeps the "could not identify" exit; one naming a
  // stack twice throws from the resolver.
  const pair = resolvePair(envConfig, { env: envName });
  const primary = pair?.primary?.entry;
  const standby = pair?.standby?.entry;
  if (!primary || !standby) {
    p.log.error('Could not identify primary and standby servers from config');
    p.log.info('Ensure Compose HA deployment was set up with vibecarbon deploy -mode compose-ha');
    process.exit(1);
  }
  const sshKeyPath = sshKeyPathFor(envName);
  const { keyExists = existsSync } = deps ?? {};
  if (!keyExists(sshKeyPath)) {
    p.log.error(`SSH key not found: ${sshKeyPath}`);
    process.exit(1);
  }
  const {
    isPrimaryReachable: primaryReachable = isPrimaryReachable,
    readState = (ip, key, dir) => readReplicaState({ exec: composePsqlRunner(ip, key, dir) }),
    reseed = configureStandbyReplication,
    recordSeeded = recordSystemIdentifier,
    promote = promoteComposeStandby,
    psql = composePsqlRunner,
    catchUp = waitForStandbyCaughtUp,
    stopWriters = stopOldPrimaryWriters,
    startWriters = startOldPrimaryWriters,
    fenceOldPrimary = stopOldPrimaryApp,
    flipDns = flipComposeDns,
    writeFence = writeComposeBackupFence,
    armWalgRole = armComposeWalgRole,
    // ssh.js's argv sshRun, for the role-file writes (writeComposeWalgRole).
    roleRun,
    probeRoleBind = composeDbMountsWalgRoleDir,
    restoreWalgRole = auditComposeWalgRole,
    pushBaseBackup = pushBaseBackupAfterPromote,
    waitForDns = waitForDNSPropagation,
  } = deps ?? {};
  const remoteDir = `/opt/${projectName}`;
  const domain = envConfig.domain;
  const writerServices = failoverFenceServices(envConfig);
  const promotionServices = composePromotionServices(enabledAddonNames(envConfig));
  const writerContainers = writerServices.map((svc) => `${projectName}-${svc}`).join(' ');
  const dnsAutomated = hasAutomatedDns(envConfig.dns?.provider) && envConfig.dns?.zoneId;
  const readStandby = () => readState(standby.ip, sshKeyPath, remoteDir);
  /** Set by startPromotedApp, read by the ACME arm's wording. */
  let tlsRestored = false;
  /** Set by armAcme, read by the trusted-TLS gate's wording. */
  let acmeArmed = false;

  return {
    tier: 'compose-ha',
    sshKeyPath,
    domain,
    primary: { name: primary.name, ip: primary.ip, region: primary.region, address: primary.ip },
    standby: { name: standby.name, ip: standby.ip, region: standby.region, address: standby.ip },
    planLines: [
      'Fence writes on the old primary if it answers (planned: brief write outage)',
      "Wait for the standby to replay the old primary's final writes",
      'Promote the standby database to primary (pg_promote in its db container)',
      'Update DNS, or print the record to change by hand',
    ],

    async prepare() {},

    primaryReachable: () => primaryReachable(primary.ip, sshKeyPath, remoteDir),

    /**
     * The arm writes the promoted node's wal-g role into the host directory
     * its db container binds at WALG_ROLE_DIR (D2), and the demote writes the
     * old primary's. A db container from before that bind keeps reading the
     * old role env, so the write never reaches it: refuse such a node before
     * anything changes (the compose twin of the k8s role-mount refusal, C18).
     * A container that cannot be inspected is left to the replica proof; an
     * unreachable primary is not probed.
     */
    async assertStandbyFit({ planned }) {
      const nodes = [['standby', standby.ip]];
      if (planned) nodes.push(['primary', primary.ip]);
      for (const [side, ip] of nodes) {
        const bound = await probeRoleBind({ ip, sshKeyPath, projectName });
        if (bound === false) {
          throw new FailoverRefusedError(
            `Failover refused: the ${side}'s db predates the live wal-g role (no ` +
              `${WALG_ROLE_DIR} bind on ${projectName}-db at ${ip}); run ` +
              `\`vibecarbon deploy ${envName}\` once (one db restart), then retry. ${FAILOVER_NOT_STARTED}`,
          );
        }
      }
      return undefined;
    },

    psql: (ip) => psql(ip, sshKeyPath, remoteDir),
    readStandby,
    readPrimary: () => readState(primary.ip, sshKeyPath, remoteDir),

    async provision() {},

    async stopPrimaryWriters() {
      const stop = await stopWriters(primary.ip, sshKeyPath, projectName, writerServices);
      return {
        ok: stop.ok,
        restart: stop.stopped.length > 0 ? stop.stopped : null,
        reason: `could not stop the app containers on the old primary (${primary.ip})`,
      };
    },

    async restartPrimaryWriters(stopped) {
      if (await startWriters(primary.ip, sshKeyPath, stopped)) return null;
      return (
        `Could not start ${stopped.join(', ')} on the old primary (${primary.ip}). Start them ` +
        `by hand: ssh root@${primary.ip} 'docker start ${stopped.join(' ')}'`
      );
    },

    unfenceHint: `ssh root@${primary.ip} 'cd ${remoteDir} && ${VC_COMPOSE} exec -T db ${UNFENCE_SQL_HINT}'`,
    stopWritersHint: () => `ssh root@${primary.ip} 'docker stop ${writerContainers}'`,

    catchUp: () =>
      catchUp({
        primaryExec: psql(primary.ip, sshKeyPath, remoteDir),
        standbyExec: psql(standby.ip, sshKeyPath, remoteDir),
        isStreaming: async () => (await readStandby()).receiverStatus === 'streaming',
      }),

    /**
     * Re-seed a standby that is not streaming, from the fenced primary (a full
     * copy, so caught up by construction). A streaming standby's walreceiver
     * holds the replication slot a basebackup would need (compose-ha
     * 2026-07-07: "slot is active for PID"). The reseed stages first and swaps
     * PGDATA atomically, so on failure the standby keeps its previous data.
     * WAL-G archiving on the promoted node needs nothing here: archive_mode is
     * in the db command line and the promoted node is the same database
     * lineage, so the timeline continues in S3.
     */
    async reseed(s, { planned, caughtUp, standbyState }) {
      const needsReseed = planned ? !caughtUp : standbyState.receiverStatus !== 'streaming';
      if (!needsReseed) {
        p.log.info('Standby streaming, skipping re-seed');
        return null;
      }
      if (!planned) {
        p.log.warn(
          'Primary unreachable, skipping re-seed. Standby will promote with current state.',
        );
        return null;
      }
      s.start('Re-seeding standby from primary (pg_basebackup)');
      try {
        await reseed(standby.ip, primary.ip, sshKeyPath, projectName, {
          primaryHost: wgIpOf({ stackIdentity: composeHaStackOf(primary, projectName, envName) }),
        });
        // A reseed rewrites the standby's identity: the journal names what was
        // just seeded, and that is recorded for the next failover's proof.
        const seeded = await readStandby();
        if (seeded.inRecovery !== true || !seeded.systemIdentifier) {
          throw new Error(
            'the re-seeded standby did not read back as a replica with a system identifier',
          );
        }
        recordSeeded({ environment: envName }, seeded.systemIdentifier);
        s.stop('Standby re-seeded with primary state');
        return { systemIdentifier: seeded.systemIdentifier };
      } catch (err) {
        s.stop('Re-seed failed, aborting failover');
        throw new Error(
          'Failover aborted: re-seed failed; the standby keeps its previous data ' +
            'directory (the staged swap is atomic), but its parity with the primary is ' +
            `not guaranteed. Fix the re-seed issue and retry.\nUnderlying error: ${err.message}`,
        );
      }
    },

    armStandby: () =>
      armWalgRole({ promotedIp: standby.ip, sshKeyPath, projectName, deps: { roleRun } }),

    async disarmStandby() {
      try {
        await writeComposeWalgRole({
          ip: standby.ip,
          sshKeyPath,
          projectName,
          role: 'standby',
          run: roleRun,
        });
        return 'The standby was disarmed (wal-g role standby).';
      } catch (err) {
        return (
          `The standby could NOT be disarmed (${errorFirstLine(err)}): run ` +
          `\`vibecarbon deploy ${envName}\` before it can push a backup.`
        );
      }
    },

    promote: () => promote(standby.ip, sshKeyPath, remoteDir, { readState: readStandby }),

    stopOldPrimary: () => fenceOldPrimary(primary.ip, sshKeyPath, projectName, writerServices),

    writeBackupFence: () =>
      writeFence({
        ip: standby.ip,
        sshKeyPath,
        projectName,
        primaryNode: standby.name ?? standby.ip,
      }),

    /**
     * Reads the role file and runs the requirePrimary audit; nothing is
     * written or restarted (see auditComposeWalgRole).
     */
    async checkWalgRole(s) {
      s.start('Checking the wal-g write-guard on the new primary');
      const health = await restoreWalgRole({ promotedIp: standby.ip, sshKeyPath, projectName });
      s.stop(
        health.ok
          ? 'wal-g write-guard moved, new primary is archiving'
          : 'wal-g write-guard NOT confirmed on the new primary',
      );
      return {
        ok: health.ok,
        degradedMessage: health.ok
          ? null
          : walgRoleDegradedMessage({
              path: 'compose',
              envName,
              promotedIp: standby.ip,
              detail: health.error?.message ?? 'unknown failure',
              heldAtZero: health.rolePrimary === false ? promotionServices : [],
            }),
      };
    },

    /**
     * Put the saved certificate on the promoted node (restoreFailoverTls) and
     * restart its Traefik onto it, so the node serves it the moment DNS moves;
     * its ACME issuer stays disarmed until armAcme. Never throws: a restore that
     * fails degrades to issuance. Then restart the app on the now read-write
     * database: it was started while the local db was in recovery, and its
     * handles can hold stale connections that 500 right after the promote.
     * CONTAINER names, not compose service names: a bare `docker compose
     * restart <svc>` with no -f chain restarted NOTHING on every failover
     * (2026-08-09 round-A d2 verify-failover RCA).
     */
    async startPromotedApp(s) {
      s.start('Restoring the saved TLS certificate on the promoted node');
      const tlsRestore = await restoreFailoverTls({
        envName,
        envConfig,
        projectName,
        ip: standby.ip,
        sshKeyPath,
      });
      tlsRestored = tlsRestore.restored;
      s.stop(
        tlsRestored
          ? 'Saved TLS certificate restored on the promoted node'
          : 'No saved TLS certificate restored on the promoted node',
      );
      p.log.info(tlsRestore.line);
      s.start('Restarting new-primary app-tier');
      const appTierContainers = APP_TIER_RESTART_SERVICES.map((svc) => `${projectName}-${svc}`);
      // sshRun answers `false`; it never throws.
      const restarted = await sshRun(
        standby.ip,
        sshKeyPath,
        `docker restart ${appTierContainers.join(' ')}`,
        { timeout: 180_000 },
      );
      if (restarted === false) {
        p.log.warn('Restart of the new primary app-tier FAILED; it may not serve traffic.');
      }
      s.stop(
        restarted === false
          ? 'New-primary app-tier restart FAILED (continuing: see warning)'
          : 'New-primary app-tier restarted',
      );
    },

    /** Probed on the node itself (curl --resolve), so DNS-independent. */
    async awaitServing(s) {
      if (!domain) return;
      s.start('Waiting for the new primary to serve API traffic (health + ready)');
      const ready = await waitForPromotedApiServing(domain, standby.ip, sshKeyPath, {
        // This tier's ssh contract (a command string, `false` on failure).
        runner: (ip, key, argv, o) => sshRun(ip, key, shJoin(argv), o),
      });
      s.stop(
        ready
          ? 'New primary serving API traffic (health + ready 200)'
          : 'New primary API not confirmed, proceeding (see warning)',
      );
    },

    /**
     * The primary-only add-ons (declared in their manifests) on the promoted
     * node, only once the old primary's writers are stopped (a planned run
     * stopped them before the promote; an unreachable one was tried). Started
     * earlier, both nodes would run n8n and fire the same cron and webhooks.
     * `--no-deps` never touches db; the one-shot setup jobs and app-migrate
     * never run. Best-effort and loud: a failed start names the command.
     * Then the add-on job, so it records every background add-on's state for
     * `vibecarbon status`; not while the old primary still writes, since it
     * would start the add-ons held back.
     */
    async startAddons(s, { oldPrimaryStillWriting }) {
      const addonStart = composeStartPrimaryOnlyCmd(projectName, promotionServices);
      if (addonStart && oldPrimaryStillWriting) {
        p.log.warn(
          `Not starting the primary-only add-ons on the new primary: the old primary ` +
            `(${primary.ip}) answered but its writers did not stop, so both would run them. ` +
            `Once its writers are stopped, start them: ssh root@${standby.ip} '${addonStart}'`,
        );
        return;
      }
      if (addonStart) {
        s.start('Starting primary-only add-ons on the new primary');
        const started = await sshRun(standby.ip, sshKeyPath, addonStart, { timeout: 180_000 });
        if (started === false) {
          p.log.warn(
            `Could not start the primary-only add-ons on the new primary (${standby.ip}). ` +
              `Start them by hand: ssh root@${standby.ip} '${addonStart}'`,
          );
        }
        s.stop(
          started === false
            ? 'Primary-only add-ons NOT started (continuing: see warning)'
            : 'Primary-only add-ons started',
        );
      }
      const jobStarted = await sshRun(
        standby.ip,
        sshKeyPath,
        composeStartAddonJobCmd(projectName, attemptId),
        { timeout: 30_000 },
      );
      if (jobStarted === false) {
        p.log.warn(
          `Could not start the add-on job on the new primary (${standby.ip}); ` +
            'vibecarbon status reads its add-ons from their containers until the next deploy',
        );
      }
    },

    /**
     * Demote the old primary's wal-g write-guard, so it stops pushing WAL into
     * the prefix the new primary owns: one host write, no db restart, after
     * its writers stopped (a node reading standby drops every WAL segment it
     * completes). Then disarm its ACME issuer, before the DNS flip: once DNS
     * moves, every HTTP-01 challenge it starts would reach the promoted node
     * and fail, spending the hostname's failed validations. Both best-effort.
     */
    async retireOldPrimary(s) {
      s.start("Demoting the old primary's wal-g write-guard");
      const demoted = await demoteComposeWalgRole({
        oldPrimaryIp: primary.ip,
        sshKeyPath,
        projectName,
        deps: { roleRun },
      });
      await disarmComposeAcme({ oldPrimaryIp: primary.ip, sshKeyPath, projectName });
      s.stop(
        demoted
          ? 'Old primary demoted to the standby write-guard'
          : 'Old primary write-guard NOT demoted (best-effort); see the warning above',
      );
    },

    flipDns: dnsAutomated ? () => flipDns(envConfig, standby.ip) : null,

    /**
     * Let's Encrypt fetches an HTTP-01 challenge from the address the domain
     * resolves to: armed before the flip, the first attempt reaches the old
     * primary and fails, Traefik does not retry it until a restart, and each
     * failure counts against the hostname's 5 failed validations per hour. A
     * confirmed flip is read back through the provider's API only, so public
     * resolvers are waited for first (a timeout is a note, not a stop). Manual
     * DNS and an unconfirmed flip arm without the wait: an early attempt costs
     * at most one failed validation, and the tls-retry cron restarts Traefik
     * once the apex resolves here. Never arming would be worse: a disarmed
     * primary never renews. Best-effort (armComposeAcme warns with the fix);
     * the arm is a Traefik recreate, so its few seconds of refused connections
     * land right after the flip.
     */
    async armAcme(s, { dnsFlip }) {
      if (dnsAutomated && dnsFlip.ok && domain) {
        s.start(`Waiting for ${domain} to resolve to ${standby.ip}`);
        const propagated = await waitForDns(domain, standby.ip, 120_000);
        s.stop(
          propagated
            ? `DNS resolves: ${domain} → ${standby.ip}`
            : 'Public resolvers do not show the promoted node yet; arming anyway (tls-retry retries issuance)',
        );
      }
      s.start("Arming the promoted node's ACME issuer");
      acmeArmed = await armComposeAcme({ promotedIp: standby.ip, sshKeyPath, projectName });
      s.stop(
        acmeArmed
          ? tlsRestored
            ? 'Promoted node ACME issuer armed (serving the restored certificate)'
            : 'Promoted node ACME issuer armed (certificate issuance underway)'
          : tlsRestored
            ? 'Promoted node ACME issuer NOT armed, the domain serves the restored certificate until renewal is armed (see warning)'
            : 'Promoted node ACME issuer NOT armed, the domain serves an untrusted certificate (see warning)',
      );
    },

    swapRecord: () => ({ attemptId }),

    /**
     * The deploy rule, applied to failover: it is not done until the domain
     * serves a trusted certificate. With no restored certificate, issuance
     * only began at the arm, and that can outlive downstream checks that
     * assume the cert exists (run 33279912405). After the swap save, so the
     * journal never stays set through minutes of issuance. Warn-don't-abort:
     * a pending cert is degraded TLS, not a failed failover; past the deploy's
     * first-look budget the tls-retry cron retries. Managed DNS only.
     */
    async afterSwap(s, { dnsFlip }) {
      if (!(dnsFlip.ok && dnsAutomated && domain)) return;
      s.start(`Waiting for ${domain} to serve a trusted TLS certificate`);
      const tls = await waitForTrustedTls(domain, {
        budgetMs: TLS_FIRST_LOOK_BUDGET_MS,
        onProgress: (msg) => s.message(msg),
      });
      if (tls.trusted) {
        s.stop(`TLS certificate trusted (issued within ${Math.round(tls.elapsedMs / 1000)}s)`);
        return;
      }
      s.stop('Domain not yet serving a trusted TLS certificate', 1);
      p.log.warn(
        acmeArmed
          ? `The failover is complete and the site is serving, but ${domain} still ` +
              `presents an untrusted certificate (${tls.reason}). The tls-retry cron on the ` +
              `promoted node restarts Traefik to retry issuance every 30 minutes. If this ` +
              `persists, check the ACME error in \`${VC_COMPOSE} logs traefik\` on that node.`
          : `The failover is complete, but the promoted node's ACME issuer is not armed and ` +
              `${domain} does not present a trusted certificate (${tls.reason}). ` +
              `Traefik may be stopped on that node, so the site may not be serving. Check it ` +
              `with the command in the warning above, then run \`vibecarbon deploy ${envName}\`.`,
      );
    },

    pushBaseBackup: () =>
      pushBaseBackup({
        tier: 'compose',
        ip: standby.ip,
        sshKeyPath,
        projectName,
        envName,
        retain: envConfig.backup?.retentionDays,
      }),

    // From the same module as the role-swap refusal, so the two cannot drift.
    recoveryLines: () =>
      composeHaFailoverRecoveryInstructions({
        envName,
        promotedIp: standby.ip,
        retiredIp: primary.ip,
      }),

    async reportSizes() {},
  };
}
