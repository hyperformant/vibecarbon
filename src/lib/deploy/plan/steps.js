/**
 * Shared step building-block factories.
 *
 * Each factory returns a PURE step descriptor (via defineStep) that names an
 * effect in the registry and, for conditional operations, a `when(ctx)`
 * predicate the runner evaluates at execution time against the live ctx.
 * Planners (deploy-plan.js, and later scale/restore/destroy) compose these
 * so the ordered sequence of a tier is declared in one readable place while
 * all I/O stays in the effect registry.
 *
 * These mirror, one-for-one, the operations the inlined compose-single path
 * ran — the `when` predicates reproduce its exact conditionals so the
 * step-plan is behavior-identical.
 */
import { hasAutomatedDns } from '../../dns-provider.js';
import { defineStep } from './step.js';

/**
 * Provision a fresh VPS, only when no server IP is known yet. A recorded
 * server never gets an up, so a deploy never changes it. Nor does the state
 * seal (lib/iac/state-seal.js) need one there: a compose server's user data
 * holds no credential (tests/unit/iac/state-secret-census.test.ts).
 */
export const provisionServerStep = () =>
  defineStep({ name: 'provision-server', effect: 'provisionServer', when: (ctx) => !ctx.serverIp });

/** Wait for cloud-init (and, for local/direct modes, dockerd) to be ready. */
export const setupServerStep = () => defineStep({ name: 'setup-server', effect: 'setupServer' });

/**
 * Refuse, before anything is uploaded or swapped, a server whose database the
 * retired stack created (no migration ledger). One read; a first deploy has
 * no db container and passes (compose/db-ledger-preflight.js).
 */
export const checkDbLedgerStep = () =>
  defineStep({ name: 'check-db-ledger', effect: 'checkDbLedger' });

/** Ship the app image to the server (local layer delta or direct remote build). */
export const transferImageStep = () =>
  defineStep({
    name: 'transfer-image',
    effect: 'transferImage',
    when: (ctx) => !!(ctx.isComposeLocal || ctx.isDirectDeploy),
  });

/** Authenticate the server to Docker Hub — only when creds are configured. */
export const dockerhubLoginStep = () =>
  defineStep({
    name: 'dockerhub-login',
    effect: 'dockerhubLogin',
    when: (ctx) => !!ctx.dockerHubCreds,
  });

/**
 * Make the server's ghcr.io login match the pull credential the deploy
 * resolved (ctx.ghcrPull): the read:packages token for a private image, none
 * for a public one or a local or direct build. Every compose deploy, so the
 * first one after an upgrade takes off a gh token an older vibecarbon left.
 */
export const ghcrLoginStep = () => defineStep({ name: 'ghcr-login', effect: 'ghcrLogin' });

/** Tar + stream the rendered bundle to the server and install the unit file. */
export const setupServerFilesStep = () =>
  defineStep({ name: 'setup-server-files', effect: 'setupServerFiles' });

/**
 * Record the server this deploy just provisioned in the env before anything
 * points DNS at it, so destroy owns the record if the deploy fails later.
 * Only when provision-server ran: a warm deploy's server is already recorded.
 */
export const persistProvisionedServerStep = () =>
  defineStep({
    name: 'persist-provisioned-server',
    effect: 'persistProvisionedServer',
    when: (ctx) => !!ctx.serverProvisioned,
  });

/**
 * Start writing the real DNS A record in the background as soon as the server
 * IP is known, so the write and its propagation overlap cloud-init. Same gate
 * as update-dns, which awaits it.
 */
export const startDnsUpdateStep = () =>
  defineStep({
    name: 'start-dns-update',
    effect: 'startDnsUpdate',
    when: (ctx) => !!(ctx.domain && hasAutomatedDns(ctx.dnsProvider)),
  });

/**
 * The DNS barrier before compose-up: the A record written (started by
 * start-dns-update) and (HTTP-01 only) visible. Managed-DNS providers with a
 * domain only.
 */
export const updateDnsStep = () =>
  defineStep({
    name: 'update-dns',
    effect: 'updateDns',
    when: (ctx) => !!(ctx.domain && hasAutomatedDns(ctx.dnsProvider)),
  });

/** The wal-g role file (`primary`) on the one server, before its stack starts. */
export const writeNodeRolesStep = () =>
  defineStep({ name: 'write-node-roles', effect: 'writeNodeRoles' });

/** Reconcile the Docker Compose stack (`docker compose pull` + `up -d`). */
export const startComposeStackStep = () =>
  defineStep({ name: 'start-compose-stack', effect: 'startComposeStack' });

/**
 * Wait for the app to report its migrations applied and its super admin
 * ready (one /api/health probe): the app applies db/migrations at startup,
 * then creates the admin from ADMIN_EMAIL / ADMIN_PASSWORD (shipped-bug
 * guard). No deploy step applies migrations itself.
 */
export const waitAdminReadyStep = () =>
  defineStep({ name: 'wait-admin-ready', effect: 'waitAdminReady' });

/**
 * The two ground-truth audits against the migrated database: RLS and wal-g
 * backups (shipped-bug guard). Either audit fails the step.
 */
export const auditDatabaseStep = () =>
  defineStep({ name: 'audit-database', effect: 'auditDatabase' });

/**
 * Gate deploy success on the app's own /api/health probe. Every tier's plan
 * runs it (effects/gates.js holds what each runtime probes).
 */
export const verifyHealthStep = () => defineStep({ name: 'verify-health', effect: 'verifyHealth' });

/**
 * Look for the domain serving a TRUSTED TLS certificate and record the
 * verdict, trusted or pending (the ssl_valid contract, reported at the
 * source; it never fails the deploy). Every tier's plan runs it, after
 * verify-health. Skipped when the deploy has no domain to probe.
 */
export const verifyTlsReadyStep = () =>
  defineStep({ name: 'verify-tls', effect: 'verifyTlsReady', when: (ctx) => Boolean(ctx.domain) });

/**
 * Put the last issued certificate back into Traefik's acme.json before
 * Traefik starts, so a rebuilt or redeployed server serves it at once instead
 * of asking the CA again (compose/tls-restore.js holds the overwrite rule).
 * Shared by the compose-ha plan, where it writes on the primary. Runs after
 * setup-server-files (reconcile.sh and .env must be there) and never fails
 * the deploy.
 */
export const restoreTlsStep = () =>
  defineStep({
    name: 'restore-tls',
    effect: 'restoreTlsSnapshot',
    when: (ctx) => Boolean(ctx.domain),
  });

/**
 * Save a fresh certificate snapshot to the backups bucket once verify-tls
 * found the domain trusted, so the next server or cluster has one without
 * waiting for the scheduled backup. Every tier's plan runs it; best-effort.
 */
export const snapshotTlsStep = () =>
  defineStep({
    name: 'snapshot-tls',
    effect: 'snapshotTls',
    when: (ctx) => ctx.tlsState?.state === 'trusted',
  });

/** Install the scheduled wal-g backup cron on the VPS (shipped-bug guard). */
export const setupBackupCronStep = () =>
  defineStep({ name: 'setup-backup-cron', effect: 'setupBackupCron' });

/**
 * Both HA plans, first: open the state backend (ctx.stateBackend) once, so the
 * pair never initializes it together. Every HA deploy, not only one whose run
 * created the state bucket: a rerun after a first run that created it and
 * stopped before this step finds an uninitialized backend in a bucket that
 * already exists. On a backend already open it is one read of meta.yaml.
 */
export const openStateBackendStep = () =>
  defineStep({
    name: 'open-state-backend',
    effect: 'openStateBackend',
    required: true,
  });

// ============================================================================
// compose-ha step factories
//
// These mirror, block-for-block, the operations the (now removed) inlined
// `deployComposeHA` ran over the primary+standby pair, in order. Step NAMES
// reuse the single-compose names where the operation is conceptually shared
// (setup-server-files, start-compose-stack, wait-admin-ready, audit-database,
// update-dns, setup-backup-cron) so the read symmetry with the single plan is
// visible; the EFFECTS are HA-specific (`ha*` registry keys) because they
// fan out across two nodes and carry `deploy.ha.compose.*` perf labels — a
// behavior-identity requirement that rules out reusing the single-node
// effects verbatim.
//
// The ctx contract these effects share (documented once here, reused by the
// k8s-ha planner in a later task):
//   ctx.primary  = { ip, serverId }   // filled by ha-provision-servers
//   ctx.standby  = { ip, serverId }
//   ctx.standbyRegion                 // resolved secondary region
//   ctx.sharedSshKeyId                // one Hetzner SSH key shared by both stacks
//   ctx.loadedProjectConfig           // on-disk config loaded once, reused by finalize
//   ctx.pendingEnvConfig              // mid-flight env entry (status:'deploying')
//   ctx.replActive / ctx.degraded     // replication verdict (verify-streaming)
//   ctx.isComposeLocal / isDirectDeploy  // image delivery gate (pure)
// ============================================================================

/** Provision BOTH VPS (primary + standby) via two parallel Pulumi stacks. */
export const haProvisionServersStep = () =>
  defineStep({ name: 'provision-servers', effect: 'haProvisionServers' });

/**
 * Start the HA DNS record write in the background once both server IPs are
 * known (no-op without managed DNS); update-dns (haUpdateDns) awaits it.
 */
export const haStartDnsUpdateStep = () =>
  defineStep({ name: 'start-dns-update', effect: 'haStartDnsUpdate' });

/** Persist the mid-flight env entry (status:'deploying') so destroy can recover. */
export const haPersistPendingConfigStep = () =>
  defineStep({
    name: 'persist-pending-config',
    effect: 'haPersistPendingConfig',
    required: true,
  });

/** Wait for SSH on both servers; hard-fail if either times out. */
export const haWaitForSshStep = () => defineStep({ name: 'wait-for-ssh', effect: 'haWaitForSsh' });

/** Seed the per-env known_hosts pin with both servers' real host keys. */
export const haSeedKnownHostsStep = () =>
  defineStep({ name: 'seed-known-hosts', effect: 'haSeedKnownHosts' });

/** cloud-init + firewall + auto-updates on both servers (parallel). */
export const haSetupServersStep = () =>
  defineStep({ name: 'setup-servers', effect: 'haSetupServers' });

/** Wait for dockerd on both servers before any login/pull/build. */
export const haWaitDockerReadyStep = () =>
  defineStep({ name: 'wait-docker-ready', effect: 'haWaitDockerReady' });

/**
 * compose-ha counterpart of checkDbLedgerStep: both servers are read before
 * either gets a file or a build (compose/db-ledger-preflight.js).
 */
export const haCheckDbLedgerStep = () =>
  defineStep({ name: 'check-db-ledger', effect: 'haCheckDbLedger' });

/**
 * The app image on both servers: the one local build by layer delta, or (no
 * local docker) a build on each server. Same gate as single compose's
 * transfer-image: push mode pulls from GHCR instead.
 */
export const haTransferImageStep = () =>
  defineStep({
    name: 'transfer-image',
    effect: 'haTransferImage',
    when: (ctx) => !!(ctx.isComposeLocal || ctx.isDirectDeploy),
  });

/** Fan-out setup: bundle upload + WG firewall (UFW + Cloud) + registry logins. */
export const haSetupServerFilesStep = () =>
  defineStep({ name: 'setup-server-files', effect: 'haSetupServerFiles' });

/**
 * The wal-g role FILE on each node (primary / standby, walg-role.js) before
 * either stack starts, plus the per-node .env merge of ACME_DISARM_ENV. The
 * wal-g role is never in .env.
 */
export const haWriteNodeRolesStep = () =>
  defineStep({ name: 'write-node-roles', effect: 'haWriteNodeRoles' });

/** Pull app + base images on both servers (parallel). */
export const haPullImagesStep = () => defineStep({ name: 'pull-images', effect: 'haPullImages' });

/** Managed-DNS HA (Cloudflare/Hetzner) or manual instructions + HTTP-01 wait. */
export const haUpdateDnsStep = () => defineStep({ name: 'update-dns', effect: 'haUpdateDns' });

/** Reconcile the Compose stack on both servers (parallel). */
export const haStartComposeStackStep = () =>
  defineStep({ name: 'start-compose-stack', effect: 'haStartComposeStack' });

/**
 * Wait for the PRIMARY's app to report its migrations applied and its super
 * admin ready (shipped-bug guard).
 */
export const haWaitAdminReadyStep = () =>
  defineStep({ name: 'wait-admin-ready', effect: 'haWaitAdminReady' });

/**
 * The RLS + wal-g backup audits on the PRIMARY (shipped-bug guard). The
 * standby is deliberately not audited — see src/lib/deploy/walg-audit.js.
 */
export const haAuditDatabaseStep = () =>
  defineStep({ name: 'audit-database', effect: 'haAuditDatabase' });

/** Poll the primary's Postgres until it accepts connections (pre-replication). */
export const haWaitPrimaryPostgresStep = () =>
  defineStep({ name: 'wait-primary-postgres', effect: 'haWaitPrimaryPostgres' });

/** Write docker-compose.replication.yml to both nodes + recreate the db service. */
export const haWriteReplicationOverlayStep = () =>
  defineStep({ name: 'write-replication-overlay', effect: 'haWriteReplicationOverlay' });

/** Bring up the WireGuard tunnel + configure primary + seed standby (one perf span). */
export const haConfigureReplicationStep = () =>
  defineStep({
    name: 'configure-replication',
    effect: 'haConfigureReplication',
    required: true,
  });

/** Verify streaming on the primary; hard-gate unless -allow-degraded. */
export const haVerifyStreamingStep = () =>
  defineStep({ name: 'verify-streaming', effect: 'haVerifyStreaming', required: true });

/** Install the scheduled wal-g backup cron on BOTH nodes (allSettled + warn). */
export const haSetupBackupCronStep = () =>
  defineStep({ name: 'setup-backup-cron', effect: 'haSetupBackupCron' });

/** Promote pending → deployed, register the project, print the summary. */
export const haFinalizeConfigStep = () =>
  defineStep({ name: 'finalize-config', effect: 'haFinalizeConfig', required: true });

// ============================================================================
// k8s (single-cluster) step factory
//
// deployK3s is a cohesive, internally state-gated pipeline (Pulumi up →
// wait-ready → kubeconfig → build → applyK3sManifests, which delivers) that k8s-ha
// reuses VERBATIM, running two copies in parallel with per-cluster isolation.
// Cracking it into separate effects would break that isolation and risk drift
// on a hardened path, so — per the Task 5 brief's "wrap the existing function
// rather than inlining it" — the single-cluster deploy is ONE step wrapping
// deployK3s as a black box (perf span `deploy.k3s.full`). This same per-cluster
// block is what the k8s-ha planner fans out ×2.
// ============================================================================

/** Provision + deploy a single k3s cluster (wraps deployK3s as a black box). */
export const k8sDeployClusterStep = () =>
  defineStep({ name: 'deploy-cluster', effect: 'k8sDeployCluster' });

/**
 * The single cluster's DNS barrier: the A record write deployK3s's
 * onInfraReady started must have landed at the cluster's ingress IP before
 * the public health probe resolves the domain (k8s/dns-record.js).
 */
export const k8sUpdateDnsStep = () =>
  defineStep({
    name: 'update-dns',
    effect: 'k8sUpdateDns',
    when: (ctx) => !!(ctx.domain && hasAutomatedDns(ctx.dnsProvider)),
  });

// ============================================================================
// k8s-ha step factories
//
// These mirror, block-for-block, the top-level phases the (now removed) inlined
// `deployK8sHA` ran, in order. Step NAMES reuse compose-ha's where the operation
// is conceptually shared (configure-replication, verify-streaming, update-dns)
// so the cross-tier read symmetry is visible; the EFFECTS are k8s-ha-specific
// (`ha K8s*` registry keys, kubectl-over-ssh fan-out, `deploy.ha.k8s.*` perf
// labels) because they operate on TWO k3s clusters — a behavior-identity
// requirement that rules out reusing the compose-ha effects.
//
// The heavily-hardened WireGuard replication transport + in-place reseed
// (setupReplication) and the k3s per-cluster pipeline (deployK3s) are called by
// these effects as BLACK BOXES — this plan only expresses their sequence.
//
// The multi-cluster ctx contract these effects share:
//   ctx.options              // the deploymentConfig deployK8sHA consumed
//   ctx.primaryResult        // deployK3s return for the primary cluster
//   ctx.standbyResult        // deployK3s return for the standby cluster
//   ctx.replicationStatus / ctx.replStreaming / ctx.degraded  // repl verdict
//   ctx.standbyImageCopy / ctx.standbyImageDigest / ctx.standbyImageMissing  // image copy
// ============================================================================

/** Generate the shared HA SSH key + print the deployment banner. */
export const haK8sGenerateSshKeyStep = () =>
  defineStep({ name: 'generate-ssh-key', effect: 'haK8sGenerateSshKey' });

/** Upload the shared SSH key to Hetzner once (both stacks reference its ID). */
export const haK8sUploadSshKeyStep = () =>
  defineStep({ name: 'upload-ssh-key', effect: 'haK8sUploadSshKey' });

/** Deploy the primary + standby clusters in parallel (deployK3s ×2). */
export const haK8sProvisionClustersStep = () =>
  defineStep({ name: 'provision-clusters', effect: 'haK8sProvisionClusters' });

/** Open the WireGuard tunnel port (UDP 51821) in both clusters' firewalls. */
export const haK8sOpenReplicationFirewallStep = () =>
  defineStep({ name: 'open-replication-firewall', effect: 'haK8sOpenReplicationFirewall' });

/** Configure PostgreSQL replication (setupReplication — hardened WG transport). */
export const haK8sConfigureReplicationStep = () =>
  defineStep({
    name: 'configure-replication',
    effect: 'haK8sConfigureReplication',
    required: true,
  });

/** Hard-gate the deploy on streaming replication (unless -allow-degraded). */
export const haK8sVerifyStreamingStep = () =>
  defineStep({ name: 'verify-streaming', effect: 'haK8sVerifyStreaming', required: true });

/** Settle the app image copy into the standby's registry (over wg0). */
export const haK8sCopyStandbyImageStep = () =>
  defineStep({ name: 'copy-standby-image', effect: 'haK8sCopyStandbyImage', required: true });

/** Configure managed-DNS HA (Cloudflare/Hetzner) for failover. */
export const haK8sUpdateDnsStep = () =>
  defineStep({ name: 'update-dns', effect: 'haK8sUpdateDns' });

/** Print the HA deploy summary + failover-command notes. */
export const haK8sFinalizeStep = () =>
  defineStep({ name: 'finalize', effect: 'haK8sFinalize', required: true });
