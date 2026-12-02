/**
 * compose-ha deploy effect registry.
 *
 * Each effect is a thin, faithful relocation of the corresponding block from
 * the (now removed) inlined `deployComposeHA` — same operations, same order,
 * same args, same fan-out parallelism, same perf labels (`deploy.ha.compose.*`
 * / `deploy.ha.replication.setup`), same warn/throw/exit semantics. Effects
 * read from and mutate a shared multi-node `ctx`; the replication/WireGuard
 * transport itself is unchanged — these effects call the SAME exported helpers
 * (`configurePrimaryReplication`, `configureStandbyReplication`,
 * `buildReplicationOverlay`, `openWireguardPort*`) that scale/failover/restore
 * reuse.
 *
 * ── ctx contract (multi-server; reused by the k8s-ha planner in a later task) ──
 *   Inputs (set by the orchestrator before runPlan):
 *     projectConfig{projectName, operatorCidrs}, environment, envConfig, region,
 *     secondaryRegion, serverType, services, domain, dnsProvider, apiToken,
 *     dnsZoneId, dnsToken, backupConfig,
 *     backupS3Config, imageRef, bundlePath, s3Config, dockerHubCreds,
 *     ghcrPull (the one pull credential both sides log in to ghcr.io with, or
 *       null: compose/ghcr-login.js), allowDegraded, isComposeLocal, isDirectDeploy,
 *     composeLocalBuildPromise, sshKeyPath, onProgress,
 *     reconverge (planComposeHaReconverge: { promoted, retired } on a pair a
 *       failover swapped, else null)
 *   Filled in by the effects:
 *     standbyRegion, sharedSshKeyId,
 *     primary{ip, serverId, stack, region, serverType}, standby{...same},
 *       resolved by ROLE: `stack` is the Pulumi stack the node was born as
 *       ('primary'|'standby'), which keeps its location, firewall name and
 *       WireGuard address whatever its role (R11),
 *     loadedProjectConfig, pendingEnvConfig,
 *     replActive, replLastState, degraded
 */
import { readFileSync } from 'node:fs';
import * as p from '@clack/prompts';
import { c, link } from '../../colors.js';
import { loadProjectConfig, registerProject, updateProjectConfig } from '../../config.js';
import {
  DNS_PROVIDERS,
  getDnsProvider,
  haHealthCheckName,
  hasAutomatedDns,
} from '../../dns-provider.js';
import { knownHostsPathForKey, seedKnownHosts } from '../../host-keys.js';
import { replicationPeerIpFor } from '../../iac/program-inputs.js';
import { infraStepSkips } from '../../iac/state-seal.js';
import { writeOperatorRulesAfterUp } from '../../operator-ip.js';
import { perfAsync } from '../../perf.js';
import { providerFor, providerIdFor } from '../../providers/index.js';
import { haClassMessage, haStandbyType } from '../../sizing.js';
import { VERSION } from '../../version.js';
import { ACME_DISARM_ENV, ACME_DISARMED_CA_SERVER } from '../acme-role.js';
import { backupFenceRecord, backupFenceWarning, writeComposeBackupFence } from '../backup-fence.js';
import { queueBootTiming } from '../boot-timing.js';
import { VC_COMPOSE } from '../compose/command.js';
import { assertDbMadeByThisStack } from '../compose/db-ledger-preflight.js';
import { ensureGhcrLoginOn } from '../compose/ghcr-login.js';
import {
  assertComposeStandbyNotPromotedOutside,
  buildReplicationOverlay,
  composePsqlRunner,
  configurePrimaryReplication,
  configureStandbyReplication,
  ensurePrimaryReplicationAccess,
  openWireguardPortHetznerFirewall,
  openWireguardPortUfw,
  readComposeDbLineage,
} from '../compose/ha.js';
import { assertReseedTargetNotServing, composeHaStackOf } from '../compose/ha-role-swap.js';
import {
  dockerLoginOnServer,
  pullComposeImages,
  runDatabaseAudits,
  setupComposeBackupCron,
  setupServer,
  setupServerFiles,
  sshRun,
  sshRunAsync,
  startComposeStack,
  waitForAdminReady,
  waitForDockerReady,
  waitForSSH,
} from '../compose/index.js';
import { requireDeployKey } from '../deploy-key.js';
import { requireDnsSetup } from '../dns-result.js';
import { preserveSafetyFields } from '../env-safety-fields.js';
import { readReplicaState } from '../failover-guard.js';
import { resolvePublicA } from '../public-dns-lookup.js';
import {
  assertReplicationStreamingOrDegraded,
  probeStreaming,
  replicationStateOf,
  verifyStreaming,
} from '../replication.js';
import { clearRetiredFence, fenceRetiredNode } from '../retired-fence.js';
import { envS3Record } from '../s3-record.js';
import {
  clearDiscardableStandby,
  discardableReseedLine,
  readDiscardableStandby,
} from '../standby-lineage.js';
import { COMPOSE_HA_INFRA_STEP } from '../state.js';
import { generateSSHKeyPair, mergeRemoteDotenv, pinnedSshOptsString } from '../utils.js';
import { writeComposeWalgRole } from '../walg-role.js';
import { exchangeAndBringUpTunnel, wgIpOf } from '../wireguard.js';

/** Shared service-opts object rebuilt from ctx (identical to the inline const). */
const haServiceOpts = (ctx) => {
  const services = ctx.services ?? {};
  return {
    domain: ctx.domain,
    image: ctx.imageRef,
    observability: services.observability,
    n8n: services.n8n,
    metabase: services.metabase,
    redis: services.redis,
    bundlePath: ctx.bundlePath,
    // The add-on job's attempt id, for reconcile.sh's environment.
    attemptId: ctx.attemptId,
  };
};

/** A node's Pulumi stack (birth identity); a node without one is its role's. */
const stackOf = (node, role) => node?.stack ?? role;

/** The node born as `stack`, whatever its role now. */
const nodeOfStack = (ctx, stack) =>
  [ctx.primary, ctx.standby].find((n, i) => stackOf(n, i === 0 ? 'primary' : 'standby') === stack);

/** psql replica-state reader for one compose node. */
const readNodeState = (ctx, ip) =>
  readReplicaState({
    exec: composePsqlRunner(ip, ctx.sshKeyPath, `/opt/${ctx.projectConfig.projectName}`),
  });

/** Every output later steps read, on both arms. */
const INFRA_OUTPUTS = ['serverIp', 'serverId', 'firewallId'];
const recordedInfraIsComplete = (recorded) =>
  ['primary', 'standby'].every((arm) => INFRA_OUTPUTS.every((key) => !!recorded[arm]?.[key]));

/** Each arm's recorded server is the one .vibecarbon.json records for its stack. */
function recordedInfraMatchesConfig(recorded, { envConfig, projectName, environment }) {
  return ['primary', 'standby'].every((stack) => {
    const entry = (envConfig?.servers ?? []).find(
      (sv) => composeHaStackOf(sv, projectName, environment) === stack,
    );
    return (
      !!entry &&
      String(entry.id) === String(recorded[stack].serverId) &&
      entry.ip === recorded[stack].serverIp
    );
  });
}

/** The provider still has both recorded servers. A failed probe is a miss. */
async function recordedServersExist(recorded, provider) {
  const probe = async (arm) => {
    try {
      return (await provider.getServerSummary(recorded[arm].serverId)) ?? null;
    } catch {
      return null;
    }
  };
  const summaries = await Promise.all([probe('primary'), probe('standby')]);
  return summaries.every(Boolean);
}

/**
 * Provision BOTH VPS via two parallel Pulumi stacks (one per cluster). Uploads
 * a single shared Hetzner SSH key (both stacks reference its ID — creating the
 * same public key twice is a 409). Pre-inits the S3 Pulumi backend before the
 * parallel up() so a freshly-created bucket doesn't NoSuchBucket-race. Sets
 * ctx.primary / ctx.standby / ctx.standbyRegion / ctx.sharedSshKeyId.
 */
/**
 * Wait for both regions' `pulumi up`, even when one fails first. Returning on
 * the first failure ends the CLI with the other update still running, which
 * leaves that stack half built and locked until the next deploy or destroy
 * clears it. k8s-ha waits for both clusters the same way.
 *
 * @param {[Promise<object>, Promise<object>]} ups - primary, then standby
 * @returns {Promise<[object, object]>}
 */
async function settleBothRegions(ups) {
  const [primary, standby] = await Promise.allSettled(ups);
  const failed = [primary, standby].filter((r) => r.status === 'rejected');
  if (failed.length === 0) return [primary.value, standby.value];
  if (failed.length === 1) throw failed[0].reason;
  const { summarizePulumiError } = await import('../../iac/index.js');
  throw new Error(
    `HA deploy failed: primary: ${summarizePulumiError(primary.reason)} | ` +
      `standby: ${summarizePulumiError(standby.reason)}`,
  );
}

async function haProvisionServers(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { environment, sshKeyPath, region, apiToken, s3Config, imageRef, envConfig } = ctx;
  // Servers on record and this machine lacks the key they trust: stop before
  // the key below is made and handed to both stacks (deploy-key.js).
  requireDeployKey({ environment, envConfig, keyPath: sshKeyPath });
  if (!imageRef) {
    throw new Error(
      'compose-ha deploy requires ctx.imageRef (ghcr.io/<owner>/<repo>:<tag>), build pipeline changed in Lever 1',
    );
  }
  // Resolved once per flow — see providerFor() in lib/providers/index.js.
  const Provider = providerFor(envConfig);
  // RCA (2026-07-22): this fallback is unreachable in practice — the
  // orchestrator's compose-ha ctx build (deploy/orchestrator.js) already
  // sets ctx.serverType via `serverType || Provider.DEFAULT_COMPOSE_TYPE`
  // before this effect ever runs. Kept as the effect's own defensive
  // default (e.g. direct/test invocation without the orchestrator) and
  // routed through the SAME static as the orchestrator's fallback —
  // DEFAULT_COMPOSE_TYPE, not a separate DEFAULT_COMPOSE_HA_TYPE — so the
  // two can't drift apart again.
  const serverType = ctx.serverType || Provider.DEFAULT_COMPOSE_TYPE;
  ctx.serverType = serverType;
  const provider = new Provider(apiToken);

  // Use the caller-specified secondary region, or the provider's default
  // standby for this primary — a different region on the SAME continent, so
  // an unspecified standby never puts replication on a transatlantic hop
  // (B0: the old COMPOSE_HA_FALLBACK_REGIONS list sent ash/hil to nbg1).
  //
  // A reconverge (R12) keeps each stack at its BIRTH location, read from the
  // persisted servers[]: the failover swapped envConfig.region and
  // secondaryRegion, and handing the `-primary` stack the promoted node's
  // region would plan a replacement of the retired server.
  const birth = (stack) =>
    [ctx.reconverge?.promoted, ctx.reconverge?.retired].find((n) => n?.stack === stack);
  const primaryStackRegion = birth('primary')?.region ?? region;
  const standbyRegion =
    birth('standby')?.region ??
    (ctx.secondaryRegion ||
      // Fits the primary's type without shrinking it, as the wizard's default.
      Provider.getDefaultStandbyRegion(primaryStackRegion, ['compose'], { compose: serverType }));
  // The standby STACK's region; re-pointed at the role standby's once the pair
  // is resolved below (the same node unless this is a reconverge).
  ctx.standbyRegion = standbyRegion;

  // The standby's SKU is resolved FOR ITS OWN REGION, exactly as k8s-ha has
  // always done (effects/k8s-ha.js). An SKU stocked where the primary lives is
  // not necessarily stocked in the standby's region, and plan availability
  // FLUXES — Vultr's per-region plan list moved under us twice in one week
  // (2026-08-08 vs 2026-08-19). Passing the primary's type straight through
  // meant a default compose-HA deploy could provision a primary fine and then
  // fail placing the standby, with an error naming a region the operator never
  // chose (getDefaultStandbyRegion picked it).
  //
  // A type the standby region does not stock is re-picked there for the
  // compose role (src/lib/sizing.js haStandbyType): the cheapest stocked
  // candidate with at least the primary type's vCPUs and RAM, in the
  // primary's CPU class where the standby location sells it, so the two
  // sides run the same class of hardware whenever they can (a slower standby
  // was the critical path of a measured HA deploy). When no candidate there
  // has the vCPUs, the RAM alone decides (the old stand-in rule), so a
  // standby can then have fewer vCPUs than its primary, and the deploy's
  // class warning says so.
  //
  // haStandbyType keeps the provider's ARM->x86 rescue
  // (resolveServerTypeForRegion; vibecarbon is amd64-only, see
  // deploy/platform.js), so an environment predating that standardization
  // converges here too.
  //
  // A compose scale replaces a server outside the programs and records its new
  // type on that server's servers[] entry (a primary-only scale leaves the
  // env-level serverType alone). Each stack keeps its server's recorded type,
  // or `up` would resize the scaled server back; only a type this deploy was
  // asked for (`deploy -server-type`, ctx.serverTypeRequested) applies to both
  // stacks, even one equal to the env's recorded type.
  //
  // Before the standby server exists, a first deploy that failed after the
  // skeleton save has the standby type it resolved on record under
  // ha.pendingStandby, for the location it resolved it for. A rerun to that
  // location places the same type.
  const pendingStandby = envConfig?.ha?.pendingStandby;
  const recordedType = (stack) =>
    ctx.serverTypeRequested
      ? undefined
      : ((envConfig?.servers ?? []).find(
          (sv) => composeHaStackOf(sv, projectName, environment) === stack,
        )?.serverType ??
        (stack === 'standby' && pendingStandby?.region === standbyRegion
          ? pendingStandby.serverType
          : undefined));
  const primaryStackServerType = recordedType('primary') ?? serverType;
  ctx.primaryStackServerType = primaryStackServerType;
  const standbyServerType =
    recordedType('standby') ?? haStandbyType(Provider, serverType, standbyRegion, 'compose');
  if (!standbyServerType) {
    // The deploy wizard refuses this before anything is created; a direct
    // caller gets the same cause rather than a null type at the provider.
    throw new Error(
      `no compose server of at least ${serverType}'s size is orderable in ${standbyRegion} right now`,
    );
  }
  ctx.standbyServerType = standbyServerType;
  // Which CPU class each side runs and why, led by the adjusted sizes when
  // the standby's differs (one class for both whenever the two locations
  // share one, src/lib/sizing.js haClassMessage).
  if (!recordedType('standby')) {
    const message = haClassMessage(Provider, {
      primaryRegion: primaryStackRegion,
      standbyRegion,
      primary: { compose: primaryStackServerType },
      standby: { compose: standbyServerType },
      environment,
    });
    if (message) p.log[message.level](message.line);
  }

  // Generate SSH key pair (required above when servers are on record).
  generateSSHKeyPair(sshKeyPath);
  const publicKey = readFileSync(`${sshKeyPath}.pub`, 'utf-8').trim();

  // Upload SSH key to Hetzner once, then share its ID across both Pulumi stacks.
  const sharedSshKeyName = `${projectName}-${environment}-key`;
  const sharedSshKeyId = String(await provider.createSSHKey(sharedSshKeyName, publicKey));
  ctx.sharedSshKeyId = sharedSshKeyId;

  const { upStack } = await import('../../iac/index.js');
  ctx.onProgress(`Provisioning VPS in ${primaryStackRegion} and ${standbyRegion}...`);

  // No backend pre-init here any more. It existed because parallel `stack
  // select` against a just-created bucket raced the backend's own metadata
  // write; the per-bucket state lock (lib/iac/state-lock.js) serializes the two
  // stacks' selects and refreshes in every scope, so the race it worked around
  // cannot occur. Removing it also drops the `__init` stack create and delete
  // it performed on every HA deploy.
  const allowedSshIps = (ctx.projectConfig.operatorCidrs ?? []).map((e) => e.cidr);
  // CD2 — lazy dispatch through the provider class (no named
  // buildHetznerComposeProgram import) so Phase B providers slot in without
  // editing this file.
  //
  // Each program declares the replication rule (UDP 51821) from its peer's
  // recorded address, keyed by stack (replicationPeerIpFor), as k8s-ha's do:
  // haSetupServerFiles writes it over REST, and an up that did not declare it
  // reset the firewall without it (Hetzner replaced the whole firewall). None
  // on a first deploy, when no peer is on record yet.
  const primaryProgram = await Provider.getComposeProgram({
    projectName,
    environment: `${environment}-primary`,
    sshPublicKey: publicKey,
    existingSshKeyId: sharedSshKeyId,
    location: primaryStackRegion,
    serverType: primaryStackServerType,
    labels: { 'managed-by': 'vibecarbon', role: 'primary' },
    allowedSshIps,
    replicationPeerIp: replicationPeerIpFor(envConfig, `${environment}-primary`),
  });
  const standbyProgram = await Provider.getComposeProgram({
    projectName,
    environment: `${environment}-standby`,
    sshPublicKey: publicKey,
    existingSshKeyId: sharedSshKeyId,
    location: standbyRegion,
    serverType: standbyServerType,
    labels: { 'managed-by': 'vibecarbon', role: 'standby' },
    allowedSshIps,
    replicationPeerIp: replicationPeerIpFor(envConfig, `${environment}-standby`),
  });
  // Everything the two programs receive. A warm deploy with the same inputs
  // returns the outputs the last complete run recorded, without two no-op
  // Pulumi runs (13-19 s of a 56-95 s warm deploy), as k8s's `k3s-infra` does.
  // Any other input, including an operator CIDR, runs Pulumi. The CLI version
  // is an input because a new release can change the programs. A reconverge
  // always runs Pulumi: it rebuilds the retired server, which may be gone.
  // The replication peers are not listed: each is the other stack's recorded
  // server address, and recordedInfraMatchesConfig below runs Pulumi when
  // either differs from the outputs recorded here.
  const infraInputs = {
    projectName,
    environment,
    provider: providerIdFor(envConfig),
    primaryRegion: primaryStackRegion,
    standbyRegion,
    primaryServerType: primaryStackServerType,
    standbyServerType,
    sshPublicKey: publicKey,
    sharedSshKeyId,
    allowedSshIps,
    stateBucket: s3Config?.stateBucket ?? null,
    cliVersion: VERSION,
  };
  const state = ctx.state;
  // The seal marker is part of the decision (lib/iac/state-seal.js): a pair
  // deployed before its state was sealed runs both ups once more.
  const recorded =
    !ctx.reconverge &&
    state &&
    infraStepSkips(state, COMPOSE_HA_INFRA_STEP, infraInputs, [
      `${environment}-primary`,
      `${environment}-standby`,
    ])
      ? state.getStepResult(COMPOSE_HA_INFRA_STEP)
      : null;
  // The ledger is not trusted over reality. It is reused only when every
  // output later steps read is present, it names the servers .vibecarbon.json
  // records, and the provider still has both. Anything else runs Pulumi as
  // before, which also repairs a server deleted out of band.
  const reusable =
    !!recorded &&
    recordedInfraIsComplete(recorded) &&
    recordedInfraMatchesConfig(recorded, { envConfig, projectName, environment }) &&
    (await recordedServersExist(recorded, provider));
  if (reusable) {
    ctx.onProgress('Infrastructure unchanged, skipping Pulumi');
  } else {
    state?.startStep(COMPOSE_HA_INFRA_STEP, infraInputs);
  }
  const [primaryResult, standbyResult] = reusable
    ? [{ outputs: recorded.primary }, { outputs: recorded.standby }]
    : await perfAsync('deploy.ha.compose.iac.upStack.fan', () =>
        settleBothRegions([
          perfAsync('deploy.ha.compose.iac.upStack.primary', () =>
            upStack(`${environment}-primary`, primaryProgram, {
              perfStem: 'deploy.ha.compose.iac.upStack.primary',
              provider: providerIdFor(envConfig),
              providerToken: apiToken,
              s3Config,
              projectName,
              ledger: state,
              // Recover stale-EMPTY outputs reads in place (read-only poll inside
              // upStack); the hard gate below stays the loud last resort. This
              // path is the MOST exposed member of the class: two parallel ups
              // against a possibly-fresh state bucket.
              requiredOutputs: ['serverIp'],
              // What a stalled resize's stop names (lib/iac/resize-stall.js).
              resizeStall: { ...ctx.resizeStall, side: 'primary' },
            }),
          ),
          perfAsync('deploy.ha.compose.iac.upStack.standby', () =>
            upStack(`${environment}-standby`, standbyProgram, {
              perfStem: 'deploy.ha.compose.iac.upStack.standby',
              provider: providerIdFor(envConfig),
              providerToken: apiToken,
              s3Config,
              projectName,
              ledger: state,
              requiredOutputs: ['serverIp'],
              resizeStall: { ...ctx.resizeStall, side: 'standby' },
            }),
          ),
        ]),
      );
  // Hard gate, twin of the single-compose one in effects/index.js: a stale S3
  // state read right after stack creation can return a "successful" up with
  // EMPTY outputs. This path is MORE exposed than the single-node one — two
  // upStack calls run in PARALLEL against a state bucket the deploy may have
  // just created — and an undefined ip here cascades into "Primary: undefined",
  // waitForSSH, and a servers[] entry with no address.
  for (const [role, result] of [
    ['primary', primaryResult],
    ['standby', standbyResult],
  ]) {
    if (!result.outputs?.serverIp) {
      throw new Error(
        `provision-ha-servers: Pulumi up returned no serverIp output for the ${role}, ` +
          'almost always a stale S3 state-backend read right after stack creation. ' +
          `Re-run the deploy; if it persists, inspect \`pulumi stack output\` for ` +
          `stack '${environment}-${role}'.`,
      );
    }
  }
  // Both arms passed the gate: only now is the run recorded as complete.
  if (!reusable) {
    // A provider whose programs leave the operator rules to REST
    // (OPERATOR_RULES_AFTER_UP) made each firewall with no SSH rule: write
    // it now, before the first ssh (the wait-for-ssh step), as deployK3s
    // does. Nothing on every other provider. Before the step completes, so
    // a deploy stopped in between runs the ups and this again.
    for (const side of ['primary', 'standby']) {
      await writeOperatorRulesAfterUp({
        Provider,
        apiToken,
        projectName,
        stackName: `${environment}-${side}`,
        operatorCidrs: ctx.projectConfig.operatorCidrs ?? [],
      });
    }
    state?.completeStep(COMPOSE_HA_INFRA_STEP, {
      primary: primaryResult.outputs,
      standby: standbyResult.outputs,
    });
  }
  // firewallId is persisted per server so `scale`'s blue-green replacement can
  // re-attach it — each HA node has its OWN firewall (one per stack), so this
  // cannot be an env-level field.
  const byStack = {
    primary: {
      ip: primaryResult.outputs.serverIp,
      serverId: primaryResult.outputs.serverId,
      firewallId: primaryResult.outputs.firewallId || null,
      stack: 'primary',
      region: primaryStackRegion,
      serverType: primaryStackServerType,
    },
    standby: {
      ip: standbyResult.outputs.serverIp,
      serverId: standbyResult.outputs.serverId,
      firewallId: standbyResult.outputs.firewallId || null,
      stack: 'standby',
      region: standbyRegion,
      serverType: standbyServerType,
    },
  };
  // Resolve the pair by ROLE (R12). On a reconverge the promoted node (born as
  // the standby stack) is the primary; otherwise the stacks are the roles.
  const primaryStack = ctx.reconverge?.promoted?.stack ?? 'primary';
  ctx.primary = byStack[primaryStack];
  ctx.standby = byStack[primaryStack === 'primary' ? 'standby' : 'primary'];
  ctx.standbyRegion = ctx.standby.region;
  // The promoted node holds every write since the failover: its stack must
  // still be the server the config calls primary. (A retired server Pulumi had
  // to recreate is fine, it is reseeded anyway.)
  const promotedIp = ctx.reconverge?.promoted?.ip;
  if (promotedIp && promotedIp !== ctx.primary.ip) {
    throw new Error(
      `provision-ha-servers: the ${primaryStack} stack's server is ${ctx.primary.ip}, but the ` +
        `config records the promoted primary at ${promotedIp}. refusing to reconverge onto a ` +
        'server that does not hold the primary database; check .vibecarbon/state.json servers[]',
    );
  }

  p.log.success(`Primary: ${c.info(ctx.primary.ip)} (${ctx.primary.region})`);
  p.log.success(`Standby: ${c.info(ctx.standby.ip)} (${ctx.standby.region})`);
}

/**
 * Persist server info immediately (status:'deploying') so `destroy` can clean
 * up if deploy fails later. Loads the on-disk projectConfig ONCE and stashes it
 * (+ the pending env entry) on ctx for the finalize effect to reuse.
 *
 * `ctx.backupS3Config` is the backups target the deploy's s3-setup settled on
 * (settleBackupsBucket), exactly the shape of `backupS3`, so it is recorded
 * as is.
 *
 * @param {Record<string, any> & {
 *   backupS3Config: import('../../backups-bucket.js').BackupsTarget | null,
 * }} ctx
 */
async function haPersistPendingConfig(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const {
    environment,
    envConfig,
    region,
    standbyRegion,
    serverType,
    // Set by haProvisionServers, which resolved it for the standby's OWN
    // region. Read from ctx like standbyRegion beside it — the const in that
    // function is not in scope here, and referencing it bare threw
    // `standbyServerType is not defined` at this very step (live CI l2,
    // 2026-08-20), AFTER both servers were already provisioned.
    standbyServerType,
    primary,
    standby,
    domain,
    dnsProvider,
    dnsZoneId,
    s3Config,
    backupS3Config,
    backupConfig,
    services,
  } = ctx;

  const loadedProjectConfig = loadProjectConfig() || { projectName, environments: {} };
  // The per-environment storage fields this save must carry forward (on
  // disk, else from the last deploy): the bucket creation time, the app key
  // record destroy revokes, and the unfenced-bucket marks.
  const priorS3 = {
    ...envConfig.s3,
    ...loadedProjectConfig.environments?.[environment]?.s3,
  };
  // Each entry is named and stacked by the node's STACK (its birth identity);
  // the roles are ha.primary / ha.standby, which name the stack serving each
  // (resolvePair): the same stacks on a normal deploy, crosswise after a
  // failover, where the reconverge keeps the promoted node primary. Role
  // primary first.
  const serverEntry = (node, role, fallbackRegion, fallbackType) => {
    const stack = `${environment}-${stackOf(node, role)}`;
    return {
      name: `${projectName}-${stack}`,
      stack,
      id: node.serverId,
      ip: node.ip,
      ...(node.firewallId && { firewallId: node.firewallId }),
      region: node.region ?? fallbackRegion,
      serverType: node.serverType ?? fallbackType,
    };
  };
  const primaryEntry = serverEntry(primary, 'primary', region, serverType);
  // The standby's OWN resolved type, not the primary's: scale and failover
  // read this back, and recording the primary's SKU here would send a later
  // resize at a type the standby's region may not stock.
  const standbyEntry = serverEntry(standby, 'standby', standbyRegion, standbyServerType);
  // The deploy result's nodes (the orchestrator's final save): these records,
  // with the role each plays.
  ctx.nodes = [
    { role: 'primary', ...primaryEntry },
    { role: 'standby', ...standbyEntry },
  ];
  const primaryRegion = primary.region ?? region;
  const secondaryRegion = standby.region ?? standbyRegion;
  // Built on the record as it is on disk now, never on envConfig (the record
  // from before this deploy): the orchestrator's skeleton save has already
  // written this deploy's own fields (imageSet, lastAttemptId), and spreading
  // the older record put the previous deploy's back. haFinalizeConfig's save
  // spreads this record, so the env kept them through the deploy: scale,
  // restore and failover ran the previous deploy's image set, and the add-on
  // status file never named the env's attempt (DigitalOcean compose-ha, GitHub
  // run 43680508383). The orchestrator's final save reads the disk for the
  // same reason.
  const onDiskEnv = loadedProjectConfig.environments?.[environment] ?? envConfig;
  const pendingEnvConfig = {
    ...onDiskEnv,
    status: 'deploying',
    deployMode: 'compose-ha',
    provider: providerIdFor(envConfig),
    region: primaryRegion,
    secondaryRegion,
    serverType,
    ha: {
      enabled: true,
      failoverRegion: secondaryRegion,
      primary: { stack: primaryEntry.stack },
      standby: { stack: standbyEntry.stack },
    },
    servers: [primaryEntry, standbyEntry],
    domain: domain || null,
    dnsProvider: dnsProvider || null,
    // Registry-driven: ANY automated backend with a zone persists (the
    // pre-convergence nested ternary returned null for unknown providers —
    // hazard H10, which silently disabled failover's flip and destroy's DNS
    // cleanup). Mirror of orchestrator.js's k8s persist.
    dns:
      hasAutomatedDns(dnsProvider) && dnsZoneId
        ? { provider: dnsProvider, zoneId: dnsZoneId }
        : null,
    // s3.accessKey intentionally NOT persisted — the secret scanner gates every
    // deploy against files in cwd, and .vibecarbon.json has no gitignore/local
    // match. prompts.js falls back to Provider.promptObjectStorageCredentials()
    // (C7d) when accessKey is missing, so runtime still resolves.
    ...(s3Config && { s3: envS3Record(s3Config, priorS3) }),
    ...(backupS3Config && { backupS3: backupS3Config }),
    ...(backupConfig && { backup: backupConfig }),
    services,
    // The id this deploy's add-on job runs with (haServiceOpts): readers
    // trust the job's status file only when it names this.
    lastAttemptId: ctx.attemptId ?? onDiskEnv.lastAttemptId,
  };
  persistComposeHaEnv(environment, envConfig, pendingEnvConfig);
  ctx.loadedProjectConfig = loadedProjectConfig;
  ctx.pendingEnvConfig = pendingEnvConfig;
}

/**
 * Write this deploy's env entry (and the project provider) onto the file as it
 * is now, under the config lock: every other environment and top-level field
 * keeps what was saved since this deploy loaded the config, and so do the
 * env's safety records (a stranded write fence, the journals, the standby's
 * proof, a pending state sync), except the ones in `owns`.
 */
function persistComposeHaEnv(environment, envConfig, envEntry, { owns = [] } = {}) {
  updateProjectConfig((config) => {
    config.provider = providerIdFor(envConfig);
    config.environments = config.environments ?? {};
    config.environments[environment] = preserveSafetyFields(
      config.environments[environment],
      envEntry,
      { owns },
    );
  });
}

/** Wait for SSH on both servers; hard-fail if either times out. */
async function haWaitForSsh(ctx) {
  const { primary, standby, sshKeyPath } = ctx;
  ctx.onProgress('Waiting for servers to become available...');
  const [primaryReady, standbyReady] = await perfAsync('deploy.ha.compose.waitForSSH.both', () =>
    Promise.all([waitForSSH(primary.ip, sshKeyPath, 30), waitForSSH(standby.ip, sshKeyPath, 30)]),
  );
  if (!primaryReady || !standbyReady) {
    throw new Error('Timed out waiting for SSH on one or both servers');
  }
}

/** Seed the per-env known_hosts pin with BOTH servers' real host keys. */
async function haSeedKnownHosts(ctx) {
  const { primary, standby, sshKeyPath } = ctx;
  const haKnownHostsPath = knownHostsPathForKey(sshKeyPath);
  await Promise.all([primary.ip, standby.ip].map((ip) => seedKnownHosts(haKnownHostsPath, ip)));
}

/** cloud-init + firewall + auto-updates on both servers (parallel). */
async function haSetupServers(ctx) {
  const { primary, standby, sshKeyPath, envConfig } = ctx;
  ctx.onProgress('Configuring servers...');
  // Provider-owned readiness budget (BaseProvider.CLOUD_INIT_READY_TIMEOUT_MS),
  // resolved the same way the single-server path does. Omitting it fell back to
  // setupServer's Hetzner-calibrated 180s default, which aborted a DO standby
  // whose cloud-init (docker-ce install) legitimately finished at 313s — the
  // compose-HA sibling of the d1 RCA that added DO's 600s override.
  const timeoutMs = providerFor(envConfig).CLOUD_INIT_READY_TIMEOUT_MS;
  await perfAsync('deploy.ha.compose.cloudInitReady.both', () =>
    Promise.all([
      setupServer(primary.ip, sshKeyPath, timeoutMs),
      setupServer(standby.ip, sshKeyPath, timeoutMs),
    ]),
  );
  // First-boot timing (`[perf] deploy.ha.compose.<role>.boot.*`, VIBECARBON_PERF only):
  // queued now, read once the command is over (lib/deploy/boot-timing.js).
  queueBootTiming(
    [
      { ip: primary.ip, prefix: 'deploy.ha.compose.primary' },
      { ip: standby.ip, prefix: 'deploy.ha.compose.standby' },
    ],
    sshKeyPath,
  );
}

/**
 * Wait for the Docker daemon on both servers before any login/pull/build.
 * dockerLoginOnServer can fire before dockerd is listening, silently "succeed",
 * then reconcile.sh hits `unauthorized` — this race bit standby historically.
 */
async function haWaitDockerReady(ctx) {
  const { primary, standby, sshKeyPath } = ctx;
  await perfAsync('deploy.ha.compose.dockerReady.both', () =>
    Promise.all([
      waitForDockerReady(primary.ip, sshKeyPath),
      waitForDockerReady(standby.ip, sshKeyPath),
    ]),
  );
}

/**
 * Put the app image on BOTH servers, WITHOUT awaiting: it
 * overlaps setupServerFiles, mergeWalgRole, pullImages, DNS and restore-tls,
 * and haStartComposeStack is the barrier (ctx.imageTransferPromise).
 *
 * Local mode: the ONE local build the orchestrator started beside provisioning
 * (amd64, compose/app-image.js) goes to each server by layer delta, the same
 * path single compose uses. Each server pulls the runtime base itself, so only
 * the app's own layers leave this machine, and both nodes get the identical
 * image under the tag their compose resolves (ctx.imageRef, the APP_IMAGE
 * haServiceOpts stamps). compose-ha used to build natively on each server as
 * well, after the local build had already made the image (DO e2e 2026-11-02:
 * a 117 s two-server build fan, 51 s of it blocking compose up). That build
 * dated from before the delta, when a cross-region whole-image `docker save`
 * pipe hung past the deploy timeout, and from ARM servers building for their
 * own architecture; vibecarbon is amd64 only since 2026-07-30 (platform.js).
 *
 * Direct mode (no local docker, or -direct): there is no local image, so each
 * server builds it over DOCKER_HOST=ssh://. Push mode never reaches this step
 * (its when-gate): the servers pull from GHCR.
 */
async function haTransferImage(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { primary, standby, sshKeyPath, imageRef, isComposeLocal, isDirectDeploy } = ctx;
  const nodes = [
    ['primary', primary],
    ['standby', standby],
  ];
  // A server-side failure names the node it happened on; each one is loud at
  // the barrier.
  const onNode = (role, ip, promise) =>
    promise.catch((err) => {
      throw new Error(`${role} ${ip}: ${err?.message ?? err}`, { cause: err });
    });
  if (isComposeLocal) {
    const { deliverComposeAppImage } = await import('../compose/app-image.js');
    ctx.onProgress('Sending the app image to primary + standby (layer delta)...');
    ctx.imageTransferMarker = 'deploy.ha.compose.imageTransfer';
    ctx.imageTransferPromise = perfAsync(`${ctx.imageTransferMarker}.fan`, () =>
      Promise.all(
        // The one local build is awaited inside each arm; its failure is
        // this machine's and stays unprefixed. A node's base pull or delta
        // failure names the node (label).
        nodes.map(([role, node]) =>
          deliverComposeAppImage({
            ip: node.ip,
            sshKeyPath,
            tag: imageRef,
            built: ctx.composeLocalBuildPromise,
            label: `${role} ${node.ip}`,
          }),
        ),
      ),
    );
  } else if (isDirectDeploy) {
    const { buildRemote } = await import('../remote-build.js');
    const { collectComposeBuildArgs } = await import('../compose/build-args.js');
    const haBuildArgs = collectComposeBuildArgs(process.cwd(), { projectName });
    ctx.onProgress('Building the app image on primary + standby (no local docker)...');
    // Direct mode keeps the remoteBuild markers, for the fan and the await.
    ctx.imageTransferMarker = 'deploy.ha.compose.remoteBuild';
    ctx.imageTransferPromise = perfAsync(`${ctx.imageTransferMarker}.fan`, () =>
      Promise.all(
        nodes.map(([role, node]) =>
          onNode(
            role,
            node.ip,
            buildRemote(
              node.ip,
              sshKeyPath,
              imageRef,
              process.cwd(),
              haBuildArgs,
              ctx.dockerHubCreds,
            ).then((ok) => {
              if (!ok) throw new Error('remote build failed');
            }),
          ),
        ),
      ),
    );
  }
  // No-op rejection handler so an in-flight failure doesn't surface as an
  // unhandledRejection before haStartComposeStack attaches its await; the real
  // throw still happens at the barrier (awaiting a rejected promise rethrows).
  ctx.imageTransferPromise?.catch(() => {});
}

/**
 * Fan-out setup: bundle upload + WireGuard firewall opening (UFW + cloud
 * firewall, both directions for post-failover symmetry) + registry logins on
 * each side: Docker Hub when creds are present, then ghcr.io made to match
 * the one pull credential the deploy resolved (ctx.ghcrPull; null removes a
 * login, compose/ghcr-login.js). A side's two logins edit the same docker
 * login file, so they run one after the other; everything else is
 * independent → one Promise.all under `deploy.ha.compose.setupFan`. The
 * cloud-firewall openers are non-fatal (B0-1): they warn and resolve, so the
 * bare Promise.all is safe.
 */
async function haSetupServerFiles(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { primary, standby, sshKeyPath, apiToken, dockerHubCreds, environment } = ctx;
  const ghcrPull = ctx.ghcrPull ?? null;
  // Conditional on purpose: BaseProvider throws on a falsy token, and the
  // opener's contract is to no-op without credentials.
  const provider = apiToken ? new (providerFor(ctx.envConfig))(apiToken) : null;
  ctx.onProgress('Copying project files...');
  const serviceOpts = haServiceOpts(ctx);
  // Both read the one rendered bundle, which the deploy removes once its
  // dispatch settles (orchestrator): awaited below even when another task
  // fails first, so no upload is still packing it then.
  const bundleUploads = [
    perfAsync('deploy.ha.compose.setupFiles.primary', () =>
      setupServerFiles(primary.ip, sshKeyPath, projectName, serviceOpts),
    ),
    perfAsync('deploy.ha.compose.setupFiles.standby', () =>
      setupServerFiles(standby.ip, sshKeyPath, projectName, serviceOpts),
    ),
  ];
  const setupTasks = [
    ...bundleUploads,
    perfAsync('deploy.ha.compose.openWgPortUfw.primary', () =>
      openWireguardPortUfw(primary.ip, standby.ip, sshKeyPath),
    ),
    perfAsync('deploy.ha.compose.openWgPortUfw.standby', () =>
      openWireguardPortUfw(standby.ip, primary.ip, sshKeyPath),
    ),
    perfAsync('deploy.ha.compose.cloudFirewallWg.primary', () =>
      openWireguardPortHetznerFirewall(
        `${projectName}-${environment}-${stackOf(primary, 'primary')}`,
        standby.ip,
        provider,
      ),
    ),
    perfAsync('deploy.ha.compose.cloudFirewallWg.standby', () =>
      openWireguardPortHetznerFirewall(
        `${projectName}-${environment}-${stackOf(standby, 'standby')}`,
        primary.ip,
        provider,
      ),
    ),
  ];
  for (const [side, node] of [
    ['primary', primary],
    ['standby', standby],
  ]) {
    setupTasks.push(
      (async () => {
        if (dockerHubCreds) {
          await perfAsync(`deploy.ha.compose.dockerLogin.${side}`, () =>
            dockerLoginOnServer(node.ip, sshKeyPath, dockerHubCreds),
          );
        }
        await perfAsync(`deploy.ha.compose.ghcrLogin.${side}`, () =>
          ensureGhcrLoginOn(node.ip, sshKeyPath, ghcrPull),
        );
      })(),
    );
  }
  try {
    await perfAsync('deploy.ha.compose.setupFan', () => Promise.all(setupTasks));
  } finally {
    await Promise.allSettled(bundleUploads);
  }

  // The WireGuard ports are open on both nodes, so the tunnel can come up now,
  // in the background, while the pulls and the stack start run. It is apt work
  // on both nodes (48 s measured), serial at the end of the deploy otherwise.
  // A reconverge keeps its own explicit call (reconvergeReplication). The no-op
  // catch only stops an unhandled rejection while nothing awaits the promise;
  // haConfigureReplication awaits the original, so the failure surfaces there
  // with its own message.
  if (!ctx.reconverge) {
    ctx.earlyTunnel = perfAsync('deploy.ha.replication.transportEarly', () =>
      exchangeAndBringUpTunnel({
        primaryIp: primary.ip,
        standbyIp: standby.ip,
        sshKeyPath,
      }),
    );
    ctx.earlyTunnel.catch(() => {});
  }
}

/**
 * wal-g WRITE-GUARD: write the role FILE on each node (walg-role.js), then
 * the per-node ACME issuer merge into .env. Same canonical S3 prefix on both
 * nodes (so the standby can READ the primary's base backups); `standby` makes
 * wal-archive.sh + compose-backup.sh no-op on the standby so it never WRITES
 * into the shared prefix (split-brain guard). Both land before
 * start-compose-stack, so each db's first start reads its role. The role is
 * never in .env (compose-role-not-in-dotenv-census.test.ts).
 */
async function haWriteNodeRoles(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { primary, standby, sshKeyPath } = ctx;
  await perfAsync('deploy.ha.compose.writeNodeRoles', () =>
    Promise.all([
      writeComposeWalgRole({ ip: primary.ip, sshKeyPath, projectName, role: 'primary' }),
      writeComposeWalgRole({ ip: standby.ip, sshKeyPath, projectName, role: 'standby' }),
    ]),
  );
  const haSshOpts = pinnedSshOptsString(sshKeyPath);
  const haRemoteDir = `/opt/${projectName}`;
  // ACME_DISARM_ENV rides the same per-node merge (single-active-issuer
  // policy, acme-role.js): the standby's Traefik caserver dials the
  // reserved-.invalid sentinel — zero ACME traffic, zero
  // challenge writes — so only the primary ever solves the domain's challenges.
  // Explicitly EMPTY on the primary (falls through to the real CA) so a
  // re-deploy over a node that once held the standby role converges it.
  // This runs before start-compose-stack, so the first `up` already
  // interpolates the right caserver — no recreate needed at deploy time.
  await Promise.all([
    mergeRemoteDotenv(primary.ip, haSshOpts, haRemoteDir, { [ACME_DISARM_ENV]: '' }),
    mergeRemoteDotenv(standby.ip, haSshOpts, haRemoteDir, {
      [ACME_DISARM_ENV]: ACME_DISARMED_CA_SERVER,
    }),
  ]);
}

/** Pull app + base images on both servers in parallel (no remote build). */
async function haPullImages(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { primary, standby, sshKeyPath } = ctx;
  ctx.onProgress('Pulling images on both servers...');
  await perfAsync('deploy.ha.compose.pullFan', () =>
    Promise.all([
      perfAsync('deploy.ha.compose.pullImages.primary', () =>
        pullComposeImages(primary.ip, sshKeyPath, projectName),
      ),
      perfAsync('deploy.ha.compose.pullImages.standby', () =>
        pullComposeImages(standby.ip, sshKeyPath, projectName),
      ),
    ]),
  );
}

/** Whether this deploy writes managed HA DNS records (else: manual or none). */
const writesHaDns = (ctx) =>
  Boolean(ctx.domain && hasAutomatedDns(ctx.dnsProvider) && ctx.dnsToken && ctx.dnsZoneId);

/**
 * Write the managed-DNS HA records (Cloudflare health-checks+LB or Hetzner)
 * for both servers. Throws when the provider refuses the write: it would
 * otherwise run on to a certificate and health probe that can never pass.
 */
async function writeHaDnsRecords(ctx, { onProgress } = {}) {
  const projectName = ctx.projectConfig.projectName;
  const {
    primary,
    standby,
    environment,
    domain,
    dnsProvider,
    dnsZoneId,
    dnsToken,
    region,
    standbyRegion,
  } = ctx;
  // The 0.0.0.0 warm-up started at deploy start writes the same apex record;
  // this write, started as soon as both servers exist, must not race it.
  await ctx.dnsWarmupPromise;
  const dnsName = DNS_PROVIDERS[dnsProvider].name;
  const { setupHA } = await getDnsProvider(dnsProvider);
  const haResult = await perfAsync('deploy.ha.compose.dns.setup', () =>
    setupHA(
      dnsToken,
      dnsZoneId,
      domain,
      [
        {
          healthCheck: haHealthCheckName(
            projectName,
            `${environment}-${stackOf(primary, 'primary')}`,
          ),
          ip: primary.ip,
          region: primary.region ?? region,
        },
        {
          healthCheck: haHealthCheckName(
            projectName,
            `${environment}-${stackOf(standby, 'standby')}`,
          ),
          ip: standby.ip,
          region: standby.region ?? standbyRegion,
        },
      ],
      { onProgress },
    ),
  );
  requireDnsSetup(haResult, `${dnsName} HA DNS records for ${domain}`);
}

/**
 * Start the HA record write in the background as soon as provision-servers
 * has named the role primary and standby, so it overlaps both servers' boot
 * instead of following the image pull (DO e2e 2026-10-31). The same records
 * from the same ctx; only the timing moves. haUpdateDns, at its old place
 * before either stack starts, awaits it. No-op without managed DNS.
 */
async function haStartDnsUpdate(ctx) {
  if (!writesHaDns(ctx)) return;
  // Silent: the servers' boot owns the line, and setupHA's own spinner would
  // fight it.
  ctx.dnsUpdatePromise = writeHaDnsRecords(ctx, { onProgress: () => {} });
  // Awaited (and thrown) by haUpdateDns; this only keeps a refusal that lands
  // while the servers boot from being an unhandledRejection.
  ctx.dnsUpdatePromise.catch(() => {});
}

/**
 * The DNS barrier BEFORE starting services, so Traefik ACME challenges
 * resolve immediately: the managed-DNS HA records written (by
 * haStartDnsUpdate's background write, or now), or manual instructions
 * printed. HTTP-01 (non-managed, non-manual) then blocks on apex propagation
 * so LE's challenge burst sees the real IP.
 */
async function haUpdateDns(ctx) {
  const { primary, standby, domain, dnsProvider } = ctx;
  if (writesHaDns(ctx)) {
    ctx.onProgress(`Setting up ${DNS_PROVIDERS[dnsProvider].name} for HA...`);
    await (ctx.dnsUpdatePromise ?? writeHaDnsRecords(ctx));
  } else if (domain && dnsProvider === 'manual') {
    p.log.info(c.bold('Manual DNS Configuration:'));
    p.log.message(`  Point ${c.bold(domain)} to ${c.bold(primary.ip)} (primary)`);
    p.log.message(`  Standby server: ${c.bold(standby.ip)} (for manual failover)`);
  }

  // Block compose-up until public resolvers see the apex domain, so Traefik's
  // first HTTP-01 challenge sees real DNS. `manual` isn't reached here
  // (excluded by the guard above).
  if (domain && dnsProvider && dnsProvider !== 'manual') {
    ctx.onProgress(`Waiting for ${domain} to propagate to ${primary.ip}...`);
    const { waitForDNSPropagation } = await import('../../dns-propagation.js');
    await perfAsync('deploy.ha.compose.dns.waitForPropagation', () =>
      waitForDNSPropagation(domain, primary.ip, 120_000),
    );
  }
}

/**
 * Refuse, on either server, a database the retired stack made (tables, no
 * migration ledger), before either server gets a file, a build or a swap.
 * One read per server (compose/db-ledger-preflight.js).
 */
async function haCheckDbLedger(ctx) {
  const { primary, standby, sshKeyPath } = ctx;
  ctx.onProgress('Checking both databases were made by this stack...');
  await perfAsync('deploy.ha.compose.checkDbLedger', () =>
    assertDbMadeByThisStack([primary.ip, standby.ip], sshKeyPath, ctx.projectConfig.projectName, {
      perfName: 'deploy.ha.compose.serverFloors',
    }),
  );
}

/** Start compose stacks on both servers in parallel. */
async function haStartComposeStack(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { primary, standby, sshKeyPath } = ctx;
  const serviceOpts = haServiceOpts(ctx);
  // F1 barrier: await the (non-blocking) image fan started in haTransferImage
  // so the app image exists on BOTH nodes before `docker compose up`.
  // LOAD-BEARING — never remove. (undefined when the image is a registry ref:
  // transfer-image's when-gate skipped it and the stack pull fetches it.)
  if (ctx.imageTransferPromise) {
    ctx.onProgress('Waiting for the app image on both servers...');
    await perfAsync(
      `${ctx.imageTransferMarker ?? 'deploy.ha.compose.imageTransfer'}.await`,
      () => ctx.imageTransferPromise,
    );
  }
  ctx.onProgress('Starting services on both servers...');
  await perfAsync('deploy.ha.compose.composeUp.both', () =>
    Promise.all([
      startComposeStack(primary.ip, sshKeyPath, projectName, serviceOpts),
      ctx.reconverge
        ? reconvergeStandbyStack(ctx, serviceOpts)
        : startComposeStack(standby.ip, sshKeyPath, projectName, serviceOpts),
    ]),
  );
}

/**
 * The standby's stack on a reconverge. A standby that already reads as a
 * replica is brought up like any standby (its app-migrate finds a read-only
 * database and exits). The retired node before its reseed is NOT: its database
 * is the stale ex-primary, so its app tier would serve stale data, its
 * app-migrate would write into it (or fail on the failover's write fence), and
 * its archiver and backup cron would push into the promoted node's prefix. So
 * the retirement fence is armed on it here (retired-fence.js: markers, every
 * writer stopped, the standby wal-g role), in case the deploy's entry could not
 * reach it. It stays armed through the reseed; reconvergeReplication brings the
 * stack up as a normal standby once the reseed makes it a replica, and only
 * haFinalizeConfig, after verified streaming, takes the fence off (one deploy
 * restores HA).
 */
async function reconvergeStandbyStack(ctx, serviceOpts) {
  const projectName = ctx.projectConfig.projectName;
  const { standby, sshKeyPath } = ctx;
  const state = await readNodeState(ctx, standby.ip);
  if (state.inRecovery === true) {
    await startComposeStack(standby.ip, sshKeyPath, projectName, serviceOpts);
    ctx.standbyReconciled = true;
    return;
  }
  const fence = await fenceRetiredNode({
    tier: 'compose-ha',
    ip: standby.ip,
    projectName,
    sshKeyPath,
    envConfig: ctx.envConfig,
  });
  if (!fence.fenced) {
    throw new Error(
      `could not fence the retired node ${standby.ip} (missing: ${fence.missing.join(', ')}): its ` +
        'database is stale until the reseed, so it must not serve or push backups. check docker ' +
        `on that node, then rerun vibecarbon deploy ${ctx.environment}`,
    );
  }
  p.log.info(
    `the retired node ${standby.ip} is fenced${
      fence.wrote.length ? ` (${fence.wrote.join(', ')})` : ''
    }: it is rebuilt as the standby below`,
  );
}

/**
 * Wait for the PRIMARY's app to report its super admin ready (it creates the
 * admin at startup from ADMIN_EMAIL / ADMIN_PASSWORD in the bundled .env).
 * FATAL on failure — shares waitForAdminReady (compose/index.js) with the
 * single-compose effect. The standby's app needs no separate wait: its
 * database is a replica, so the admin row arrives with replication.
 */
async function haWaitAdminReady(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { primary, sshKeyPath } = ctx;
  ctx.onProgress('Waiting for the app to report its super admin ready...');
  const result = await perfAsync('deploy.ha.compose.waitAdminReady', () =>
    waitForAdminReady(primary.ip, sshKeyPath, projectName),
  );
  p.log.success(result.message);
}

/**
 * The RLS + wal-g backup audits on the PRIMARY, once its app has migrated
 * the database (haWaitAdminReady waits for that). The standby is a replica
 * of the same catalog and its wal-g probe skips itself.
 */
async function haAuditDatabase(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { primary, sshKeyPath } = ctx;
  ctx.onProgress('Auditing the primary database (RLS, backups)...');
  await perfAsync('deploy.ha.compose.databaseAudits', () =>
    runDatabaseAudits(primary.ip, sshKeyPath, projectName),
  );
}

/**
 * Wait for primary Postgres to accept connections before configuring
 * replication (pg_basebackup needs the socket).
 * ~6min budget; proceeds optimistically on timeout with a breadcrumb.
 */
async function haWaitPrimaryPostgres(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { primary, sshKeyPath } = ctx;
  ctx.onProgress('Waiting for primary Postgres to accept connections...');
  const healthConfirmed = await perfAsync('deploy.ha.compose.primaryHealthProbe', async () => {
    for (let i = 0; i < 30; i++) {
      try {
        const health = await sshRun(
          primary.ip,
          sshKeyPath,
          `cd /opt/${projectName} && ${VC_COMPOSE} exec -T db pg_isready -h localhost -p 5432 -U postgres 2>/dev/null`,
          { timeout: 10_000 },
        );
        if (health?.includes('accepting connections')) return true;
      } catch {
        // Retry — non-zero exit from pg_isready bubbles up as a thrown error.
      }
      if (i === 29) break;
      const ms = i < 5 ? 1000 : 3000;
      await new Promise((r) => setTimeout(r, ms));
    }
    return false;
  });
  if (!healthConfirmed) {
    console.error(
      `[ha] primary Postgres did not accept connections within ~6min; proceeding optimistically, configurePrimaryReplication is the next failure surface if PG is truly dead`,
    );
  }
}

/**
 * Write docker-compose.replication.yml to both nodes (each with its OWN tunnel
 * IP baked into the socat relay) and recreate the db service so its REPL_PORT
 * mapping is live. The relay is NOT started here — it binds the tunnel IP,
 * which only exists after wg0 comes up in configure-replication.
 *
 * THE `up -d db` MUST RUN WITH RECONCILE'S OWN FLAG SET. A 3-file subset
 * (base + prod + replication) once recreated db with a config-hash no
 * full-set reconcile ever computes, so EVERY subsequent warm deploy recreated
 * db again, and the then-separate auth service 502'd through the admin-user
 * step's whole retry budget while db cycled (e2 warm-deploy, 3x on
 * 2026-08-06/07; the .vc-render-first/last diff on the kept rig named the
 * replication overlay as the drifting content). So both calls run
 * vc-compose (compose/command.js), the node's own set, which picks up the
 * overlay this step just wrote: the same config the next reconcile hashes.
 */
async function haWriteReplicationOverlay(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { primary, standby, sshKeyPath } = ctx;
  await Promise.all(
    [
      // Each node binds its BIRTH tunnel address (R11), so a role swap never
      // changes the overlay content on either node.
      [primary.ip, wgIpOf({ stackIdentity: stackOf(primary, 'primary') }), primary],
      [standby.ip, wgIpOf({ stackIdentity: stackOf(standby, 'standby') }), standby],
    ].map(async ([ip, selfWgIp, node]) => {
      await sshRunAsync(
        ip,
        sshKeyPath,
        `cat > /opt/${projectName}/docker-compose.replication.yml << 'REPL'\n${buildReplicationOverlay(selfWgIp)}REPL`,
        { timeout: 10_000 },
      );
      // A reconverge never recreates the serving primary's db (Task 8 rule).
      // Its overlay is the one it has served with since its own birth deploy
      // (same tunnel address), so its 5433 mapping is already live.
      if (ctx.reconverge && node === primary) return;
      // Materialize the db image EXPLICITLY before recreating the service.
      //
      // On the standby this can be the FIRST time the db image exists: the
      // deploy's compose-up does not necessarily start db there. Left to the
      // `up -d db` below, the pull would race that step's 60s ssh timeout
      // (the 2026-08-23 vultr runs 32614839037/32620567017 lost exactly that
      // race when this was still an on-server build). An explicit pull is its
      // own command with a pull-scale 600s budget, and its stderr names any
      // real failure. Warm nodes no-op in seconds (image already present).
      await sshRunAsync(
        ip,
        sshKeyPath,
        `cd /opt/${projectName} || exit 1; ${VC_COMPOSE} pull db 2>&1`,
        { timeout: 600_000 },
      );
      // The overlay was just written, so vc-compose renders the same config
      // the next reconcile will hash.
      await sshRunAsync(
        ip,
        sshKeyPath,
        `cd /opt/${projectName} || exit 1; ${VC_COMPOSE} up -d --no-build db 2>&1`,
        { timeout: 60_000 },
      );
    }),
  );
}

/**
 * Configure PostgreSQL streaming replication: bring up the WireGuard tunnel +
 * repl-gateways, configure the primary, then seed the standby. Wrapped in one
 * `deploy.ha.replication.setup` perf span. A standby-seed failure is downgraded
 * to a warning here (the hard-gate lives in verify-streaming) — replication has
 * been chronically fragile and hard-failing every deploy would block iteration.
 */
async function haConfigureReplication(ctx) {
  if (ctx.reconverge) return reconvergeReplication(ctx);
  const projectName = ctx.projectConfig.projectName;
  const { primary, standby, sshKeyPath } = ctx;
  await perfAsync('deploy.ha.replication.setup', async () => {
    ctx.onProgress('Configuring PostgreSQL replication on primary...');
    // Taken once: a re-run of this step starts its own tunnel, not a spent promise.
    const tunnel = ctx.earlyTunnel;
    ctx.earlyTunnel = undefined;
    await configurePrimaryReplication(primary.ip, standby.ip, sshKeyPath, projectName, { tunnel });

    // A standby already streaming from this primary is left alone: the reseed
    // wipes its PGDATA and downtime-reseeds it. Same probe as the k8s tier.
    const probe = await probeStreaming({
      exec: (sql) =>
        sshRun(
          primary.ip,
          sshKeyPath,
          `cd /opt/${projectName} && ${VC_COMPOSE} exec -T db psql -U postgres -d postgres -tAc "${sql}"`,
          { timeout: 10_000 },
        ),
    });
    if (probe.streaming) {
      p.log.info('Standby already streaming from the primary, skipping the reseed');
      // A streaming standby is a replica of this primary: an abort's record
      // of a discarded copy no longer names anything (standby-lineage.js).
      if (readDiscardableStandby(ctx.environment, loadProjectConfig)) {
        clearDiscardableStandby(ctx.environment);
      }
      return;
    }
    // The lineage check, before anything is staged or stopped: a standby
    // promoted outside vibecarbon is never overwritten, unless it is exactly
    // the copy a `failover -abort` recorded as discardable (the k8s cold
    // reseed's check, standby-lineage.js). A refusal fails the deploy here,
    // never a warning: the reseed must not run.
    const discardable = readDiscardableStandby(ctx.environment, loadProjectConfig);
    const [target, source] = await Promise.all([
      readComposeDbLineage(standby.ip, sshKeyPath, projectName),
      readComposeDbLineage(primary.ip, sshKeyPath, projectName),
    ]);
    const verdict = assertComposeStandbyNotPromotedOutside({
      target,
      source,
      standbyIp: standby.ip,
      primaryIp: primary.ip,
      projectName,
      envName: ctx.environment,
      discardable,
    });
    if (verdict === 'discardable') {
      p.log.info(
        discardableReseedLine({ standbyIp: standby.ip, target, envName: ctx.environment }),
      );
    }
    ctx.onProgress('Configuring standby as hot replica...');
    let replicationOk = false;
    try {
      replicationOk = await configureStandbyReplication(
        standby.ip,
        primary.ip,
        sshKeyPath,
        projectName,
        { primaryHost: wgIpOf({ stackIdentity: stackOf(primary, 'primary') }) },
      );
    } catch (err) {
      p.log.warn(`Replication setup error (continuing with warning): ${err.message}`);
    }
    if (!replicationOk) {
      p.log.warn('Replication setup may not have completed: verify manually');
    } else if (discardable) {
      // The reseed replaced the standby's data directory: the copy the abort
      // gave up is gone, and so is the record that let it be overwritten.
      clearDiscardableStandby(ctx.environment);
    }
  });
}

/**
 * Replication on a reconverge (R12 steps 3-4). The promoted node is serving:
 * its db is never stopped, restarted or reseeded. It gets the primary side
 * that needs no restart (repl-gateway on its own tunnel address, replicator
 * role, slot, pg_hba with a reload), then the retired node is reseeded from it
 * over the promoted node's own tunnel address.
 *
 * Reads first, before any write: the promoted node must still be the primary,
 * the reseed target must not be serving (out of recovery with DNS on it), and
 * a standby already streaming from the promoted node with its system
 * identifier is left alone (idempotent rerun). A reseed failure is a warning
 * here, as on a normal deploy: verify-streaming is the gate, and a failed run
 * leaves the env swapped and degraded for the rerun.
 */
async function reconvergeReplication(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { primary, standby, sshKeyPath, environment, domain } = ctx;
  await perfAsync('deploy.ha.replication.setup', async () => {
    const promotedState = await readNodeState(ctx, primary.ip);
    if (promotedState.inRecovery !== false) {
      throw new Error(
        `Refusing to reconverge "${environment}": the promoted primary ${primary.ip} does not ` +
          `read as a primary (in recovery: ${promotedState.inRecovery}). rerun vibecarbon ` +
          `deploy ${environment} once its db answers out of recovery`,
      );
    }
    const standbyState = await readNodeState(ctx, standby.ip);
    // The entry check's answer when it had one (a managed-DNS repoint is read
    // back through the provider, which public resolvers may still lag).
    const dnsAnswer = !domain
      ? []
      : (ctx.reconverge.dnsAnswer ?? (await resolvePublicA(domain).catch(() => [])));
    assertReseedTargetNotServing({
      environment,
      target: standby,
      state: standbyState,
      domain,
      dnsAnswer,
    });
    // receiverStatus === 'streaming' is the real discriminator: the system
    // identifier also matches on the retired node's stale PGDATA (promotion
    // keeps it), so it only rules out a foreign database.
    const inSync =
      standbyState.inRecovery === true &&
      standbyState.receiverStatus === 'streaming' &&
      !!standbyState.systemIdentifier &&
      standbyState.systemIdentifier === promotedState.systemIdentifier;

    // The tunnel keeps its BIRTH mapping (R11): the `-primary` stack's node is
    // the WireGuard "primary" end whatever its role. Re-run (idempotent, as on
    // every deploy) only while the retired node is being rebuilt: nothing
    // streams then, and a standby that streams proves the tunnel is up.
    if (!inSync) {
      await exchangeAndBringUpTunnel({
        primaryIp: nodeOfStack(ctx, 'primary').ip,
        standbyIp: nodeOfStack(ctx, 'standby').ip,
        sshKeyPath,
      });
    }
    ctx.onProgress('Configuring PostgreSQL replication on the promoted primary...');
    // No ALTER SYSTEM WAL settings and no restart: the promoted node's
    // postgresql.auto.conf came from the old primary in its basebackup, and its
    // db is serving.
    await ensurePrimaryReplicationAccess(primary.ip, sshKeyPath, projectName);

    if (inSync) {
      p.log.info(
        `standby ${standby.ip} already streams from the primary ${primary.ip}; no reseed needed`,
      );
      return;
    }
    ctx.onProgress(`Rebuilding ${standby.ip} as the standby from ${primary.ip}...`);
    try {
      await configureStandbyReplication(standby.ip, primary.ip, sshKeyPath, projectName, {
        primaryHost: wgIpOf({ stackIdentity: stackOf(primary, 'primary') }),
      });
    } catch (err) {
      p.log.warn(`Reseed of the retired node failed (continuing to the gate): ${err.message}`);
      return;
    }
    await reconcileRebuiltStandby(ctx);
  });
}

/**
 * Bring the rebuilt node's stack up as a normal standby (current image, the
 * standby role written earlier: the standby wal-g role file, ACME disarmed), once it
 * reads as a replica, so its app-migrate exits on the read-only database. Its
 * success is part of a complete reconverge (haFinalizeConfig); a failure is a
 * warning here, and the env stays degraded for the rerun.
 */
async function reconcileRebuiltStandby(ctx) {
  if (ctx.standbyReconciled) return;
  const projectName = ctx.projectConfig.projectName;
  const { standby, sshKeyPath } = ctx;
  const state = await readNodeState(ctx, standby.ip);
  if (state.inRecovery !== true) {
    p.log.warn(
      `the rebuilt standby ${standby.ip} does not read as a replica yet; its stack stays down ` +
        `until a rerun of vibecarbon deploy ${ctx.environment}`,
    );
    return;
  }
  ctx.onProgress(`Starting services on the rebuilt standby ${standby.ip}...`);
  try {
    await startComposeStack(standby.ip, sshKeyPath, projectName, haServiceOpts(ctx));
    ctx.standbyReconciled = true;
  } catch (err) {
    p.log.warn(
      `starting the rebuilt standby's stack failed (${standby.ip}): ` +
        `${err?.message ?? err}; rerun vibecarbon deploy ${ctx.environment}`,
    );
  }
}

/**
 * Verify streaming on the primary via pg_stat_replication. Hard-gate by default
 * (throws when not streaming) unless the operator opted into a warm/degraded
 * standby with -allow-degraded. Sets ctx.replActive / ctx.degraded /
 * ctx.replLastState for the finalize summary + persisted DR posture.
 */
async function haVerifyStreaming(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { primary, sshKeyPath, allowDegraded } = ctx;
  ctx.onProgress('Verifying replication...');
  const { streaming: replActive, lastState: replLastState } = await verifyStreaming({
    readState: async () => {
      const state = await sshRun(
        primary.ip,
        sshKeyPath,
        `cd /opt/${projectName} && ${VC_COMPOSE} exec -T db psql -U postgres -d postgres -tAc "SELECT state FROM pg_stat_replication ORDER BY (state = 'streaming') DESC LIMIT 1"`,
        { timeout: 10_000 },
      );
      // A failed read, as a failed exec is on k8s: sshRun answers false, never
      // "no replica connected" (''). Output that is no state is one too.
      if (typeof state !== 'string') {
        throw new Error('could not read pg_stat_replication (the ssh read failed)');
      }
      return replicationStateOf(state.trim());
    },
    attempts: 10,
    delaysMs: [250, 500, 1000, 2000, 3000],
  });

  const { degraded } = assertReplicationStreamingOrDegraded({
    streaming: replActive,
    lastState: replLastState,
    allowDegraded,
    fixHint:
      'Verify the WireGuard tunnel port (UDP 51821) is open between the two regions, wg0 ' +
      'is up on both nodes, and the standby completed pg_basebackup.',
  });
  ctx.replActive = replActive;
  ctx.replLastState = replLastState;
  ctx.degraded = degraded;
  // Failover's replica proof (R1): record the identifier of the standby this
  // deploy just proved streaming, read on the standby itself. Only a reading in
  // recovery counts; anything else records nothing, and an unplanned failover
  // then refuses until a deploy proves it.
  ctx.systemIdentifier = null;
  if (replActive) {
    const standbyState = await readReplicaState({
      exec: composePsqlRunner(ctx.standby.ip, sshKeyPath, `/opt/${projectName}`),
    });
    if (standbyState.inRecovery === true) ctx.systemIdentifier = standbyState.systemIdentifier;
  }
  if (replActive) {
    p.log.success('Streaming replication active');
  } else {
    p.log.warn(
      'DEGRADED HA (-allow-degraded): streaming replication NOT detected ' +
        `(last pg_stat_replication.state=${
          replLastState ? JSON.stringify(replLastState) : 'no replica connected'
        }). The standby is a warm/cold spare and may be missing recent writes. ` +
        'Disaster recovery is NOT guaranteed. Resync with `vibecarbon deploy` (no ' +
        '-allow-degraded) once the replication issue is resolved.',
    );
  }
}

/**
 * Install the scheduled wal-g backup cron on BOTH nodes. The standby's cron is
 * a guarded no-op until promoted; installing on both means the survivor keeps
 * backing up after a failover. allSettled + per-node warn — a cron hiccup must
 * not fail an already-serving HA deploy.
 */
async function haSetupBackupCron(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const { primary, standby, sshKeyPath, backupConfig } = ctx;
  ctx.onProgress('Installing backup cron on both servers...');
  const cronResults = await perfAsync('deploy.ha.compose.backupCron.both', () =>
    Promise.allSettled([
      perfAsync('deploy.ha.compose.backupCron.primary', async () =>
        setupComposeBackupCron(primary.ip, sshKeyPath, projectName, backupConfig, {
          domain: ctx.domain,
        }),
      ),
      perfAsync('deploy.ha.compose.backupCron.standby', async () =>
        setupComposeBackupCron(standby.ip, sshKeyPath, projectName, backupConfig, {
          domain: ctx.domain,
        }),
      ),
    ]),
  );
  for (const [i, result] of cronResults.entries()) {
    if (result.status === 'rejected') {
      const node = i === 0 ? `primary (${primary.ip})` : `standby (${standby.ip})`;
      p.log.warn(
        `Scheduled backup cron install failed on ${node} (deploy still succeeded): ${result.reason?.message ?? result.reason}`,
      );
    }
  }
}

/**
 * Promote pending → deployed, persist DR posture, register the project, and
 * print the deploy summary. Reuses the projectConfig + pendingEnvConfig loaded
 * in haPersistPendingConfig so the servers[] (with Hetzner ids) is preserved.
 */
async function haFinalizeConfig(ctx) {
  const projectName = ctx.projectConfig.projectName;
  const {
    environment,
    envConfig,
    region,
    standbyRegion,
    primary,
    standby,
    domain,
    pendingEnvConfig,
    replActive,
    degraded,
  } = ctx;

  // A reconverge is complete only once this deploy verified streaming, read
  // the standby's system identifier and brought the standby's stack up (R12
  // step 5). Until then the env stays
  // swapped and degraded (lastFailover kept, deployedAt not stamped), so a rerun
  // resumes and failover keeps refusing.
  let reconvergeComplete =
    !ctx.reconverge || (!!replActive && !!ctx.systemIdentifier && !!ctx.standbyReconciled);
  // The rebuilt standby is a proven replica: only now does the retirement fence
  // come off (retired-fence.js). A marker it cannot prove gone keeps the
  // reconverge incomplete, since that node would refuse its own backups once a
  // later failover promoted it; the rerun clears it.
  if (ctx.reconverge && reconvergeComplete) {
    try {
      const { cleared } = await clearRetiredFence({
        tier: 'compose-ha',
        ip: standby.ip,
        projectName,
        environment,
        deps: { sshKeyPath: ctx.sshKeyPath },
      });
      if (!cleared) reconvergeComplete = false;
    } catch (err) {
      p.log.warn(err.message);
      reconvergeComplete = false;
    }
  }
  ctx.reconvergeComplete = reconvergeComplete;
  // The backup-prefix fence follows the role primary (backup-fence.js): a
  // reconverge, an aborted failover or a recreated database moves it along.
  const fence = await writeComposeBackupFence({
    ip: primary.ip,
    sshKeyPath: ctx.sshKeyPath,
    projectName,
    primaryNode: primary.name ?? primary.ip,
  });
  if (!fence.ok) p.log.warn(backupFenceWarning(primary.ip, fence.reason));
  const finalEnv = {
    ...pendingEnvConfig,
    status: 'deployed',
    replication: degraded || !reconvergeComplete ? 'degraded' : 'streaming',
    degraded: degraded || !reconvergeComplete,
    deployedAt: reconvergeComplete ? new Date().toISOString() : pendingEnvConfig.deployedAt,
  };
  // The fence write's outcome, on the record (status shows a failed one).
  finalEnv.ha = { ...(finalEnv.ha ?? {}), backupFence: backupFenceRecord(fence) };
  if (ctx.reconverge && reconvergeComplete) {
    delete finalEnv.lastFailover;
    delete finalEnv.lastFailoverOverride;
    finalEnv.ha = { ...(finalEnv.ha ?? {}), systemIdentifier: ctx.systemIdentifier };
  }
  persistComposeHaEnv(environment, envConfig, finalEnv, {
    // Decided here: replication state, the backup-prefix fence record and, on
    // a completed reconverge, the proven identifier. The rest stays as on disk.
    owns: [
      'replication',
      'degraded',
      'ha.backupFence',
      ...(ctx.reconverge && reconvergeComplete ? ['ha.systemIdentifier'] : []),
    ],
  });
  registerProject(projectName, process.cwd());

  p.log.success('');
  if (domain) {
    p.log.message(`  ${c.dim('URL')}            ${c.info(link(`https://${domain}`))}`);
  }
  p.log.message(`  ${c.dim('Primary')}        ${c.info(primary.ip)} (${primary.region ?? region})`);
  p.log.message(
    `  ${c.dim('Standby')}        ${c.info(standby.ip)} (${standby.region ?? standbyRegion})`,
  );
  p.log.message(`  ${c.dim('Deploy method')}  Docker Compose HA`);
  if (replActive) {
    p.log.message(`  ${c.dim('Replication')}    ${c.success('PostgreSQL streaming')}`);
  } else {
    p.log.message(
      `  ${c.dim('Replication')}    ${c.warning('DEGRADED (warm standby), NOT streaming; DR is not guaranteed')}`,
    );
  }
  p.log.message('');
}

export const COMPOSE_HA_EFFECTS = {
  haProvisionServers,
  haPersistPendingConfig,
  haWaitForSsh,
  haSeedKnownHosts,
  haSetupServers,
  haWaitDockerReady,
  haCheckDbLedger,
  haTransferImage,
  haSetupServerFiles,
  haWriteNodeRoles,
  haPullImages,
  haStartDnsUpdate,
  haUpdateDns,
  haStartComposeStack,
  haWaitAdminReady,
  haAuditDatabase,
  haWaitPrimaryPostgres,
  haWriteReplicationOverlay,
  haConfigureReplication,
  haVerifyStreaming,
  haSetupBackupCron,
  haFinalizeConfig,
};
