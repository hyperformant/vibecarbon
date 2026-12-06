/**
 * Vibecarbon Scale Command
 *
 * Adjust instance types post-deploy without re-running the full deploy
 * flow. Interactive-by-default; bare `vibecarbon scale` walks the
 * operator through env → role → server-type prompts. Power users can
 * seed env via `-env <name>` (or positional) and server type via
 * `-type <id>` for fully-scripted scaling.
 *
 * Form rule: vibecarbon uses single-dash flags only — see
 * memory:feedback_cli_single_dash_flags. Worker-bound flags
 * (--min-workers / --max-workers) are gone; the interactive bounds
 * prompt covers that need without tying up two top-level letters.
 */

import { existsSync, readFileSync } from 'node:fs';
import * as p from '@clack/prompts';
import { errorFirstLine, errorReason } from './lib/cli/error-line.js';
import { confirmOrExit, exitCancelled } from './lib/cli/exit-guard.js';
import { introCommand } from './lib/cli/intro.js';
import { parseFlagsOrExit } from './lib/cli/parse-flags.js';
import { spinner } from './lib/cli/progress.js';
import {
  primaryEntryServerType,
  resolvePair,
  resolvePrimary,
  serverRole,
} from './lib/cli/resolve-primary.js';
import { requireTTYOrFlags } from './lib/cli/tty-guard.js';
import { c, link } from './lib/colors.js';
import { checkDependency, runCommand } from './lib/command.js';
import { updateProjectConfig } from './lib/config.js';
import { queueBootTiming } from './lib/deploy/boot-timing.js';
import { STANDBY_SCALE_FLAG } from './lib/deploy/bundle.js';
import { buildComposeAppImage, deliverComposeAppImage } from './lib/deploy/compose/app-image.js';
import { collectComposeBuildArgs } from './lib/deploy/compose/build-args.js';
import { VC_COMPOSE } from './lib/deploy/compose/command.js';
import {
  COMPOSE_KEPT_AS,
  COMPOSE_WHERE,
  ensureGhcrLoginOn,
  ghcrImagePackage,
  namedComposeServers,
  serverStores,
} from './lib/deploy/compose/ghcr-login.js';
import { composePsqlRunner, demoteComposeWalgRole } from './lib/deploy/compose/ha.js';
import { composeHaStackOf } from './lib/deploy/compose/ha-role-swap.js';
import {
  backupCompose,
  dockerLoginOnServer,
  isLocalOnlyImageTag,
  pullComposeImages,
  restoreCompose,
  setupComposeBackupCron,
  setupServer,
  setupServerFiles,
  startComposeStack,
  waitForSSH,
} from './lib/deploy/compose/index.js';
import {
  fenceComposePrimary,
  rejoinComposeStandby,
  removeComposeBackupCron,
  rollbackComposeCutover,
  writeComposeReplicationOverlay,
} from './lib/deploy/compose/scale-cutover.js';
import { assertServerFloors } from './lib/deploy/compose/server-floors.js';
import {
  describeOldServer,
  markPendingServerOldDeleted,
  recordPendingServerState,
  resolveServerStateOptions,
  scaledServerStateEntry,
  serverStateRecovery,
  syncScaledServerState,
} from './lib/deploy/compose/server-state-sync.js';
import {
  readLiveApexCertificate,
  restoreComposeTls,
  tlsRestoreLine,
} from './lib/deploy/compose/tls-restore.js';
import { resolveDockerHubCreds } from './lib/deploy/docker-hub.js';
import { preserveSafetyFields } from './lib/deploy/env-safety-fields.js';
import { assertNoFailoverInFlight, markStandbyUnproven } from './lib/deploy/failover-guard.js';
import { resolveGhcrPull } from './lib/deploy/ghcr-pull.js';
import { carbonAutoscalerSecretYaml } from './lib/deploy/k8s/autoscaler-secret.js';
import { describeServersForLog } from './lib/deploy/k8s/node-join.js';
import { clusterProbe } from './lib/deploy/k8s/node-join-probe.js';
import { nodeRead, nodeReadOverSsh } from './lib/deploy/k8s/node-join-read.js';
import { SECRET_APPLY_ARGV } from './lib/deploy/k8s/secret-apply.js';
import { sweepStaleDeltaDirs } from './lib/deploy/layer-delta.js';
import { runPlan } from './lib/deploy/plan/runner.js';
import { planScale } from './lib/deploy/plan/scale-plan.js';
import { buildRemote } from './lib/deploy/remote-build.js';
import { readK8sReplicationState, verifyStreaming } from './lib/deploy/replication.js';
import { isRetiredSide } from './lib/deploy/retired-fence.js';
import { haStacksFrom } from './lib/deploy/standby-types.js';
import { isHATier, resolveTier } from './lib/deploy/tier-registry.js';
import { DEFAULT_WORKER_MAX, DEFAULT_WORKER_MIN } from './lib/deploy/utils.js';
import { writeComposeWalgRole } from './lib/deploy/walg-role.js';
import {
  clearScaleCutoverJournal,
  clearWriteFenceMarker,
  markScaleCutoverStep,
  scaleCutoverNextStep,
  writeScaleCutoverJournal,
} from './lib/deploy/write-fence.js';
import { otherARecords } from './lib/dns-backend-helpers.js';
import { waitForDNSPropagation } from './lib/dns-propagation.js';
import {
  DNS_PROVIDERS,
  getDnsProvider,
  hasAutomatedDns,
  resolveDnsToken,
} from './lib/dns-provider.js';
import { dotenvValueProblem, parseDotenv } from './lib/dotenv.js';
import { buildHostKeyOpts, forgetHostKey, knownHostsPathForKey } from './lib/host-keys.js';
import { convergeClusterInfra } from './lib/iac/converge-cluster.js';
import { localKubeconfigPath } from './lib/kubeconfig.js';
import { requireOperatorIpAccess } from './lib/operator-ip-gate.js';
import { perfAsync } from './lib/perf.js';
import { runProjectAssignment } from './lib/project-assignment.js';
import { assertInProjectDir } from './lib/project-guard.js';
import { providerFor, providerIdFor, resolveProviderToken } from './lib/providers/index.js';
import { pollUntil } from './lib/retry.js';
import { assertPersistedRoleTypes, planK8sScaleChanges } from './lib/scale-plan.js';
import { buildComposeTypeOptions, buildSimpleTypeOptions } from './lib/server-types.js';
import {
  ADDON_JOB_SCRIPT,
  addonJobStartCmd,
  addonJobStopCmd,
  mintAttemptId,
} from './lib/services/addon-start.js';
import { enabledAddonNames } from './lib/services/standby-policy.js';
import { composeFloor, haStandbyType, notInCatalog } from './lib/sizing.js';
import { sshKeyPathFor, sshKubectl, sshRun, sshRunScript } from './lib/ssh.js';
import { cordonArgv, drainArgv, uncordonArgv } from './lib/update/execute.js';
import { useRecordedImageSet } from './lib/version-channel.js';
import { pushBaseBackupAfterPromote } from './lib/walg/post-promote-backup.js';
import { buildRecoveryConfig, renderRecoveryConf } from './lib/walg/recovery-config.js';
import {
  backupCredentialVars,
  readEnvBaseBackups,
  resolveS3Config,
} from './lib/walg/restore-base.js';
import { LINEAGE_RE } from './lib/walg/restore-layout.js';
import { assertRestoredPrimaryWritable } from './lib/walg/restore-marker.js';

// ============================================================================
// COMMAND SPEC — single source of truth for argv parsing AND help output.
// ============================================================================

/** @type {import('./lib/cli/parse-flags.js').CommandSpec & { summary?: string, description?: string, examples?: Array<{ command: string, description?: string }> }} */
const SPEC = {
  name: 'scale',
  summary: 'Scale worker nodes and instance sizes',
  description: [
    'What you can change:',
    '  Compose                VPS server type (blue-green; the app pauses for the cutover)',
    '  Kubernetes             Worker / master / database server types (in-place)',
    '  Kubernetes             Worker bounds (autoscaler floor + ceiling)',
  ].join('\n'),
  positional: [
    {
      name: 'env',
      optional: true,
      description: 'Environment to scale (skips the env prompt)',
    },
  ],
  flags: [
    { name: 'h', boolean: true, description: 'Show this help' },
    { name: 'v', boolean: true, description: 'Show version' },
    { name: 'y', boolean: true, description: 'Skip confirmations (required with -type)' },
    { name: 'env', value: '<name>', description: 'Environment seed (alternative to positional)' },
    {
      name: 'direct',
      boolean: true,
      description:
        "Compose: build the app image on the new server instead of on this machine. A deploy run with -direct already does this; use it when this machine's docker cannot build amd64",
    },
    {
      name: 'type',
      value: '<id>',
      description:
        "Server type to scale to, from the environment's own provider catalog (e.g. cx33 on Hetzner, s-4vcpu-8gb on DigitalOcean). Compose: resizes the VPS. K8s: resizes all roles, except on Vultr, where each worker is replaced by a new server on the type. HA: the primary takes it and the standby the same type, or its location's equivalent where that type is not sold; k8s-ha resizes the standby first and the primary once the standby streams again.",
    },
  ],
  examples: [
    { command: 'vibecarbon scale', description: 'prompts for env and changes' },
    { command: 'vibecarbon scale prod', description: 'env seeded; prompts for changes' },
    {
      command: 'vibecarbon scale -env prod -type cx33 -y',
      description: 'scripted: resize all roles to cx33',
    },
  ],
};

// ============================================================================
// HA GATES
// ============================================================================

/**
 * Refuse to scale a side a failover retired that no deploy has rebuilt yet.
 * A resize reboots (or replaces) the node, and a stale ex-primary that boots
 * comes back believing it is the primary until the retirement fence reaches
 * it again. The deploy that rebuilds it as the standby comes first.
 *
 * @param {{ environment: string, envConfig: object, targetIps: string[] }} args
 */
export function assertScaleNotRetired({ environment, envConfig, targetIps }) {
  const retired = targetIps.filter((ip) => isRetiredSide(envConfig, ip));
  if (retired.length === 0) return;
  throw new Error(
    `Refusing to scale "${environment}": a failover retired ${retired.join(', ')} and no deploy ` +
      `has rebuilt it as the standby, so a resize would boot a stale ex-primary. run vibecarbon ` +
      `deploy ${environment} first, then scale`,
  );
}

/**
 * Refuse a scale of an environment whose record names no region. Every deploy
 * records the region before any remote work, so a record without one was
 * edited by hand, and no region is right to guess: a compose scale places the
 * replacement server there and a k8s scale hands it to the cluster's Pulumi
 * program, so a wrong one builds servers where the environment is not. (It
 * once guessed `fsn1`, a Hetzner location, for every provider.)
 *
 * @param {{ environment: string, envConfig: { region?: string } }} args
 */
export function assertRecordedRegion({ environment, envConfig }) {
  if (envConfig.region) return;
  throw new Error(
    `Refusing to scale "${environment}": its entry in .vibecarbon/state.json records no region, and a ` +
      'guessed one would build servers where the environment is not. add "region" (the region it ' +
      `was deployed in) to environments.${environment} in .vibecarbon/state.json, then scale again`,
  );
}

/** Run a gate: its refusal is one error line (and its hint) and exit 1, before anything changes. */
function refuseOrContinue(gate) {
  try {
    gate();
  } catch (err) {
    p.log.error(err.message);
    if (typeof err.hint === 'string') p.log.info(err.hint);
    process.exit(1);
  }
}

/**
 * Refuse (throw, with a `hint`) a scale to a type the live catalog does not
 * list at all, before anything moves: a typo, or a type the provider stopped
 * selling. No stand-in has its size, so it must never become a role default
 * (sizing.js notInCatalog). Offline nothing is checked.
 *
 * @param {object} Provider - a provider class
 * @param {string} environment
 * @param {Array<string|undefined>} types - the types asked for
 */
function assertTypesInCatalog(Provider, environment, types) {
  const unknown = types.find((type) => type && notInCatalog(Provider, type));
  if (!unknown) return;
  throw Object.assign(
    new Error(`${unknown} is not in ${Provider.NAME}'s server catalog, so nothing was changed`),
    {
      hint: `run scale without -type to pick one from the list:\n  vibecarbon scale ${environment}`,
    },
  );
}

/**
 * The types an HA pair's standby is scaled to, by role, when the scale asks
 * for `types`: each type where the standby's location sells it, else that
 * location's equivalent (haStandbyType, the pick a first deploy sizes the
 * standby with). Settled from the live catalog before anything changes, so a
 * scale never resizes one side and then fails on the other. `primaryRegion`
 * is given when the primary is scaled too: it takes the types as asked, so
 * its location must sell them. Throws the refusal (with a `hint`) when there
 * is no catalog to settle from, when a type is not in it at all, when the
 * primary's location does not sell a type, or when nothing fits at the
 * standby's.
 *
 * @param {object} Provider - a provider class
 * @param {object} args
 * @param {string} args.environment
 * @param {string} [args.primaryRegion]
 * @param {string} args.standbyRegion
 * @param {Record<string, string|undefined>} args.types - by role (compose, master, db, worker)
 * @returns {Record<string, string>} the standby's type for each role asked for
 */
export function settleStandbyScaleTypes(
  Provider,
  { environment, primaryRegion, standbyRegion, types },
) {
  const refusal = (message, hint) => Object.assign(new Error(message), { hint });
  const sold = Provider._locationTypes;
  if (!sold) {
    throw refusal(
      `scale picks the standby's type for ${standbyRegion} from ${Provider.NAME}'s live server catalog ` +
        'and could not read it, so nothing was changed',
      `the catalog is read with your ${Provider.NAME} API token: check it with vibecarbon configure ` +
        `and that ${Provider.NAME}'s API answers, then scale again`,
    );
  }
  assertTypesInCatalog(Provider, environment, Object.values(types));
  const retry = `\n  vibecarbon scale ${environment} -type <type>`;
  const standby = {};
  for (const [role, type] of Object.entries(types).filter(([, t]) => t)) {
    if (primaryRegion && !sold[primaryRegion]?.has(type)) {
      throw refusal(
        `the primary's location ${primaryRegion} does not sell ${type}, so the primary cannot be scaled to it`,
        `pick a type ${primaryRegion} sells:${retry}`,
      );
    }
    standby[role] = haStandbyType(Provider, type, standbyRegion, role);
    if (!standby[role]) {
      throw refusal(
        `no server like ${type} is orderable in the standby's location ${standbyRegion} right now, ` +
          'so the standby cannot be scaled to it',
        `pick another type:${retry}`,
      );
    }
  }
  if (Object.entries(standby).some(([role, type]) => type !== types[role])) {
    const listed = Object.entries(standby).map(([role, type]) => `${role}=${type}`);
    p.log.info(`Standby server types adjusted for ${standbyRegion}: ${listed.join(', ')}`);
  }
  return standby;
}

// ============================================================================
// COMPOSE SCALING
// ============================================================================

async function scaleCompose(environment, envConfig, projectConfig, options = {}) {
  const tier = options.tier || resolveTier(envConfig);
  const servers = envConfig.servers || [];
  const projectName = projectConfig.projectName;
  // Resolved once per flow — see providerFor() in lib/providers/index.js.
  const Provider = providerFor(envConfig);

  // `s.id` is the Hetzner-assigned numeric server id, persisted by the
  // orchestrator on every API-provisioned compose deploy. Servers not
  // provisioned through the Hetzner API (pre-existing VPSes) legitimately
  // have no id and can't be resized through the API — the user has to
  // resize via the provider console.
  //
  // Pre-release scope: there is intentionally no fallback to
  // `providerServerName` lookup or to .vibecarbon.json shapes that predate
  // the id-persistence fix. If you see this message after a fresh
  // `vibecarbon deploy` against an automated provider, your
  // .vibecarbon.json is from before the fix landed — re-deploy to refresh
  // the shape (it's pre-release; re-deploys are cheap).
  const resizableServers = servers.filter((s) => s.id);
  if (resizableServers.length === 0) {
    p.log.info('No servers with a provider id found in .vibecarbon/state.json.');
    p.log.info(
      'If this server was not provisioned by vibecarbon: resize it through your provider console.',
    );
    p.log.info('If you used automated provisioning: re-run `vibecarbon deploy` to refresh.');
    p.outro('');
    return;
  }

  // Get API token
  const apiToken = await Provider.promptApiToken(projectName);
  if (!apiToken) {
    p.log.error('API token required for server scaling');
    process.exit(1);
  }

  // The Pulumi backend the scale points at the replacement once the old
  // server is gone (server-state-sync.js). Resolved now: missing keys refuse
  // before anything is built, not after the old server is deleted.
  let serverStateOptions;
  try {
    serverStateOptions = await resolveServerStateOptions({
      envConfig,
      projectName,
      Provider,
      apiToken,
    });
  } catch (err) {
    p.log.error(err.message);
    process.exit(1);
  }

  // Ensure operator IP is in the firewall allowlist before any SSH work.
  await requireOperatorIpAccess({
    projectConfig,
    environment,
    isHA: isHATier(tier),
    apiToken,
    yes: !!options.yes,
    opened: 'SSH now allows',
  });

  // A scale that stopped mid-cutover is resumed before anything new: its
  // journal names both servers, and the config may still name the old one.
  if (envConfig.ha?.writeFence?.cutover) {
    const resumeCtx = {
      tier,
      environment,
      envConfig,
      projectConfig,
      projectName,
      provider: new Provider(apiToken),
      Provider,
      sshKeyPath: sshKeyPathFor(environment),
      domain: envConfig.domain || null,
      apiToken,
      region: envConfig.region,
      services: projectConfig.services || {},
      serverStateOptions,
    };
    const outcome = await resumeComposeCutover(resumeCtx);
    const problems = resumeCtx.resumeProblems ?? [];
    if (outcome === 'finished' && resumeCtx.serverStateProblems?.length) {
      p.outro(
        `${c.warning('Scale finished, but Pulumi state still names the old server.')} ` +
          `The new server serves; ${serverStateRecovery(environment)}.`,
      );
      process.exitCode = 1;
    } else if (outcome === 'finished') {
      p.outro(
        `${c.success('Scale finished.')} The new server serves; rerun scale for another change.`,
      );
    } else if (problems.length === 0) {
      p.outro(
        `${c.success('Scale rolled back.')} The old server serves again; rerun scale to try again.`,
      );
    } else {
      p.outro(
        `${c.warning('Scale rolled back with problems.')} The new server is gone; ` +
          `${problems.length} problem(s) above still need fixing on the old server before it serves.`,
      );
      process.exitCode = 1;
    }
    return;
  }

  // Fetch live server types (drives the per-region type/profile options below)
  const typesSpinner = spinner();
  typesSpinner.start('Fetching available server types...');
  await Provider.fetchServerTypes(apiToken);
  typesSpinner.stop('Server types loaded');

  // Recorded by every deploy; run() refuses a record without it.
  const region = envConfig.region;
  // Region-aware rather than a hardcoded SKU: `cpx21` (the previous literal)
  // stopped being orderable in fsn1 on 2026-01-01, so it seeded the picker's
  // initialValue with a type the region no longer sells. getRegionDefaults
  // tracks the live catalog and the EU/US split.
  // composeType, never dbType: the k8s db is a 2 GB role, and a default-sized
  // compose box (no persisted serverType) was deployed on composeType. An env
  // deployed before the top-level record keeps its size on the server entry.
  const currentType =
    envConfig.serverType ||
    primaryEntryServerType(envConfig) ||
    Provider.getRegionDefaults(region, composeFloor(projectConfig.services)).composeType;

  // Display current configuration
  const pad = 18;
  const configLines = [
    `${'Environment'.padEnd(pad)} ${c.bold(environment)}`,
    `${'Deploy mode'.padEnd(pad)} ${c.bold(tier)}`,
    `${'Region'.padEnd(pad)} ${c.bold(region)}`,
    `${'Server type'.padEnd(pad)} ${c.bold(currentType)}`,
  ];
  for (const server of servers) {
    const serverRoleNow = serverRole(envConfig, server);
    const role = serverRoleNow ? ` (${serverRoleNow})` : '';
    const id = server.id ? ` [id: ${server.id}]` : ' [no provider id, not scalable]';
    configLines.push(`${'Server'.padEnd(pad)} ${server.ip}${role}${id}`);
  }
  p.note(configLines.join('\n'), 'Current Configuration');

  // For compose-ha: select which server(s) to scale
  let targetServers = resizableServers;
  if (isHATier(tier) && resizableServers.length > 1) {
    const primaryServer = resizableServers.find((s) => serverRole(envConfig, s) === 'primary');
    const standbyServer = resizableServers.find((s) => serverRole(envConfig, s) === 'standby');

    // Non-interactive: default to both servers when -y is set
    let target;
    if (options.yes) {
      target = 'both';
      p.log.info('Scaling both primary and standby servers');
    } else {
      target = await p.select({
        message: 'Which server(s) to scale?',
        options: [
          { value: 'both', label: 'Both primary and standby', hint: 'recommended' },
          ...(primaryServer
            ? [{ value: 'primary', label: `Primary only (${primaryServer.ip})` }]
            : []),
          ...(standbyServer
            ? [{ value: 'standby', label: `Standby only (${standbyServer.ip})` }]
            : []),
        ],
      });
      if (p.isCancel(target)) {
        exitCancelled();
      }
    }

    if (target === 'primary') targetServers = primaryServer ? [primaryServer] : [];
    else if (target === 'standby') targetServers = standbyServer ? [standbyServer] : [];
  }
  if (isHATier(tier)) {
    refuseOrContinue(() =>
      assertScaleNotRetired({
        environment,
        envConfig,
        targetIps: targetServers.map((sv) => sv.ip).filter(Boolean),
      }),
    );
  }

  // Select new server type
  const regionTypes = Provider.getServerTypesForRegion(region);
  const typeOptions = buildComposeTypeOptions(
    regionTypes,
    currentType,
    composeFloor(projectConfig.services).compose,
  );

  let newType;
  if (options.type) {
    newType = options.type;
    p.log.info(`Using target server type: ${c.bold(newType)}`);
  } else {
    newType = await p.select({
      message: 'New server type:',
      options: typeOptions,
      initialValue: currentType,
    });
    if (p.isCancel(newType)) {
      exitCancelled();
    }
  }

  if (newType === currentType) {
    p.log.info(`Already using ${c.bold(currentType)}, nothing to change.`);
    p.outro('');
    return;
  }
  // Every target: single compose and a primary-only scale never reach
  // settleStandbyScaleTypes below, which checks the same for the standby.
  refuseOrContinue(() => assertTypesInCatalog(Provider, environment, [newType]));

  // compose-ha: a standby replacement is built on the type settled for its own
  // location, before any server is built (settleStandbyScaleTypes). Without
  // it the standby arm's create failed while the primary arm moved.
  let standbyType;
  const standbyTarget = isHATier(tier)
    ? targetServers.find((sv) => serverRole(envConfig, sv) === 'standby')
    : undefined;
  if (standbyTarget) {
    const primaryTarget = targetServers.find((sv) => serverRole(envConfig, sv) === 'primary');
    refuseOrContinue(() => {
      ({ compose: standbyType } = settleStandbyScaleTypes(Provider, {
        environment,
        // Where createReplacementServer builds each replacement.
        primaryRegion: primaryTarget ? primaryTarget.region || region : undefined,
        standbyRegion: standbyTarget.region || region,
        types: { compose: newType },
      }));
    });
  }

  const services = projectConfig.services || {};
  p.note(`Current ${Provider.NAME} pricing: ${link(Provider.PRICING_URL)}`, 'Cost');

  // Confirmation
  const serverLabel =
    targetServers.length > 1 ? `${targetServers.length} servers (one at a time)` : '1 server';
  p.log.info(
    `This will create a new ${c.bold(newType)} server, migrate data, and destroy the old one.`,
  );
  p.log.info(
    'Your app pauses while its database moves, from the write fence to the DNS flip. Scale prints how long.',
  );

  if (!options.yes) {
    await confirmOrExit({
      message: `Scale ${serverLabel} from ${currentType} to ${newType}?`,
    });
  }

  // Prepare shared resources
  const provider = new Provider(apiToken);
  const sshKeyPath = sshKeyPathFor(environment);
  const sshPubKeyPath = `${sshKeyPath}.pub`;
  const domain = envConfig.domain || null;
  const dnsProvider = envConfig.dnsProvider || envConfig.dns?.provider || null;

  // Read the SSH public key here (sync, no side effect); the actual Hetzner
  // registration (network I/O) is the plan's `register-ssh-key` step.
  // Project + environment is already a unique key in Hetzner; no need for
  // an extra `vibecarbon-` prefix. The SSH key here is created by the
  // initial deploy under a Pulumi-named key (`${projectName}-${env}-${region}-key`)
  // and createSSHKey dedups by public-key bytes regardless of the requested
  // name, so the `name` we pass is mostly cosmetic — keep it aligned with
  // the rest of the codebase.
  const sshPubKey = readFileSync(sshPubKeyPath, 'utf-8').trim();
  const sshKeyName = `${projectName}-${environment}-key`;

  // Everything from here on is the tier's scale EXECUTION (register key →
  // blue-green replace every target server → persist config → outro),
  // expressed as a pure step-plan (planScale) run against the SCALE_EFFECTS
  // registry below. ctx carries every value the effects need; `scale-servers`
  // mutates `server._replacement` on the scaled entries of `ctx.servers`
  // (targetServers is a filtered VIEW over the same objects), which
  // `update-project-config` reads back.
  const ctx = {
    tier,
    environment,
    envConfig,
    projectConfig,
    projectName,
    region,
    currentType,
    newType,
    standbyType,
    servers,
    targetServers,
    provider,
    Provider,
    sshKeyPath,
    sshPubKey,
    sshKeyName,
    domain,
    dnsProvider,
    apiToken,
    services,
    serverStateOptions,
    // `scale -direct`: the new server builds the app image (replacementImagePlan).
    forceDirectBuild: !!options.direct,
    // This scale's attempt id (services/addon-start.js), for the new
    // server's reconcile-time add-on job only. That job is stopped before the
    // restore, so this id is never saved: the cutover relaunches the job
    // under a FRESH id and saves that one once the relaunch ran.
    attemptId: mintAttemptId(),
  };
  await runPlan(planScale(tier), ctx, SCALE_EFFECTS, 'scale');
}

/** compose/compose-ha `register-ssh-key` effect: register (or reuse — Hetzner
 *  dedups by public-key bytes) the SSH key both the new server(s) need. Sets
 *  ctx.sshKeyId for `scale-servers` to read. */
async function scaleRegisterSshKey(ctx) {
  const { provider, Provider, sshKeyName, sshPubKey } = ctx;
  const prep = spinner();
  prep.start(`Registering SSH key with ${Provider.NAME}...`);
  ctx.sshKeyId = await provider.createSSHKey(sshKeyName, sshPubKey);
  prep.stop('SSH key ready');
}

/**
 * Build the `provider.createServer()` args for a compose-tier replacement
 * server. This path bypasses the Pulumi program, so image and user-data come
 * from the Provider's own `OS_IMAGE` / `getComposeUserData()`, never an
 * implicit default (base.js, "Compose-tier replacement-server identity").
 * @param {typeof import('./lib/providers/base.js').BaseProvider} Provider
 * @param {object} args
 * @param {string} args.name
 * @param {string} args.serverType
 * @param {string} args.region
 * @param {string|number} args.sshKeyId
 * @param {string} [args.firewallId]
 * @param {string} args.projectName
 * @param {string} args.environment
 * @returns {Promise<object>} args ready to pass to `provider.createServer()`
 */
export async function buildReplacementServerArgs(
  Provider,
  { name, serverType, region, sshKeyId, firewallId, projectName, environment },
) {
  return {
    name,
    serverType,
    region,
    image: Provider.OS_IMAGE,
    sshKeys: [sshKeyId],
    firewalls: firewallId ? [firewallId] : [],
    userData: await Provider.getComposeUserData(),
    labels: {
      'managed-by': 'vibecarbon',
      project: projectName,
      environment,
    },
  };
}

/**
 * The subset of an old server's parsed `.env` that `renderBundle` can
 * re-encode. Each dropped key gets one warning naming the key and the reason
 * (never the value) and the command to set it again. `log` is injectable for
 * tests. Pure: returns a new object, never mutates `env`.
 * @param {Record<string, string>} env
 * @param {{ log?: { warn: (m: string) => void } }} [opts]
 * @returns {Record<string, string>}
 */
export function dropUnportableEnv(env, { log = p.log } = {}) {
  const kept = {};
  for (const [key, value] of Object.entries(env)) {
    const problem = dotenvValueProblem(key, value);
    if (problem) {
      log.warn(
        `${key} on the old server cannot be carried over: ${problem}; set it again with \`vibecarbon configure\``,
      );
      continue;
    }
    kept[key] = value;
  }
  return kept;
}

/** What the old server prints instead of app.env when it has none. */
export const NO_APP_ENV_MARKER = '__VC_NO_APP_ENV__';

/**
 * The old server's `app.env`, for the scale replay: it holds the storage pair
 * the old app used, which need not be the `.env`'s (the db's WAL-G pair, and
 * on an isolated or fenced env the app's own key, security plan R2).
 *
 * `null` only when the server answers that it has no app.env (the remote
 * marker): a server deployed before app.env existed gave its app the whole
 * `.env`, so renderBundle carries the pair from the replayed `.env`, which is
 * what that app read. A read that FAILS throws instead: guessing would hand
 * the new app the `.env`'s infra pair, the account-wide key, so the caller
 * aborts that server's scale (its catch deletes the new server).
 * `run` and `log` are injectable for tests.
 * @param {string} ip
 * @param {string} sshKeyPath
 * @param {string} projectName
 * @param {{ run?: typeof sshRun, log?: { warn: (m: string) => void } }} [opts]
 * @returns {Promise<Record<string, string> | null>}
 */
export async function readOldAppEnv(
  ip,
  sshKeyPath,
  projectName,
  { run = sshRun, log = p.log } = {},
) {
  let text;
  try {
    text = await run(
      ip,
      sshKeyPath,
      [
        'sh',
        '-c',
        `if [ -f "$1" ]; then cat "$1"; else printf '%s' ${NO_APP_ENV_MARKER}; fi`,
        'sh',
        `/opt/${projectName}/app.env`,
      ],
      { secret: true },
    );
  } catch (err) {
    // As readOldServerEnv: a changed operator IP names its own cause.
    if (err?.code === 'OPERATOR_IP_CHANGED') throw err;
    throw new Error(
      `could not read app.env on the old server ${ip} (${errorReason(err)}), so scale stopped rather than give the new app the account-wide storage key. Run scale again once the old server answers.`,
    );
  }
  if (String(text ?? '').trim() === NO_APP_ENV_MARKER) return null;
  return dropUnportableEnv(parseDotenv(String(text ?? '')), { log });
}

/** Stop the add-on job on a server (services/addon-start.js), waiting until it is gone. */
async function stopAddonJob(ip, sshKeyPath, projectName) {
  // sshRun takes an argv array (ssh.js); the command line runs under sh -c.
  await sshRun(ip, sshKeyPath, ['sh', '-c', addonJobStopCmd(projectName)]);
}

/** How long a rolled-back resume waits before it reads DNS once more. */
const DNS_RESETTLE_MS = 15_000;

/** The post-flip steps of a compose cutover, in order, with the words a message uses. */
const CUTOVER_STEPS = [
  ['dns', 'the DNS flip'],
  ['demote', "the old server's demote"],
  ['recreate', 'the service recreate'],
  ['push', 'the first base backup on the new timeline'],
  ['cron', 'the backup cron'],
  ['destroy', "the old server's destroy"],
];

/** The post-flip steps not yet in `done`, as words. */
function remainingCutoverSteps(done) {
  return CUTOVER_STEPS.filter(([step]) => !done.includes(step)).map(([, words]) => words);
}

/**
 * The post-flip tail of a compose primary cutover, shared by the scale and its
 * resume: demote the old server's wal-g write-guard (after the flip, never
 * before: a demoted node drops every WAL segment it completes), recreate the
 * services, push the first base on the new timeline (C8), install the backup
 * cron, destroy the old server, clear its fence record. Each step is recorded
 * in the cutover journal as it lands, and one already in `done` is skipped.
 *
 * `pushBase` is pushBaseBackupAfterPromote, handed in by the caller that
 * holds the restore (post-promote-backup census).
 */
async function finishComposeCutover(ctx, { server, newIp, label, done, pushBase, onServing }) {
  const { provider, projectName, environment, sshKeyPath, envConfig } = ctx;
  const s = spinner();
  const remoteDir = `/opt/${projectName}`;
  const step = async (name, run) => {
    if (done.includes(name)) return;
    await run();
    done.push(name);
    markScaleCutoverStep({ environment }, name);
  };

  // 12. Demote the old server's wal-g write-guard so it never archives next
  //     to the new primary (demoteComposeWalgRole writes standby into its
  //     role file: one host write, no db restart).
  await step('demote', async () => {
    s.start(`Demoting ${label} (wal-g write-guard)...`);
    const demoted = await demoteComposeWalgRole({
      oldPrimaryIp: server.ip,
      sshKeyPath,
      projectName,
    });
    if (!demoted) {
      s.error(`${label} not demoted`);
      throw new Error(
        `could not demote ${label}'s wal-g write-guard, so it could archive next to the new server`,
      );
    }
    s.stop(`${label} demoted`);
  });

  await step('recreate', async () => {
    // 13a. Reset ACME state so Traefik retries challenges with the corrected
    // DNS — the new server's stack started before the A record moved, so
    // failed challenges are cached as errors in letsencrypt_data.
    // An apex certificate already in acme.json (the restored one) is kept: the
    // server is asked, never this process's memory, so a cutover resumed from
    // its journal decides the same way. A check that cannot answer keeps the
    // file too; the recreate below still restarts Traefik's issuance.
    // Uses an SCP'd script so quoting/redirection stay intact without local shell.
    const apex = ctx.domain ?? envConfig.domain ?? null;
    let live = null;
    // No domain: no certificate to keep, so the reset runs as it always has.
    live = apex
      ? await readLiveApexCertificate({
          ip: newIp,
          sshKeyPath,
          projectName,
          domain: apex,
          // The stack is up, so the traefik image is local.
          timeoutMs: 30_000,
        })
      : { state: 'absent' };
    if (live?.state === 'absent') {
      await sshRunScript(
        newIp,
        sshKeyPath,
        `cd ${remoteDir} && ${VC_COMPOSE} exec -T traefik sh -c 'echo "{}" > /letsencrypt/acme.json && chmod 600 /letsencrypt/acme.json'`,
        { timeout: 30_000 },
      );
    } else if (live?.state === 'present') {
      p.log.info('TLS certificate already on the new server; ACME state kept.');
    } else if (live) {
      p.log.info(`ACME state kept (${live.reason}).`);
    }

    // 13b. Recreate all services after restore so they reconnect to the restored DB.
    // Using --force-recreate (not down+up) avoids a Docker network removal error
    // when feature containers on separate compose files are still holding the
    // network open. depends_on ordering is still respected.
    //
    // THE -f SET IS THE SERVER'S OWN: vc-compose, the script reconcile.sh and
    // the systemd unit run (compose/command.js). A JS-side rebuild of the set
    // drifted here once (docker-compose.redis.yml WITHOUT its .prod.yml half, so
    // the next warm deploy, systemd start or reboot recreated the whole stack
    // again), and reading the set back out of reconcile.sh was its stopgap.
    // vc-compose adds the replication overlay when the node has it.
    // STANDBY_SCALE_FLAG keeps primary-only add-ons at zero when the node's
    // wal-g role file says standby, the same fragment reconcile.sh's up runs.
    s.start('Recreating all services after restore...');
    await sshRunScript(
      newIp,
      sshKeyPath,
      `cd ${remoteDir} && ` +
        // An add-on job (reconcile.sh started it) must not be mid compose
        // operation while the whole stack is recreated: stop it first.
        `if [ -f ${ADDON_JOB_SCRIPT} ]; then sh ${ADDON_JOB_SCRIPT} stop; fi; ` +
        `${VC_COMPOSE} up -d --force-recreate ${STANDBY_SCALE_FLAG} 2>&1`,
      { timeout: 600_000 },
    );
    s.stop('All services running');
    // The recreate stopped the add-on job. Start it again, detached, under a
    // FRESH attempt id (never the one the stopped reconcile-time job wrote,
    // whose file must not read as current), saved as the env's lastAttemptId
    // only once the relaunch ran. Promoted: the restored database already
    // holds the one-shot setups' work. Add-ons do not hold a scale: a failed
    // relaunch warns and saves no id, so status reads their containers.
    const attemptId = mintAttemptId();
    try {
      await sshRun(newIp, sshKeyPath, [
        'sh',
        '-c',
        addonJobStartCmd(projectName, attemptId, 'promoted'),
      ]);
      updateProjectConfig((onDisk) => {
        const env = onDisk.environments?.[environment];
        if (env) env.lastAttemptId = attemptId;
      });
    } catch (err) {
      p.log.warn(
        `could not restart the add-on job on ${newIp} (${errorFirstLine(err)}); the add-ons keep ` +
          'running, and vibecarbon status reads them from their containers until the next deploy',
      );
    }
  });
  onServing?.();

  // 14. The first base backup on the restored timeline (post-promote-backup.js,
  //     C8): after the flip, before the old server goes. restoreCompose has
  //     retired .vc-prev, so the base holds the restored cluster only. A
  //     failure fails the scale and keeps the old server.
  await step('push', async () => {
    s.start('Pushing the first base backup on the restored timeline...');
    const { name } = await pushBase({
      tier: 'compose',
      ip: newIp,
      sshKeyPath,
      projectName,
      envName: environment,
      retain: envConfig.backup?.retentionDays,
    });
    s.stop(`Base backup ${name} pushed on the restored timeline`);
  });

  // Re-setup backup cron if configured. wal-g reads its S3 config from the db
  // container's env (rendered into .env at deploy), so the cron just runs
  // compose-backup.sh on schedule — no separate S3 plumbing.
  await step('cron', async () => {
    if (envConfig.backup) {
      await setupComposeBackupCron(newIp, sshKeyPath, projectName, envConfig.backup, {
        domain: envConfig.domain,
      });
      p.log.info('Backup cron restored on new server');
    }
  });

  // 15. Destroy the old server: it took no write since the fence, and its
  //     final base is restored on the new one. The Pulumi state sync is
  //     recorded first, so a run killed between the two leaves a record
  //     deploy repairs from (server-state-sync.js).
  const stateEntry = scaledServerStateEntry(ctx, server);
  await step('destroy', async () => {
    recordPendingServerState(environment, stateEntry);
    s.start(`Destroying old server ${server.ip}...`);
    await perfAsync('scale.destroyOldServer', () => provider.deleteServer(server.id));
    markPendingServerOldDeleted(environment, stateEntry.stack);
    s.stop(`Old server destroyed: ${server.ip}`);
  });
  // The fenced server is gone, and its record (marker and journal) with it.
  clearWriteFenceMarker({ environment });
  await renameReplacement(ctx, server._replacement);
  // 16. Pulumi state names the new server (also on a resume past the delete).
  await syncScaledServerState(ctx, stateEntry);
}

/**
 * Resume a compose scale that stopped mid-cutover (its journal on the
 * write-fence marker, writeScaleCutoverJournal). Where DNS points decides:
 *   - every record still on the old server: the C19 rollback (unfence, the
 *     writers, the cron) and the new server deleted;
 *   - unknown (the records cannot be read): nothing changes, and it refuses
 *     again;
 *   - anything else (or a config that already names the new server, or no
 *     DNS the scale manages): the new server is adopted, DNS is pointed at it
 *     again, and the post-flip steps not yet done run.
 *
 * @returns {Promise<'rolled-back'|'finished'>}
 */
export async function resumeComposeCutover(ctx) {
  const { environment, envConfig, provider, apiToken, domain, projectName, sshKeyPath, tier } = ctx;
  const cutover = envConfig.ha.writeFence.cutover;
  const servers = envConfig.servers ?? [];
  const recorded = servers.find((sv) => sv.id === cutover.newServerId);
  const oldEntry = servers.find((sv) => sv.id === cutover.oldId);
  // The old server as the arm knew it (the config may already name the new one).
  const server = oldEntry ?? { ...recorded, id: cutover.oldId, ip: cutover.oldIp };
  const role = serverRole(envConfig, server);
  const label = role ? `${role} (${cutover.oldIp})` : cutover.oldIp;
  const { newServerId, newIp } = cutover;
  p.log.warn(
    `A scale of ${environment} stopped mid-cutover (old server ${cutover.oldIp}, new server ${newIp}); resuming it.`,
  );

  const managesDns = !!domain && shouldUpdateApexDns(envConfig, server);
  let state = recorded || !managesDns ? 'moved' : null;
  let pending = [];
  if (!state) {
    ({ state, pending } = await readDnsMove(envConfig, apiToken, domain, {
      oldIp: cutover.oldIp,
      newIp,
    }));
  }
  if (state === 'unknown') {
    throw new Error(
      `where ${domain}'s records point is unknown (${pending.join(', ')}), so the cutover is ` +
        `left as it is; ${scaleCutoverNextStep(environment)} once the DNS provider answers.`,
    );
  }
  if (state === 'old') {
    // The new server goes FIRST: a DNS write the provider applies late can
    // then only point at a server that is gone (an outage), never at a second
    // writable primary next to the unfenced old one.
    p.log.info(`DNS never moved: deleting the new server ${newIp}, then rolling ${label} back...`);
    try {
      await provider.deleteServer(newServerId);
    } catch (err) {
      throw new Error(
        `could not delete the new server ${newIp} (id ${newServerId}): ${errorFirstLine(err)}; ` +
          `the old server stays write-fenced so two primaries never take writes. ` +
          `Delete it, then ${scaleCutoverNextStep(environment)}.`,
      );
    }
    const back = await rollbackComposeCutover({
      environment,
      ip: cutover.oldIp,
      sshKeyPath,
      projectName,
      stopped: cutover.stopped ?? [],
      cronRemoved: cutover.cronRemoved !== false,
      backupConfig: envConfig.backup,
      domain: envConfig.domain,
    });
    clearScaleCutoverJournal({ environment });
    const problems = [...back.problems];
    // Point DNS at the old server again (a no-op unless a late write moved
    // it), wait a settle, and read once more: anything still off the old
    // server is named, loudly.
    if (managesDns) {
      try {
        await updateDNS(envConfig, apiToken, domain, cutover.oldIp);
        await (ctx.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(DNS_RESETTLE_MS);
        // Read with the roles swapped: `moved` means every record is on the old server.
        const again = await readDnsMove(envConfig, apiToken, domain, {
          oldIp: newIp,
          newIp: cutover.oldIp,
        });
        if (again.state !== 'moved') {
          problems.push(
            `DNS is not all on the old server ${cutover.oldIp} after the rollback: ${again.pending.join(', ')}; point them at it`,
          );
        }
      } catch (err) {
        problems.push(
          `could not point DNS back at the old server ${cutover.oldIp} (${errorFirstLine(err)}); check ${domain} and *.${domain}`,
        );
      }
    }
    for (const problem of problems) p.log.error(problem);
    ctx.resumeProblems = problems;
    return 'rolled-back';
  }

  // Adopt the new server.
  const adoptCtx = {
    ...ctx,
    newType: cutover.serverType ?? recorded?.serverType,
    servers: [server],
  };
  server._replacement = recorded ?? replacementEntry(adoptCtx, server, { newServerId, newIp });
  const done = [...(cutover.done ?? [])];
  if (managesDns && !done.includes('dns')) {
    await updateDNS(envConfig, apiToken, domain, newIp);
    done.push('dns');
    markScaleCutoverStep({ environment }, 'dns');
  }
  // Single compose: its one server's type is the env's (on a resume the
  // update-project-config step never runs), which a cold provision's program
  // reads.
  const extra = !isHATier(tier) && adoptCtx.newType ? { serverType: adoptCtx.newType } : {};
  if (!recorded || Object.keys(extra).length > 0) saveScaledServers(adoptCtx, extra);
  await finishComposeCutover(adoptCtx, {
    server,
    newIp,
    label,
    done,
    pushBase: pushBaseBackupAfterPromote,
  });
  // compose-ha: the standby streamed from the old primary.
  if (isHATier(tier)) {
    const standbyEntry = servers.find(
      (sv) => serverRole(envConfig, sv) === 'standby' && sv.id !== cutover.oldId,
    );
    if (standbyEntry?.ip) {
      const replication = await rejoinComposeStandby({
        environment,
        projectName,
        envConfig,
        primary: { ip: newIp, entry: server },
        standby: { ip: standbyEntry.ip, entry: standbyEntry },
        sshKeyPath,
        provider,
      });
      if (replication !== 'streaming') ctx.replicationDegraded = true;
    }
  }
  return 'finished';
}

/**
 * May this arm's replacement server write the apex + wildcard DNS records?
 *
 * Exactly ONE writer (RCA 2026-08-16, run 31970876667 compose-ha scale):
 * both parallel arms used to call upsertApexAndWildcard with THEIR OWN new
 * IP, and Hetzner's upsert is list → delete → create — non-atomic, so the
 * two writers interleaved into `RRSet(s) already exist(s)`. The prior
 * sequential code's last-writer-wins was documented as benign, but it never
 * was: deploy's setupHA points apex at the PRIMARY only and failover is the
 * only legitimate repointer, so a standby arm writing apex→standby-IP
 * strands production traffic on the pilot-light standby. The role is the
 * CURRENT one (serverRole: failover swaps ha.primary / ha.standby), so the
 * primary's replacement (or the single server on non-HA compose, which has
 * no role) is the one writer.
 *
 * @param {object} envConfig
 * @param {{stack?: string}} server - a servers[] entry
 * @returns {boolean}
 */
export function shouldUpdateApexDns(envConfig, server) {
  return serverRole(envConfig, server) !== 'standby';
}

/** `<n>s` (or `<m>m <s>s`) for a measured pause. */
function formatPause(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m ${total % 60}s`;
}

/**
 * The type `server`'s replacement is built on: a compose-ha standby takes the
 * type scaleCompose settled for its own location, every other server the type
 * asked for.
 */
function replacementType(ctx, server) {
  return serverRole(ctx.envConfig, server) === 'standby' ? ctx.standbyType : ctx.newType;
}

/**
 * Create a replacement server for `server` (step 2): user_data front-loads
 * ufw + unattended-upgrades during boot so setupServer below is a ~2s marker
 * probe (Hetzner) or the provider-owned cloud-init budget (DigitalOcean).
 * @returns {Promise<string|number>} the new server's id
 */
async function createReplacementServer(ctx, server, s) {
  const { provider, Provider, region, sshKeyId, projectName, environment } = ctx;
  const role = serverRole(ctx.envConfig, server);
  const newServerName = `${projectName}-${environment}${role ? `-${role}` : ''}-new`;
  const serverType = replacementType(ctx, server);
  s.start(`Creating new ${c.bold(serverType)} server...`);
  const createServerArgs = await buildReplacementServerArgs(Provider, {
    name: newServerName,
    serverType,
    region: server.region || region,
    sshKeyId,
    // Per-SERVER, not per-env: compose-ha gives each node its own firewall
    // (one per Pulumi stack). `envConfig.firewallId` was read here for
    // months and never written by anything, so every replacement server was
    // built with `firewalls: []` — unfirewalled — while the old, firewalled
    // server was deleted underneath it.
    firewallId: server.firewallId,
    projectName,
    environment,
  });
  const { id: newServerId } = await perfAsync('scale.createNewServer', async () =>
    provider.createServer(createServerArgs),
  );
  s.stop(`New server created (id: ${newServerId})`);
  return newServerId;
}

/**
 * One local build per tag per scale run, held on ctx: a compose-ha scale of
 * both nodes sends the same image to both replacements instead of building it
 * twice.
 *
 * @param {{ appImageBuilds?: Map<string, Promise<unknown>> }} ctx
 * @param {string} tag
 * @param {() => Promise<unknown>} build
 * @returns {Promise<unknown>}
 */
function sharedAppImageBuild(ctx, tag, build) {
  ctx.appImageBuilds ??= new Map();
  if (!ctx.appImageBuilds.has(tag)) ctx.appImageBuilds.set(tag, build());
  return ctx.appImageBuilds.get(tag);
}

/**
 * The pull credential a compose scale's new server logs in to ghcr.io with:
 * null unless compose pulls the app image from ghcr.io (an image this
 * machine sends, or the new server builds, needs none); else resolveGhcrPull
 * with the servers being replaced as its stores, so a token they hold that
 * still passes is reused and nothing is asked. Resolved once per package per
 * scale run, on ctx: a compose-ha scale of both nodes asks at most once.
 * scaleServers calls it in its preflight (scalePreflight), before any
 * server is built.
 *
 * @param {{ ghcrPulls?: Map<string, Promise<unknown>>, projectName: string,
 *   environment: string, sshKeyPath: string, targetServers: object[] }} ctx
 * @param {'delta' | 'remote-build' | 'pull'} imagePlan
 * @param {string} appImage - the old server's APP_IMAGE
 * @returns {Promise<import('./lib/deploy/ghcr-pull.js').GhcrPull | null>}
 */
function scaleGhcrPull(ctx, imagePlan, appImage) {
  const pkg = imagePlan === 'pull' ? ghcrImagePackage(appImage) : null;
  if (!pkg) return Promise.resolve(null);
  const key = `${pkg.owner}/${pkg.repo}`.toLowerCase();
  ctx.ghcrPulls ??= new Map();
  if (!ctx.ghcrPulls.has(key)) {
    ctx.ghcrPulls.set(
      key,
      resolveGhcrPull({
        ...pkg,
        projectName: ctx.projectName,
        envName: ctx.environment,
        stores: serverStores(
          namedComposeServers(
            ctx.environment,
            (ctx.targetServers ?? []).map((sv) => ({ ...sv, role: serverRole(ctx.envConfig, sv) })),
          ),
          ctx.sshKeyPath,
        ),
        keptAs: COMPOSE_KEPT_AS,
        where: COMPOSE_WHERE,
      }),
    );
  }
  return ctx.ghcrPulls.get(key);
}

/** A read of a running old server's .env: it answers in seconds, or not at all. */
const OLD_ENV_READ_TIMEOUT_MS = 30_000;

/**
 * The old server's full /opt/<project>/.env, for the replay onto its
 * replacement, read once in the preflight while it runs (scalePreflight).
 *
 * The whole file, not a rebuild from project state: the deploy merged the
 * project `.env`, operator secrets and overrides (DOMAIN, S3_*, APP_IMAGE...),
 * and only the old server holds the resolved set. A server that does not
 * answer stops the scale before anything is built. Never fall back to the
 * local `.env`: it lacks those values, and its S3_* is the account-wide pair,
 * not the app's own key (security plan R2).
 *
 * @param {string} ip
 * @param {string} sshKeyPath
 * @param {string} projectName
 * @returns {Promise<string>} the file's text
 */
async function readOldServerEnv(ip, sshKeyPath, projectName) {
  try {
    return await sshRun(ip, sshKeyPath, ['cat', `/opt/${projectName}/.env`], {
      secret: true,
      timeout: OLD_ENV_READ_TIMEOUT_MS,
    });
  } catch (err) {
    // A changed operator IP fails every later ssh step too: its own message
    // names the cause, where this one would blame the old server.
    if (err?.code === 'OPERATOR_IP_CHANGED') throw err;
    const why = err?.timedOut
      ? `it did not answer within ${OLD_ENV_READ_TIMEOUT_MS / 1000} s`
      : errorReason(err);
    throw new Error(
      `could not read .env on the old server ${ip} (${why}), so scale stopped before building a new server. run scale again once the old server answers.`,
    );
  }
}

/**
 * What scale carries over from one old server, decided once.
 *
 * @typedef {{ oldEnv: Record<string, string>, appImage: string,
 *   imagePlan: 'delta' | 'remote-build' | 'pull',
 *   ghcrPull: import('./lib/deploy/ghcr-pull.js').GhcrPull | null }} OldServerRead
 */

/**
 * Each target's carry-over, read and decided in the preflight, before any
 * server is built: its .env (the replay), the APP_IMAGE in it, how the
 * replacement gets that image, and its ghcr.io pull credential
 * (scaleGhcrPull). One read and one parse per server, with the one dotenv
 * dialect, so a hand-edited .env that names APP_IMAGE twice gives one image,
 * the later line's, for the plan, the pull credential and the new server's
 * bundle alike. The stores of the resolve are the old servers, read while
 * they run; a refusal (no token to reuse, no GHCR_PULL_TOKEN, no terminal)
 * leaves no new server to delete; and an ask happens before any arm's
 * spinner starts.
 *
 * @param {object} ctx - scaleServers' ctx
 * @returns {Promise<Map<object, OldServerRead>>} keyed by the targetServers entry
 */
async function scalePreflight(ctx) {
  const reads = new Map();
  for (const server of ctx.targetServers) {
    const s = spinner();
    s.start(`Reading the old server's configuration (${server.ip})...`);
    let envText;
    try {
      envText = await readOldServerEnv(server.ip, ctx.sshKeyPath, ctx.projectName);
    } catch (err) {
      s.error(`Could not read the old server's configuration (${server.ip})`);
      throw err;
    }
    s.stop(`Old server configuration read (${server.ip})`);
    // renderBundle re-encodes every override and throws on a value the
    // portable grammar refuses (a hand-edited server value with a tab, or
    // `'` beside `"`): mid-scale, after the new server exists. Drop and warn
    // here instead; the operator enters it again with configure.
    const oldEnv = dropUnportableEnv(parseDotenv(envText));
    const appImage = oldEnv.APP_IMAGE || '';
    const imagePlan = replacementImagePlan(appImage, {
      localDocker: checkDependency('docker'),
      recorded: ctx.envConfig?.imageBuild,
      forceDirect: !!ctx.forceDirectBuild,
    });
    const ghcrPull = await scaleGhcrPull(ctx, imagePlan, appImage);
    reads.set(server, { oldEnv, appImage, imagePlan, ghcrPull });
  }
  return reads;
}

/**
 * How a compose scale replacement gets the app image the old server ran:
 * 'delta' (built on this machine and sent by layer delta, as a deploy does),
 * 'remote-build' (the new server builds it: `-direct`, a deploy recorded in
 * direct mode, or no docker here), or 'pull' (a registry image: compose
 * pulls it). A local build that fails stops the scale; it never falls back.
 *
 * @param {string} appImage - the old server's APP_IMAGE
 * @param {{ localDocker: boolean, recorded?: string, forceDirect?: boolean }} how
 *   recorded: the deploy's envConfig.imageBuild; forceDirect: `scale -direct`
 * @returns {'delta' | 'remote-build' | 'pull'}
 */
export function replacementImagePlan(appImage, { localDocker, recorded, forceDirect = false }) {
  if (!appImage || !isLocalOnlyImageTag(appImage)) return 'pull';
  if (forceDirect || recorded === 'direct' || !localDocker) return 'remote-build';
  return 'delta';
}

/**
 * Bring a replacement server up to a running stack (steps 3-6): online, Docker
 * ready, the old server's .env and app.env replayed, registry logins, the app
 * image, and compose up. On compose-ha the replication overlay is written
 * first, so the stack starts with the db's 5433 publish and the repl-gateway.
 * Touches the old server only to read its configuration.
 *
 * `backupS3` (the primary arm only, from the preflight) restores the saved TLS
 * certificate into the new server's acme.json before its stack starts, so it
 * serves HTTPS as soon as DNS moves (restoreReplacementTls). `old` is what
 * the preflight read and decided for this server (scalePreflight): its .env,
 * its APP_IMAGE, how the image arrives, and its pull credential.
 * @param {{ backupS3?: object | null, old: OldServerRead }} opts
 * @returns {Promise<string>} the new server's public IP
 */
async function prepareReplacementServer(ctx, server, newServerId, s, { backupS3 = null, old }) {
  const { tier, provider, Provider, projectName, environment, sshKeyPath, domain, services } = ctx;
  if (!old) throw new Error(`scale has no preflight read of the old server ${server.ip}`);
  const { oldEnv, appImage: oldAppImage, imagePlan, ghcrPull } = old;
  // 3. Wait for the server to come online, THEN resolve its IP off the
  // object waitForServer resolves with — not off createServer's return.
  // Hetzner assigns the IP synchronously at create time, but
  // DigitalOcean assigns it asynchronously (create returns a 202 with an
  // empty `networks` list), so reading it immediately after createServer
  // raced DO's assignment and always produced null. DigitalOcean's
  // waitForServer only resolves once the droplet is active AND has a
  // public IP; Hetzner's only checks status (its IP is already present
  // by then). Reading the IP off whichever object waitForServer
  // resolves with is the correct read point for either shape (costs
  // Hetzner one GET it didn't strictly need, in exchange for one code
  // path instead of a provider branch here).
  s.start('Waiting for server to come online...');
  const readyServer = await perfAsync('scale.waitForServer', () =>
    provider.waitForServer(newServerId),
  );
  const newIp = Provider.getPublicIP(readyServer);
  const sshReady = await perfAsync('scale.waitForSSH', () => waitForSSH(newIp, sshKeyPath, 40));
  if (!sshReady) {
    throw new Error(`SSH did not become available on new server ${newIp}`);
  }
  s.stop(`Server online (${newIp})`);

  // 4. Provision new server. Timeout is provider-owned (see
  // BaseProvider.CLOUD_INIT_READY_TIMEOUT_MS). setupServer has no default
  // budget, so every caller passes the provider's
  // (cloud-init-budget-callsites.test.ts refuses a bare call).
  s.start('Configuring server...');
  await perfAsync('scale.cloudInitReady', () =>
    setupServer(newIp, sshKeyPath, Provider.CLOUD_INIT_READY_TIMEOUT_MS),
  );
  await assertServerFloors(newIp, sshKeyPath, { perfName: 'scale.serverFloors' });
  // First-boot timing (`[perf] scale.server.boot.*`, VIBECARBON_PERF only):
  // queued now, read once the command is over (lib/deploy/boot-timing.js).
  queueBootTiming([{ ip: newIp, prefix: 'scale.server' }], sshKeyPath);
  s.stop('Docker installed');

  // The .env replay (oldEnv) came from the preflight; app.env is read here.
  // A failed app.env read throws, so the caller deletes the new server
  // instead of guessing a pair.
  const oldAppEnv = await readOldAppEnv(server.ip, sshKeyPath, projectName);
  // A local-only app image (a local or direct deploy built it, nothing pushed
  // it) is built here and sent by layer delta, exactly as a deploy does, unless
  // the operator chose the server-side build (-direct, or a direct deploy):
  // the preflight's imagePlan. It starts now, so the build, the new server's
  // base pull and the send overlap the bundle upload and the logins; 4c waits
  // for it. With no docker here, 4c builds it on the new server instead.
  const imageDelivery =
    imagePlan === 'delta'
      ? perfAsync('scale.imageDelivery', () =>
          deliverComposeAppImage({
            ip: newIp,
            sshKeyPath,
            tag: oldAppImage,
            built: sharedAppImageBuild(ctx, oldAppImage, () =>
              perfAsync('scale.localBuild', () =>
                buildComposeAppImage({ tag: oldAppImage, projectName }),
              ),
            ),
          }),
        )
      : null;
  // Awaited (and thrown) at 4c; this only keeps a failure that lands during
  // the bundle upload from being an unhandled rejection first.
  imageDelivery?.catch(() => {});

  s.start('Copying project files...');
  await perfAsync('scale.setupFiles', () =>
    setupServerFiles(newIp, sshKeyPath, projectName, {
      domain,
      image: oldAppImage || `${projectName}:latest`,
      observability: services.observability,
      n8n: services.n8n,
      metabase: services.metabase,
      redis: services.redis,
      // Replay every env var the old server had. renderBundle's existing
      // envOverrides path overlays these onto the project-local `.env`
      // baseline, then re-applies the deploy-time overrides (DOMAIN,
      // SITE_URL, APP_IMAGE, etc.) on top — so the new bundle is a
      // superset of both sources.
      envOverrides: oldEnv,
      appEnvReplay: oldAppEnv,
    }),
  );
  s.stop('Project files copied');

  // compose-ha: the node's replication overlay, before its stack starts
  // (reconcile.sh adds it when present). It binds the tunnel address of the
  // stack the node was born as, which the replacement keeps.
  if (isHATier(tier)) {
    await writeComposeReplicationOverlay({
      ip: newIp,
      sshKeyPath,
      projectName,
      stack: composeHaStackOf(server, projectName, environment),
    });
  }

  // 4b. Registry logins. Docker Hub (optional) avoids the per-IP pull limit
  // on shared provider IPs. ghcr.io only when compose pulls the app image
  // from there, with the pull credential the preflight resolved
  // (scalePreflight): the old server's read:packages token when it still
  // passes, so nothing is asked. An image this machine sends or the new
  // server builds pulls nothing from ghcr, so the new server gets no ghcr.io
  // login at all.
  const dockerHubCreds = resolveDockerHubCreds();
  if (dockerHubCreds) {
    s.start('Authenticating with Docker Hub...');
    await perfAsync('scale.dockerLogin', () =>
      dockerLoginOnServer(newIp, sshKeyPath, dockerHubCreds),
    );
    s.stop('Docker Hub authenticated');
  }
  if (ghcrPull?.mode === 'token') s.start('Logging the new server in to ghcr.io...');
  await perfAsync('scale.ghcrLogin', () => ensureGhcrLoginOn(newIp, sshKeyPath, ghcrPull));
  if (ghcrPull?.mode === 'token') s.stop('Logged in to ghcr.io with the pull token');

  // 4c. The app image, before compose pulls and starts the stack (compose's
  // prod.yml resets `build: !reset null`, so `up --build` cannot make it).
  if (imageDelivery) {
    s.start(`Sending image ${oldAppImage} to the new server...`);
    try {
      await imageDelivery;
    } catch (err) {
      s.error('Could not put the app image on the new server');
      throw new Error(
        `scale: ${err?.message ?? err} (app image ${oldAppImage} to new server ${newIp}), so scale stopped before compose up.`,
        { cause: err },
      );
    }
    s.stop('Image on new server');
  } else if (imagePlan === 'remote-build') {
    // No docker on this machine: build on the new server over
    // DOCKER_HOST=ssh:// (the same code direct-mode deploys use). Only the
    // build context crosses the wire, never the built image. The old path
    // piped `ssh old docker save | ssh new docker load` through this
    // machine and hung for 16+ min on a ~500MB image.
    s.start(`Building image ${oldAppImage} on new server...`);
    // Pass the VITE_* build args (same as deploy/HA). Vite inlines
    // import.meta.env.VITE_* at build time, so without these the new
    // server's frontend bundle ships empty client config.
    const scaleBuildArgs = collectComposeBuildArgs(process.cwd(), { projectName });
    // Perf history: before 2026-08-23 this build was labelled
    // 'scale.sideloadImage'. From 2026-11 a scale with local docker records
    // scale.localBuild and scale.imageDelivery instead.
    const built = await perfAsync('scale.remoteBuildImage', () =>
      buildRemote(newIp, sshKeyPath, oldAppImage, process.cwd(), scaleBuildArgs, dockerHubCreds),
    );
    // buildRemote returns false on failure (after its own retries). Without
    // the image, `docker compose up` below would pull it and die a minute
    // later with "pull access denied", so fail loudly here instead.
    if (!built) {
      s.error('Remote image build failed on new server');
      throw new Error(
        `scale: failed to build local app image ${oldAppImage} on new server ${newIp} ` +
          `(buildRemote exhausted its retries), aborting before compose up.`,
      );
    }
    s.stop('Image built on new server');
  }

  // 5. Pull app + base images from ghcr.io / Docker Hub
  // No local build — image was built by CI (see Lever 1).
  s.start('Pulling images on server...');
  await perfAsync('scale.pullImages', () => pullComposeImages(newIp, sshKeyPath, projectName));
  s.stop('Docker images ready');

  // 5b. The saved certificate, before Traefik's first start (primary only).
  if (backupS3) await restoreReplacementTls(ctx, newIp, backupS3, s);

  // 5c. The wal-g role file, before the db's first start reads it: the
  //     replacement takes the role of the server it replaces (C10: a
  //     compose-ha standby replacement must never start as an archiving
  //     primary). Single compose has one server, the primary.
  const walgRole = isHATier(tier) ? serverRole(ctx.envConfig, server) : 'primary';
  await perfAsync('scale.writeNodeRole', () =>
    writeComposeWalgRole({ ip: newIp, sshKeyPath, projectName, role: walgRole }),
  );

  // 6. Start compose stack on new server
  s.start('Starting services on new server...');
  await perfAsync('scale.composeUp', () =>
    startComposeStack(newIp, sshKeyPath, projectName, {
      ...services,
      attemptId: ctx.attemptId,
    }),
  );
  s.stop('Services started');
  return newIp;
}

/**
 * Put the last saved certificate into a replacement primary's acme.json. The
 * CA is the one the last deploy recorded (envConfig.tls.ca): with none,
 * nothing is read and Traefik issues a new certificate. One info line; never
 * throws, so certificates never stop a scale.
 */
async function restoreReplacementTls(ctx, newIp, backupS3, s) {
  const { envConfig, projectName, environment, sshKeyPath } = ctx;
  const domain = ctx.domain ?? envConfig.domain ?? null;
  const ca = envConfig.tls?.ca ?? null;
  s.start('Restoring the saved TLS certificate...');
  const result = ca
    ? await perfAsync('scale.tlsRestore', () =>
        restoreComposeTls({
          ip: newIp,
          sshKeyPath,
          projectName,
          domain,
          envName: environment,
          ca,
          s3Config: backupS3,
        }),
      )
    : { restored: false, reason: 'no recorded CA' };
  s.stop(result.restored ? 'TLS certificate restored' : 'TLS certificate not restored');
  p.log.info(tlsRestoreLine(result, domain));
}

/** The servers[] entry for a replacement: the original entry, with what changed. */
function replacementEntry(ctx, server, { newServerId, newIp }) {
  const { projectName, environment, region } = ctx;
  const role = serverRole(ctx.envConfig, server);
  // We spread the original `server` entry first so any field we don't
  // explicitly touch carries over verbatim. We deliberately keep
  // `server.name` and `server.stack` (the stack identity ha.primary /
  // ha.standby name, resolvePair) because failover.js, diagnose.js, destroy.js
  // and the compose-ha stack lookup (wgIpOf) all read them. The provider's
  // name, by the server's current role, goes into `providerServerName` so
  // destroy's name-fallback can locate the VPS.
  return {
    ...server,
    id: newServerId,
    providerServerName: `${projectName}-${environment}${role ? `-${role}` : ''}`,
    ip: newIp,
    region: server.region || region,
    // compose-ha records each side's type on its own entry (resolvePair reads it).
    serverType: replacementType(ctx, server),
  };
}

/** Rename the new server to its permanent name (non-critical: it works with the temporary one). */
async function renameReplacement(ctx, entry) {
  try {
    await ctx.provider.renameServer(entry.id, entry.providerServerName);
  } catch {
    // Non-critical — server works fine with the temporary name
  }
}

/** Delete a replacement server that never took over, or say how to. */
async function deleteUnusedReplacement(provider, newServerId, newIp, oldStillRuns) {
  p.log.info(`Cleaning up new server ${newIp || 'unknown'} (id: ${newServerId})...`);
  try {
    await provider.deleteServer(newServerId);
    p.log.info(oldStillRuns);
  } catch (cleanupErr) {
    p.log.error(
      `Failed to delete new server ${newServerId}: ${cleanupErr.message}. Delete it manually.`,
    );
  }
}

/**
 * compose/compose-ha `scale-servers` effect: blue-green replace every target
 * server.
 *
 * The PRIMARY arm moves the database with writes fenced (scale-cutover.js):
 * provision the new server; fence the old; push the final base; restore THAT
 * base on the new one; demote the old wal-g role and backup cron; flip DNS;
 * recreate services; push the first base on the new timeline (C8); install
 * the backup cron; destroy the old server. A failure before the DNS flip rolls
 * back (C19); after it, the command fails and names what is left where.
 *
 * The STANDBY arm never restores: it reseeds from the primary
 * (rejoinComposeStandby), as a primary-only scale does for the existing
 * standby; an unproven reseed marks replication degraded. The arms run in
 * parallel, and only one writes apex DNS (shouldUpdateApexDns).
 */
async function scaleServers(ctx) {
  const {
    tier,
    provider,
    envConfig,
    projectName,
    environment,
    sshKeyPath,
    domain,
    services,
    apiToken,
    targetServers,
  } = ctx;
  const ha = isHATier(tier);

  // The live primary, by role (resolvePrimary refuses an ambiguous pair). On
  // single-server compose the one server is the primary arm.
  const primaryEntry = ha ? (resolvePrimary(envConfig, { env: environment })?.entry ?? null) : null;
  const isPrimaryArm = (server) =>
    !ha || server === primaryEntry || (!!primaryEntry?.ip && server.ip === primaryEntry.ip);
  const primaryTarget = targetServers.find(isPrimaryArm);
  const standbyTarget = ha ? targetServers.find((sv) => !isPrimaryArm(sv)) : undefined;
  if (ha && !primaryEntry) {
    throw new Error(`scale could not tell which server is ${environment}'s primary`);
  }

  // PREFLIGHT, before any server is built. The primary's replacement is
  // restored from the base the fenced old primary pushes, which needs the
  // live database's recorded lineage (C7) and the bucket's credentials
  // locally. Both are local facts: refusing late deleted a server just
  // provisioned, set up and started. A standby-only scale restores nothing.
  let backupS3 = null;
  if (primaryTarget) {
    const liveLineage = envConfig.backup?.lineage;
    if (!LINEAGE_RE.test(String(liveLineage ?? ''))) {
      throw new Error(
        `scale restores ${environment}'s database onto the new server from its backup lineage, and none is on record. ` +
          `Run \`vibecarbon deploy ${environment}\` to record it, then rerun.`,
      );
    }
    backupS3 = await resolveS3Config({
      isCompose: true,
      envName: environment,
      projectName,
      envConfig,
      skipPrompts: !process.stdin.isTTY,
    });
    if (!backupS3) {
      throw new Error(
        `scale restores the new server from ${environment}'s backup bucket and needs its credentials: ` +
          `export ${backupCredentialVars(envConfig)}, then rerun.`,
      );
    }
  }

  // Each old server's .env, its app image and the ghcr.io pull credential,
  // before any server is built too: an old server that does not answer, or
  // a refused credential, leaves nothing to delete (scalePreflight).
  const preflight = await scalePreflight(ctx);

  // The writers the fence stops: the app and the enabled primary-only add-ons.
  const addonNames = enabledAddonNames({
    ...envConfig,
    services: { ...(envConfig.services ?? {}), ...(services ?? {}) },
  });
  // The standby arm waits on this: the new primary, once it serves.
  const primaryReady = primaryTarget && standbyTarget ? Promise.withResolvers() : null;
  // The standby arm may never await it (it failed first); no unhandled rejection.
  primaryReady?.promise.catch(() => {});

  const scalePrimaryArm = async (server) => {
    const label = ha ? `${serverRole(envConfig, server)} (${server.ip})` : server.ip;
    const s = spinner();
    const newServerId = await createReplacementServer(ctx, server, s);
    let newIp;
    // What the cutover has done to the old server, for the rollback.
    let cutover = null;
    let cronRemoved = false;
    // Set once the cutover journal is written (just before the DNS flip).
    let journaled = false;
    // Set when DNS state after a failed update is unknown: nothing is rolled
    // back or deleted, the journal holds both servers for the resume.
    let held = false;
    // Set once DNS points at the new server (or may, after a DNS update that
    // failed part way): from here on nothing rolls back.
    let flipped = false;
    // The post-flip steps done, for the resume message.
    const progress = [];
    try {
      newIp = await prepareReplacementServer(ctx, server, newServerId, s, {
        backupS3,
        old: preflight.get(server),
      });

      // 7. Fence writes on the old server: writers stopped, database
      //    read-only, WAL switched and archived through the fence. From here
      //    the old server takes no writes, so the base pushed next holds them all.
      s.start(`Pausing writes on ${label} (write fence)...`);
      cutover = await perfAsync('scale.fenceOldPrimary', () =>
        fenceComposePrimary({
          environment,
          ip: server.ip,
          sshKeyPath,
          projectName,
          services: addonNames,
        }),
      );
      s.stop(`Writes paused on ${label}; WAL archived through ${cutover.switchWal}`);

      // 8. The final base of the old server. It must report `pushed`: a skip
      //    (no S3 target, another backup holding the lock) took no base.
      s.start(`Taking the final base backup of ${label}...`);
      const retain = envConfig.backup?.retentionDays;
      const finalBackup = await perfAsync('scale.backupOldServer', async () => {
        const backup = await backupCompose(server.ip, sshKeyPath, projectName, { retain });
        if (backup.result !== 'pushed') {
          throw new Error(
            `the final backup of ${label} was skipped (${backup.reason}), so there is no base to restore; scale stopped before anything was restored or destroyed`,
          );
        }
        return backup;
      });
      s.stop(`Database backed up (base backup pushed: ${finalBackup.name})`);
      if (finalBackup.retentionError) {
        p.log.warn(
          `The base backup is in the bucket, but pruning old backups failed: ${finalBackup.retentionError}`,
        );
      }

      // Remote compose project dir on the new server — used by the restore's
      // writable proof, the ACME reset and the post-restore service recreate.
      const remoteDir = `/opt/${projectName}`;

      // 9. The restore fetches the base just pushed, BY NAME. The listing
      //    reads the live database's own lineage (C7), never a resolved one:
      //    an unrestored prior lineage is a restore question, not scale's.
      //    Finding the name in it proves the base landed in that lineage.
      s.start('Finding the pushed base backup in the backup bucket...');
      const listing = await readEnvBaseBackups({
        envName: environment,
        envConfig,
        projectName,
        live: true,
        // Resolved by the preflight, before anything was provisioned.
        s3Config: backupS3,
      });
      if (!listing.s3Config) {
        throw new Error(
          `scale restores the new server from ${environment}'s backup bucket and needs its credentials: ` +
            `export ${backupCredentialVars(envConfig)}, then rerun.`,
        );
      }
      const base = listing.backups.find((b) => b.name === finalBackup.name);
      if (!base) {
        throw new Error(
          `the pushed base ${finalBackup.name} is not in lineage ${listing.lineage} of the backup bucket, so scale stopped before anything was restored`,
        );
      }
      s.stop(`Restoring ${base.name}`);

      // The add-on job reconcile.sh started on the new server must not run
      // under the restore (it would die or misreport mid-restore): stop it.
      // The cutover's recreate starts it again once the restore is done.
      await stopAddonJob(newIp, sshKeyPath, projectName);

      s.start('Restoring database from S3 via wal-g...');
      await perfAsync('scale.restoreDb', async () =>
        restoreCompose(newIp, sshKeyPath, projectName, {
          backup: base.name,
          // The lineage the listing read (the one on record): the new server's
          // own PGDATA names no lineage while the fetch runs.
          lineage: listing.lineage,
          target: 'latest',
          recoveryConf: renderRecoveryConf(
            buildRecoveryConfig({ target: 'latest', lineage: listing.lineage }),
          ),
          requiredBytes: base.uncompressedBytes,
          assertWritable: () =>
            assertRestoredPrimaryWritable({
              environment,
              envConfig,
              exec: composePsqlRunner(newIp, sshKeyPath, remoteDir),
            }),
        }),
      );
      s.stop('Database restored');

      // 10. Drop the old server's backup cron, so no scheduled base lands
      //     from it once the new server is the primary.
      cronRemoved = true;
      await removeComposeBackupCron(server.ip, sshKeyPath);

      // 11. Journal the cutover, then flip DNS. From the journal on, the
      //     database may serve from the new server: a run killed here leaves
      //     a record no deploy lifts, and `vibecarbon scale` resumes it.
      server._replacement = replacementEntry(ctx, server, { newServerId, newIp });
      writeScaleCutoverJournal(
        { environment },
        {
          oldId: server.id,
          oldIp: server.ip,
          newServerId,
          newIp,
          serverType: ctx.newType,
          stopped: cutover.stopped,
          cronRemoved,
        },
      );
      journaled = true;
      // The flip must happen BEFORE recreating services: Traefik asks for its
      // certificates on startup, and HTTP-01 validates over the A record, so a
      // stale record fails every challenge with a 30+ min retry. Gated to ONE
      // writer: the standby's replacement never touches apex (see
      // shouldUpdateApexDns — the two-writer upsert race, run 31970876667).
      if (domain && shouldUpdateApexDns(envConfig, server)) {
        s.start('Updating DNS to new server...');
        try {
          await perfAsync('scale.updateDNS', () => updateDNS(envConfig, apiToken, domain, newIp));
        } catch (dnsErr) {
          s.error('DNS update failed');
          // Read the records back: still all on the old server is before the
          // flip (roll back); unknown holds everything for the resume;
          // anything else is past it.
          const move = await readDnsMove(envConfig, apiToken, domain, {
            oldIp: server.ip,
            newIp,
            dnsError: dnsErr,
          });
          if (move.state === 'old') {
            delete server._replacement;
            throw dnsErr;
          }
          if (move.state === 'unknown') {
            // Not recorded: the resume reads DNS again before it adopts.
            delete server._replacement;
            held = true;
            throw new Error(
              `the DNS update failed (${errorFirstLine(dnsErr)}) and where the records point now is ` +
                `unknown: ${move.pending.join(', ')}. The old server ${server.ip} stays write-fenced ` +
                `and the new server ${newIp} is kept; ${scaleCutoverNextStep(environment)}.`,
            );
          }
          if (move.state === 'partial') {
            flipped = true;
            saveScaledServers(ctx);
            throw new Error(
              `the DNS update failed part way (${errorFirstLine(dnsErr)}); ` +
                `still to point at ${newIp}: ${move.pending.join(', ')}`,
            );
          }
          // `moved`: the update reported an error, but every record reads back
          // on the new server. The flip landed; carry on.
          p.log.warn(
            `The DNS update reported an error (${errorFirstLine(dnsErr)}), but every record now points at ${newIp}.`,
          );
        }
        s.stop('DNS updated');
        markScaleCutoverStep({ environment }, 'dns');
        progress.push('dns');

        // Poll until public resolvers return the new IP (max 120s) so
        // Traefik's first HTTP-01 challenge sees it.
        s.start('Waiting for DNS propagation...');
        const dnsOk = await perfAsync('scale.waitForDNS', () =>
          waitForDNSPropagation(domain, newIp, 120_000),
        );
        s.stop(dnsOk ? 'DNS propagated' : 'DNS propagation timed out (proceeding anyway)');
      } else {
        progress.push('dns');
      }
      flipped = true;
      // The new server is the record from here: every later command reaches it.
      saveScaledServers(ctx);
      const pausedMs = Date.now() - cutover.fencedAt.getTime();
      ctx.writePauseMs = pausedMs;
      p.log.info(
        `writes paused from ${cutover.fencedAt.toISOString()} until DNS flip (${formatPause(pausedMs)})`,
      );

      // 12-15. Demote the old server, recreate, the first base on the new
      //        timeline, the backup cron, destroy the old server.
      await finishComposeCutover(ctx, {
        server,
        newIp,
        label,
        done: progress,
        pushBase: pushBaseBackupAfterPromote,
        onServing: () => primaryReady?.resolve({ ip: newIp, entry: server }),
      });
    } catch (scaleErr) {
      // DNS state unknown: the journal holds both servers for the resume.
      if (held) throw scaleErr;
      if (!flipped) {
        p.log.error(`Scale failed: ${scaleErr.message}`);
        // C19: put the old server back the way it served.
        if (cutover) {
          p.log.info(`Rolling ${label} back: it takes writes again...`);
          const back = await rollbackComposeCutover({
            environment,
            ip: server.ip,
            sshKeyPath,
            projectName,
            stopped: cutover.stopped,
            cronRemoved,
            backupConfig: envConfig.backup,
            domain: envConfig.domain,
          });
          if (!back.ok) {
            for (const problem of back.problems) p.log.error(problem);
          }
          // A fence the rollback could not lift keeps its marker for deploy.
          if (journaled) clearScaleCutoverJournal({ environment });
        }
        await deleteUnusedReplacement(
          provider,
          newServerId,
          newIp,
          'New server deleted. Old server is still running.',
        );
        throw scaleErr;
      }
      // Past the flip: nothing rolls back; the journal names what is left.
      throw new Error(
        `scale moved ${label}'s database to the new server ${newIp}, then failed: ` +
          `${errorFirstLine(scaleErr)}. The old server ${server.ip} (id ${server.id}) is kept, ` +
          `write-fenced. Still to run: ${remainingCutoverSteps(progress).join(', ')}; ` +
          `${scaleCutoverNextStep(environment)}.`,
      );
    }
  };

  const scaleStandbyArm = async (server) => {
    const s = spinner();
    const newServerId = await createReplacementServer(ctx, server, s);
    let newIp;
    let primary;
    try {
      newIp = await prepareReplacementServer(ctx, server, newServerId, s, {
        old: preflight.get(server),
      });
      // The primary it reseeds from: the new one once the primary arm serves,
      // else the live one.
      primary = primaryReady
        ? await primaryReady.promise
        : { ip: primaryEntry.ip, entry: primaryEntry };
      if (envConfig.backup) {
        // compose-backup.sh skips on a standby (its role file); the cron is there
        // for when a failover promotes this node.
        await setupComposeBackupCron(newIp, sshKeyPath, projectName, envConfig.backup, {
          domain: envConfig.domain,
        });
      }
    } catch (scaleErr) {
      p.log.error(`Scale of the standby failed: ${scaleErr.message}`);
      await deleteUnusedReplacement(
        provider,
        newServerId,
        newIp,
        'New standby server deleted. The old standby is still running.',
      );
      throw scaleErr;
    }
    server._replacement = replacementEntry(ctx, server, { newServerId, newIp });
    s.start(`Reseeding the new standby ${newIp} from the primary ${primary.ip}...`);
    const replication = await rejoinComposeStandby({
      environment,
      projectName,
      envConfig,
      primary,
      standby: { ip: newIp, entry: server },
      sshKeyPath,
      provider,
    });
    s.stop(
      replication === 'streaming'
        ? 'New standby streaming from the primary'
        : 'New standby not proven streaming',
    );
    if (replication !== 'streaming' && !primaryTarget) {
      // A standby-only scale must not trade a working standby for an unproven
      // one: keep the old standby, delete the new one, and point the tunnel
      // and replication back at the old standby.
      delete server._replacement;
      await deleteUnusedReplacement(
        provider,
        newServerId,
        newIp,
        'New standby server deleted. The old standby is kept.',
      );
      s.start(`Reseeding the old standby ${server.ip} from the primary ${primary.ip}...`);
      const back = await rejoinComposeStandby({
        environment,
        projectName,
        envConfig,
        primary,
        standby: { ip: server.ip, entry: server },
        sshKeyPath,
        provider,
      });
      s.stop(
        back === 'streaming'
          ? 'Old standby streaming from the primary again'
          : 'Old standby not proven streaming',
      );
      throw new Error(
        `the new standby ${newIp} could not be proven streaming, so it was deleted and the old ` +
          `standby ${server.ip} kept; ` +
          (back === 'streaming'
            ? 'it streams from the primary again. Rerun scale once the cause is fixed.'
            : `it is not proven streaming either, replication is degraded: run vibecarbon deploy ${environment} to rebuild it`),
      );
    }
    if (replication !== 'streaming') ctx.replicationDegraded = true;
    const stateEntry = scaledServerStateEntry(ctx, server);
    recordPendingServerState(environment, stateEntry);
    s.start(`Destroying old standby ${server.ip}...`);
    let deleteErr = null;
    try {
      await perfAsync('scale.destroyOldServer', () => provider.deleteServer(server.id));
      markPendingServerOldDeleted(environment, stateEntry.stack);
      s.stop(`Old standby destroyed: ${server.ip}`);
    } catch (err) {
      s.error(`Old standby not destroyed: ${server.ip}`);
      deleteErr = err;
    }
    // The new standby serves either way: config and Pulumi state name it.
    await renameReplacement(ctx, server._replacement);
    await syncScaledServerState(ctx, stateEntry);
    if (deleteErr) {
      throw new Error(
        `the new standby ${newIp} serves, but deleting ${describeOldServer(stateEntry.old)} failed: ` +
          `${errorFirstLine(deleteErr)}. It keeps billing and nothing tracks it any more: ` +
          `delete it in the ${ctx.Provider?.NAME ?? 'provider'} console.`,
      );
    }
  };

  const arms = [
    // A primary arm that fails anywhere releases the standby arm's wait.
    ...(primaryTarget
      ? [
          scalePrimaryArm(primaryTarget).catch((err) => {
            primaryReady?.reject(err);
            throw err;
          }),
        ]
      : []),
    ...(standbyTarget ? [scaleStandbyArm(standbyTarget)] : []),
  ];
  // allSettled: every arm finishes its own cleanup before the effect returns.
  const settled = ha
    ? await perfAsync('scale.ha.fan', () => Promise.allSettled(arms))
    : await Promise.allSettled(arms);
  const failure = settled.find((r) => r.status === 'rejected');

  // The primary moved and the standby was not replaced (a primary-only
  // scale, or a standby arm that stopped): the standby streamed from the old
  // primary. Reseed it from the new one.
  if (ha && primaryTarget?._replacement && !standbyTarget?._replacement) {
    const standbyEntry = resolvePair(envConfig, { env: environment })?.standby?.entry;
    if (standbyEntry?.ip) {
      // Never throws: an unproven reseed marks replication degraded and warns.
      const replication = await rejoinComposeStandby({
        environment,
        projectName,
        envConfig,
        primary: { ip: primaryTarget._replacement.ip, entry: primaryTarget },
        standby: { ip: standbyEntry.ip, entry: standbyEntry },
        sshKeyPath,
        provider,
      });
      if (replication !== 'streaming') ctx.replicationDegraded = true;
    }
  }

  if (failure) {
    // A server that took over is recorded even though the scale failed, so
    // every later command reaches the server that serves.
    if (targetServers.some((sv) => sv._replacement)) saveScaledServers(ctx);
    throw failure.reason;
  }
}

/**
 * Write the scaled servers into the CURRENT .vibecarbon.json, under the
 * config lock: a reseed's proof (ha.systemIdentifier), an unproven one
 * (replication: degraded) and the cutover journal were saved during the
 * scale, and the in-memory env config predates all of them. `extra` lands on
 * the env entry.
 */
function saveScaledServers(ctx, extra = {}) {
  const { environment, envConfig } = ctx;
  const servers = ctx.servers ?? ctx.targetServers;
  const byOldId = new Map(
    servers.filter((sv) => sv._replacement).map((sv) => [sv.id, sv._replacement]),
  );
  updateProjectConfig((fresh) => {
    const freshEnv = fresh.environments?.[environment] ?? envConfig;
    const updatedServers = (freshEnv.servers ?? servers).map((sv) => byOldId.get(sv.id) ?? sv);
    fresh.environments = fresh.environments ?? {};
    fresh.environments[environment] = preserveSafetyFields(fresh.environments[environment], {
      ...freshEnv,
      ...extra,
      servers: updatedServers,
    });
  });
}

/** compose/compose-ha `update-project-config` effect: persist the scaled
 *  server identities (+ unified serverType, when every server was scaled)
 *  into .vibecarbon.json. */
async function scaleUpdateComposeConfig(ctx) {
  const { servers, targetServers, newType } = ctx;
  const allScaled = servers.every((s) => !s.id || targetServers.some((t) => t.id === s.id));
  saveScaledServers(ctx, allScaled ? { serverType: newType } : {});
  for (const server of servers) delete server._replacement;
}

/** The outro's tail when this HA scale left replication degraded, else ''. */
function degradedOutroNote({ replicationDegraded, environment }) {
  return replicationDegraded
    ? `. Replication is degraded: run vibecarbon deploy ${environment} to resync the standby`
    : '';
}

/** compose/compose-ha `finish-outro` effect. */
async function scaleFinishComposeOutro(ctx) {
  const { currentType, newType, provider, projectName, environment, writePauseMs } = ctx;
  // Replacement servers are new droplets — re-file them into the dedicated
  // cloud project where the provider needs post-hoc assignment (DO).
  await runProjectAssignment(provider, { projectName, environment });
  const pause = Number.isFinite(writePauseMs)
    ? ` (writes paused ${formatPause(writePauseMs)})`
    : '';
  const degraded = degradedOutroNote(ctx);
  // The servers moved, but a stack still names a deleted one: the command
  // fails, and the deploy that repairs state is named (each problem was
  // logged where it happened).
  if (ctx.serverStateProblems?.length) {
    p.outro(
      `${c.warning('Scale complete, but Pulumi state still names the old server.')} ` +
        `${c.bold(currentType)} → ${c.bold(newType)}${pause}; ${serverStateRecovery(environment)}${degraded}`,
    );
    process.exitCode = 1;
    return;
  }
  p.outro(
    `${c.success('Scale complete!')} ${c.bold(currentType)} → ${c.bold(newType)}${pause}${degraded}`,
  );
}

/**
 * Where the apex and wildcard A records point, read back through the DNS
 * provider after an update that failed (or on a resume).
 *   - `old`: every record read, all on the old server alone (DNS never moved);
 *   - `moved`: every record on the new server alone;
 *   - `partial`: anything in between;
 *   - `unknown`: a record could not be read, or the failed update timed out
 *     (the provider may still apply it), where it would otherwise read `old`.
 * `pending` names each record not yet on the new IP.
 *
 * A record the failed update did write is judged by that write's response
 * (`dnsError.written`, from writeARecords), not by the list, which can lag it
 * for a moment: read as `old`, an apex that had moved would be rolled back
 * with the record left at the new server this rollback deletes. The resume's
 * re-read after its own re-point passes no `dnsError` on purpose: that read
 * looks for a late write from the stopped run, which only the list can show.
 *
 * @returns {Promise<{ state: 'old'|'moved'|'partial'|'unknown', pending: string[] }>}
 */
export async function readDnsMove(
  envConfig,
  apiToken,
  domain,
  { oldIp, newIp, dnsError = null },
  deps = {},
) {
  const names = [domain, `*.${domain}`];
  const dnsProvider = envConfig.dnsProvider || envConfig.dns?.provider;
  const zoneId = envConfig.dns?.zoneId;
  const unread = { state: 'unknown', pending: names.map((n) => `${n} (could not read it back)`) };
  if (!hasAutomatedDns(dnsProvider) || !zoneId) return unread;
  const token = resolveDnsToken(dnsProvider, {
    computeProviderId: providerIdFor(envConfig),
    computeToken: apiToken,
  });
  if (!token) return unread;
  let listed;
  try {
    const { getDnsProvider: load = getDnsProvider } = deps;
    const dns = await load(dnsProvider);
    listed = await Promise.all(names.map((n) => dns.readARecords(token, zoneId, n)));
  } catch {
    return unread;
  }
  const written = dnsError?.written ?? {};
  const targets = names.map((n, i) => {
    const ours = written[n] ?? [];
    return [...ours, ...otherARecords(listed[i], ours)].map((r) => r.value);
  });
  const pending = names.flatMap((n, i) =>
    targets[i].length === 1 && targets[i][0] === newIp
      ? []
      : [`${n} (now ${targets[i].join(', ') || 'no record'})`],
  );
  const allOld = targets.every((t) => t.length > 0 && t.every((ip) => ip === oldIp));
  const timedOut =
    !!dnsError &&
    (dnsError.timedOut === true ||
      /timed?[\s-]?out|timeout|ETIMEDOUT|ECONNRESET|aborted/i.test(String(dnsError.message ?? '')));
  if (allOld) return { state: timedOut ? 'unknown' : 'old', pending };
  return { state: pending.length === 0 ? 'moved' : 'partial', pending };
}

/**
 * Update DNS A records to point to the new server IP.
 */
async function updateDNS(envConfig, apiToken, domain, newIp) {
  const dnsProvider = envConfig.dnsProvider || envConfig.dns?.provider;
  const zoneId = envConfig.dns?.zoneId;

  if (hasAutomatedDns(dnsProvider) && zoneId) {
    // Same-token rule: native DNS reuses the compute token already in hand;
    // cross-cloud DNS (e.g. Cloudflare) resolves from its own env var.
    const token = resolveDnsToken(dnsProvider, {
      computeProviderId: providerIdFor(envConfig),
      computeToken: apiToken,
    });
    if (token) {
      const dns = await getDnsProvider(dnsProvider);
      await dns.upsertApexAndWildcard({ token, zoneId }, domain, newIp);
      p.log.info(`DNS updated via ${DNS_PROVIDERS[dnsProvider].name}: ${domain} → ${newIp}`);
      return;
    }
    p.log.warn(`Update DNS manually: ${domain} → ${newIp}`);
    return;
  }
  if (domain) {
    p.log.warn(`Update your DNS A record: ${domain} → ${newIp}`);
  }
}

// waitForDNSPropagation now lives in src/lib/dns-propagation.js (imported
// at the top of this file). The compose deploy path needs the same
// utility for the cold-deploy ACME race fix; extracting it lets both
// paths share the implementation.

// ============================================================================
// MAIN
// ============================================================================

// Tier → scale strategy. scaleCompose / scaleK8s are hoisted function
// declarations, so referencing them here at module scope is safe. Compose and
// compose-ha share one strategy (it branches on isHATier internally); likewise
// k8s / k8s-ha.
const SCALE_STRATEGIES = {
  compose: scaleCompose,
  'compose-ha': scaleCompose,
  k8s: scaleK8s,
  'k8s-ha': scaleK8s,
};

export async function run(args) {
  const { values, positional, handled } = parseFlagsOrExit(args, SPEC);
  if (handled) return;

  // Project guard runs before banner so an accidental `vibecarbon
  // scale` from a parent directory emits the canonical message.
  const projectConfig = assertInProjectDir();

  introCommand('scale');

  // A killed earlier deploy or scale leaves its host-side delta work dir (a
  // full image save) in the temp dir: clear those before this run sends one.
  sweepStaleDeltaDirs();

  const envs = projectConfig.environments || {};
  const deployedEnvs = Object.entries(envs)
    .filter(([, cfg]) => cfg.status === 'deployed')
    .map(([name]) => name);

  if (deployedEnvs.length === 0) {
    p.log.error('No deployed environments found. Run `vibecarbon deploy` first.');
    process.exit(1);
  }

  // Build a legacy-shaped `parsed` struct for the orchestration code below.
  // Worker-bound flags are gone in the new flag set — the prompt covers
  // them — so they're nulls here.
  const envSeed =
    /** @type {string|undefined} */ (positional.env) ||
    /** @type {string|null} */ (values.env) ||
    null;
  const parsed = {
    env: envSeed,
    type: /** @type {string|null} */ (values.type),
    yes: !!values.y,
    direct: !!values.direct,
    minWorkers: null,
    maxWorkers: null,
  };

  // TTY guard: env prompt fires if multi-deployed and no seed.
  requireTTYOrFlags({
    requirements: [
      {
        flag: 'env',
        description: 'name an environment to scale',
        satisfied: !!envSeed || deployedEnvs.length <= 1,
      },
    ],
  });

  // Select environment. Filters to deployed envs only — different from
  // selectEnvironment, which lists all envs regardless of status.
  let environment = parsed.env;
  if (!environment) {
    if (deployedEnvs.length === 1) {
      environment = deployedEnvs[0];
      p.log.info(`Using environment: ${c.bold(environment)}`);
    } else {
      environment = await p.select({
        message: 'Which environment to scale?',
        options: deployedEnvs.map((e) => ({ value: e, label: e })),
      });
      if (p.isCancel(environment)) {
        exitCancelled();
      }
    }
  }
  parsed.env = environment;

  const envConfig = envs[environment];
  if (!envConfig) {
    p.log.error(`Environment "${environment}" not found in .vibecarbon/state.json`);
    process.exit(1);
  }
  // Both strategies work in the recorded region; there is no default to guess.
  refuseOrContinue(() => assertRecordedRegion({ environment, envConfig }));
  // This environment's recorded versions, never the channel: only a deploy
  // takes new ones (src/lib/version-channel.js).
  useRecordedImageSet(envConfig, { note: (line) => p.log.info(line) });

  // `-type` is raw operator input — it bypasses every option list, so the
  // catalog filtering that keeps ARM out of the prompts does nothing for it.
  // Reject a non-amd64 SKU here, once, for both the compose and k8s strategies
  // (scaleCompose takes options.type verbatim; scaleK8s feeds parsed.type to
  // planK8sScaleChanges). vibecarbon is x86-64 only — see
  // src/lib/deploy/platform.js.
  try {
    providerFor(envConfig).assertAmd64ServerType(parsed.type, '-type');
  } catch (err) {
    p.log.error(err.message);
    process.exit(1);
  }

  // Dispatch to the tier's scale strategy. The 4th arg carries the parsed
  // flags plus the resolved `tier` so each strategy dispatches on tier /
  // isHATier(tier) instead of re-deriving deployMode+ha.
  const tier = resolveTier(envConfig);
  if (isHATier(tier)) {
    // A failover in flight may be mid-swap: a resize would act on roles that
    // are about to change (or reboot the standby mid-promote).
    refuseOrContinue(() => assertNoFailoverInFlight({ environment, envConfig, action: 'scale' }));
    // k8s-ha scale applies to both clusters, so a retired one refuses it all.
    if (tier === 'k8s-ha') {
      refuseOrContinue(() =>
        assertScaleNotRetired({
          environment,
          envConfig,
          targetIps: ['primary', 'standby']
            .map((role) => resolvePair(envConfig, { env: environment })?.[role]?.ip)
            .filter(Boolean),
        }),
      );
    }
  }

  await SCALE_STRATEGIES[tier](environment, envConfig, projectConfig, { ...parsed, tier });
}

// ============================================================================
// KUBERNETES SCALING
// ============================================================================

async function scaleK8s(environment, envConfig, projectConfig, parsed) {
  // Resolved once per flow — see providerFor() in lib/providers/index.js.
  const Provider = providerFor(envConfig);
  // Recorded by every deploy; run() refuses a record without it.
  const region = envConfig.region;

  // Pre-fetch live server types (non-blocking, uses saved credentials if available)
  {
    const token = resolveProviderToken(providerIdFor(envConfig));
    if (token) await Provider.fetchServerTypes(token);
  }

  // Per-role types are optional in the deploy. The orchestrator saves only
  // `serverType` (the unified default) to .vibecarbon.json — the master/
  // database/worker types only appear here after a previous `scale` set
  // them. Fall back to envConfig.serverType so we don't send the em-dash
  // placeholder to Pulumi: doing so triggered ~serverType against the
  // already-provisioned `cx23` master/database servers and Hetzner replied
  // 'server type — not found'. `Provider` was resolved once above.
  //
  // Every role the scripted plan does not resize keeps its persisted type,
  // which converge and the CA worker-pool re-patch reuse. Refuse an ARM one
  // here, before any prompt, with the same message `-type` gets: with no
  // scripted plan (no `-y`, or `-type` without `-y`) that is every role.
  // (`-type` itself already passed the guard in scale(); convergeClusterInfra
  // re-checks whichever roles a run leaves un-overridden.)
  const plan = planK8sScaleChanges(parsed, envConfig);
  let currentMasterType, currentDbType, currentWorkerType;
  try {
    ({
      masterType: currentMasterType,
      dbType: currentDbType,
      workerType: currentWorkerType,
    } = assertPersistedRoleTypes(Provider, envConfig, plan?.newValues));
  } catch (err) {
    p.log.error(err.message);
    process.exit(1);
  }
  // k8s-ha: the serving primary's own record, not the top level, which
  // describes the side that was primary at the first deploy.
  if (isHATier(parsed.tier)) {
    const primary = haStacksFrom(envConfig)?.primary;
    currentMasterType = primary?.masterServerType || currentMasterType;
    currentDbType = primary?.dbServerType || currentDbType;
    currentWorkerType = primary?.workerServerType || currentWorkerType;
  }

  // 3. Display current config
  const pad = 18;
  const configLines = [`${'Environment'.padEnd(pad)} ${c.bold(environment)}`];
  if (isHATier(parsed.tier) && envConfig.secondaryRegion) {
    configLines.push(`${'Primary region'.padEnd(pad)} ${c.bold(region)}`);
    configLines.push(
      `${'Standby region'.padEnd(pad)} ${c.bold(envConfig.secondaryRegion)}  ${c.dim('(scaled first, to the same types or its location equivalents)')}`,
    );
  } else {
    configLines.push(`${'Region'.padEnd(pad)} ${c.bold(region)}`);
  }
  configLines.push(
    `${'Master type'.padEnd(pad)} ${c.bold(currentMasterType)}`,
    `${'Database type'.padEnd(pad)} ${c.bold(currentDbType)}`,
    `${'Worker type'.padEnd(pad)} ${c.bold(currentWorkerType)}`,
  );
  p.note(configLines.join('\n'), 'Current Configuration');

  // 4. Select what to change
  // 5. Collect new values
  const newValues = {};
  const regionTypes = Provider.getServerTypesForRegion(region);
  const serverTypeOptions = buildSimpleTypeOptions(regionTypes, { filterSharedCpu: false });

  // Non-interactive plan (pure): `-yes -type` resizes every role; `-yes` +
  // bounds touches autoscaler bounds only. `null` means no scripted plan matched —
  // fall through to the interactive multiselect. See src/lib/scale-plan.js for
  // the branch rationale (in-place resize vs. master-replace guard, phase-8
  // bounds TODO). The user-facing logging stays here (side-effectful).
  let changes;
  if (plan) {
    changes = plan.changes;
    Object.assign(newValues, plan.newValues);
    if (changes.includes('masterType')) {
      p.log.info(
        `Scaling all node roles (master, database, worker) to ${c.bold(parsed.type)} ${c.dim(Provider.SCALE_REPLACES_WORKERS ? '(master and database resized in place, ~2 min downtime each)' : '(in-place resize, ~2 min downtime per node)')}`,
      );
    } else {
      p.log.info(
        `Updating cluster-autoscaler bounds: ${c.bold(
          `min=${newValues.minWorkers ?? envConfig.minWorkers ?? DEFAULT_WORKER_MIN}`,
        )} ${c.bold(`max=${newValues.maxWorkers ?? envConfig.maxWorkers ?? DEFAULT_WORKER_MAX}`)}`,
      );
    }
  } else {
    changes = await p.multiselect({
      message: 'What would you like to change?',
      options: [
        { value: 'workerType', label: 'Worker server type (replace)' },
        {
          value: 'masterType',
          label: 'Master server type (~2 min control-plane downtime)',
        },
        {
          value: 'dbType',
          label: 'Database server type (database restart: back up first)',
        },
      ],
      required: true,
    });
    if (p.isCancel(changes)) {
      exitCancelled();
    }

    for (const change of changes) {
      if (change === 'workerType') {
        const val = await p.select({
          message: 'New worker server type:',
          options: serverTypeOptions,
          initialValue: serverTypeOptions.find((t) => t.value === currentWorkerType)?.value,
        });
        if (p.isCancel(val)) {
          exitCancelled();
        }
        newValues.workerType = val;
      } else if (change === 'masterType') {
        p.log.warn('Changing master type will cause ~2 minutes of control-plane downtime.');
        const val = await p.select({
          message: 'New master server type:',
          options: serverTypeOptions,
          initialValue: serverTypeOptions.find((t) => t.value === currentMasterType)?.value,
        });
        if (p.isCancel(val)) {
          exitCancelled();
        }
        newValues.masterType = val;
      } else if (change === 'dbType') {
        p.log.warn('Changing the database server type restarts the database, so back up first.');
        const val = await p.select({
          message: 'New database server type:',
          options: serverTypeOptions,
          initialValue: serverTypeOptions.find((t) => t.value === currentDbType)?.value,
        });
        if (p.isCancel(val)) {
          exitCancelled();
        }
        newValues.dbType = val;
      }
    }
  }

  // Server type changes apply via Pulumi up → Hetzner in-place resize per
  // node (~2 min reboot each).
  const infraChanges = changes.filter(
    (c) => c === 'workerType' || c === 'masterType' || c === 'dbType',
  );
  if (
    Provider.SCALE_REPLACES_WORKERS &&
    changes.includes('workerType') &&
    newValues.workerType !== currentWorkerType
  ) {
    p.log.warn(workerReplacementNotice(Provider.NAME, newValues.workerType));
  }

  // isHATier(tier) is behavior-identical to `envConfig.ha?.enabled` for the k8s
  // tier; the `&& secondaryRegion` conjunct is kept because HA cluster fan-out
  // below also requires a configured standby region (registry predicate alone
  // is NOT equivalent here).
  const isHA = isHATier(parsed.tier) && envConfig.secondaryRegion;

  // The new types resize the cluster. With the live catalog loaded, refuse a
  // type its location does not sell before any Pulumi run (offline there is
  // nothing to check against). k8s-ha settles each side's types below.
  if (!isHA && Provider._locationTypes) {
    const asked = [newValues.masterType, newValues.dbType, newValues.workerType];
    refuseOrContinue(() => assertTypesInCatalog(Provider, environment, asked));
    const sold = Provider._locationTypes[region] ?? new Set();
    const unsold = asked.find((type) => type && !sold.has(type));
    if (unsold) {
      p.log.error(
        `the cluster's location ${region} does not sell ${unsold}, so the cluster cannot be scaled to it`,
      );
      p.log.info(`pick a type ${region} sells:\n  vibecarbon scale ${environment} -type <type>`);
      process.exit(1);
    }
  }
  const haRoles = resolveHaClusterRoles({
    environment,
    envConfig,
    region,
    secondaryRegion: envConfig.secondaryRegion,
    isHA,
  });
  // k8s-ha: each cluster's up declares its replication rule from the other
  // side's recorded database address (convergeClusterInfra reads it with
  // replicationPeerIpFor). A hand-edited one would stop the second converge
  // after the first side was already resized, so refuse it here, before the
  // token prompt and any up. No up runs without infra changes.
  if (isHA && infraChanges.length > 0) {
    const { replicationPeerIpFor } = await import('./lib/iac/program-inputs.js');
    const { primary, standby } = haRoles;
    try {
      for (const side of [primary, standby]) replicationPeerIpFor(envConfig, side.clusterEnv);
    } catch (err) {
      p.log.error(err.message);
      process.exit(1);
    }
  }
  p.note(`Current ${Provider.NAME} pricing: ${link(Provider.PRICING_URL)}`, 'Cost');

  // 6. Require API token if infra changes (server type swap) needed
  let apiToken = null;
  if (infraChanges.length > 0) {
    apiToken = await Provider.promptApiToken(projectConfig.projectName);
    if (!apiToken) {
      p.log.error('API token required for server type changes');
      process.exit(1);
    }
  }

  // k8s-ha: the primary takes the new types, the standby each one's
  // equivalent for its own location, settled before anything changes, as a
  // first deploy sizes it. The catalog is read with the token when no saved
  // one loaded it above. Keyed as newValues (masterType, dbType, workerType).
  let standbyValues = {};
  if (isHA && infraChanges.length > 0) {
    if (!Provider._locationTypes) await Provider.fetchServerTypes(apiToken);
    refuseOrContinue(() => {
      const standby = settleStandbyScaleTypes(Provider, {
        environment,
        primaryRegion: haRoles.primary.clusterRegion,
        standbyRegion: haRoles.standby.clusterRegion,
        types: { master: newValues.masterType, db: newValues.dbType, worker: newValues.workerType },
      });
      standbyValues = Object.fromEntries(
        Object.entries(standby).map(([role, type]) => [`${role}Type`, type]),
      );
    });
  }

  // Ensure operator IP is in the firewall allowlist before any SSH or k8s
  // API work. Skip when there's no apiToken (no infra changes and no SSH —
  // a no-op scale that just returns) since both paths below require token.
  // Firewall allowlist gate uses ha-vs-not only (no secondaryRegion
  // conjunct) — isHATier(tier) === `!!envConfig.ha?.enabled` for k8s.
  await requireOperatorIpAccess({
    projectConfig,
    environment,
    isHA: isHATier(parsed.tier),
    apiToken,
    yes: !!parsed.yes,
  });

  // 7+8. Apply changes — for HA environments, apply to both clusters
  const secondaryRegion = envConfig.secondaryRegion;

  // Everything from here on is the tier's scale EXECUTION (apply Pulumi +
  // cluster-autoscaler changes to every cluster → wait for the cluster(s) to
  // settle → persist sizing inputs → outro), expressed as a pure step-plan
  // (planScale) run against the SCALE_EFFECTS registry below. ctx carries
  // every value the effects need.
  const ctx = {
    environment,
    envConfig,
    projectConfig,
    region,
    secondaryRegion,
    isHA,
    changes,
    newValues,
    standbyValues,
    // currentWorkerType is still consumed by the CA re-patch below;
    // master/database current types are re-derived inside convergeClusterInfra
    // from envConfig, so they no longer need to ride in ctx.
    currentWorkerType,
    apiToken,
    infraChanges,
    Provider,
    rerunCommand: scaleRerunCommand(environment, parsed),
  };
  await runPlan(planScale(parsed.tier), ctx, SCALE_EFFECTS, 'scale');
}

/**
 * The command that runs this scale again, as the user gave it: what a
 * stopped resize's hint ends with (lib/iac/resize-stall.js). Without -type
 * it prompts again for the same choices.
 *
 * @param {string} environment
 * @param {{ type?: string|null, yes?: boolean }} parsed
 */
export function scaleRerunCommand(environment, parsed) {
  return [
    `vibecarbon scale ${environment}`,
    ...(parsed.type ? [`-type ${parsed.type}`] : []),
    ...(parsed.yes ? ['-y'] : []),
  ].join(' ');
}

/**
 * What a k8s scale says before it changes anything, on a provider whose scale
 * replaces workers (BaseProvider.SCALE_REPLACES_WORKERS).
 * @param {string} providerName
 * @param {string} type the new worker type
 */
export function workerReplacementNotice(providerName, type) {
  return (
    `On ${providerName}, scale replaces each worker with a new server on ${type} instead of ` +
    `resizing it: ${providerName} cannot resize a server whose host has no room for the new size, ` +
    'and a new server lands on a host that has room. A worker holds no data. Each one is drained ' +
    "first, so its pods move to the cluster's other servers (with one worker, the master), and " +
    'any that do not fit there wait until the new worker has joined.'
  );
}

/**
 * The address of the k3s server of the cluster playing `role`: the k8s-ha
 * side's master, else the single cluster's.
 * @param {object} envConfig
 * @param {string} environment
 * @param {boolean|string} isHA
 * @param {'primary'|'standby'} role
 */
function clusterMasterIp(envConfig, environment, isHA, role) {
  return isHA
    ? resolvePair(envConfig, { env: environment })?.[role]?.ip
    : resolvePrimary(envConfig, { env: environment })?.ip;
}

/** One short call over ssh: a node read, a cordon, a stop, a delete. */
const RETIRE_QUICK_MS = 30_000;
/** kubectl drain bounds itself at 300 s (drainArgv); this bounds its ssh call. */
const RETIRE_DRAIN_MS = 360_000;

/** Why a retire step failed, and what to do, by step (retireReplacedWorkers). */
const RETIRE_STEPS = {
  read: { what: 'read the worker %s from the cluster' },
  cordon: { what: 'cordon the worker %s' },
  drain: {
    what: 'drain the worker %s',
    hint:
      "its pods need room on the cluster's other servers while it is replaced, and the app keeps " +
      'one pod running throughout. see what is waiting from `vibecarbon shell` with ' +
      '`kubectl get pods -A -o wide`, then run the same scale again:',
  },
  stop: {
    what: 'stop k3s on the worker %s',
    hint:
      'a worker whose k3s still runs registers its node again, and the new server cannot join ' +
      'under that name. check that this machine reaches it over SSH, then run the same scale again:',
  },
  delete: { what: 'delete the node %s' },
};

/**
 * Take each worker the up is about to replace out of its cluster, by node
 * name: cordon every one, drain each, stop its k3s agent, forget its host
 * key, then delete its Node. The new server registers under the same name,
 * which k3s refuses while a Node of that name exists, and a running agent
 * would register its Node again. A Node already gone was retired by an
 * earlier run. A NotReady one has no kubelet to drain or stop, and its pods
 * go with its Node. Any failure stops the scale before a server is deleted,
 * and one before the Node deletes uncordons what it cordoned.
 *
 * @param {string[]} names node names (each worker's server name)
 * @param {{ masterIp: string, sshKeyPath: string, rerunCommand: string, deps?: {
 *   kubectl?: (argv: string[], opts?: { timeout?: number }) => Promise<string>,
 *   ssh?: (ip: string, argv: string[]) => Promise<string>,
 * } }} opts deps: test seams for the kubectl on the master and the ssh to a worker
 */
export async function retireReplacedWorkers(
  names,
  { masterIp, sshKeyPath, rerunCommand, deps = {} },
) {
  const kubectl =
    deps.kubectl ??
    ((argv, opts) =>
      sshKubectl(masterIp, sshKeyPath, argv, { timeout: RETIRE_QUICK_MS, input: '', ...opts }));
  const ssh =
    deps.ssh ??
    ((ip, argv) => sshRun(ip, sshKeyPath, argv, { timeout: RETIRE_QUICK_MS, input: '' }));
  const s = spinner();
  s.start(`Taking ${names.join(', ')} out of the cluster before the new servers replace them`);
  /** @type {string[]} */
  const cordoned = [];
  let step = 'read';
  let at = names[0];
  try {
    /** @type {Array<{ name: string, ready: boolean, ip: string | undefined }>} */
    const nodes = [];
    for (const name of names) {
      at = name;
      const out = await kubectl(['get', 'node', name, '--ignore-not-found', '-o', 'json']);
      if (!String(out ?? '').trim()) continue;
      const { status } = JSON.parse(out);
      nodes.push({
        name,
        ready: (status?.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True'),
        ip: (status?.addresses ?? []).find((a) => a.type === 'ExternalIP')?.address,
      });
    }
    const live = nodes.filter((n) => n.ready);
    // Every one first, so a drained worker's pods never land on the next.
    step = 'cordon';
    for (const { name } of live) {
      at = name;
      await kubectl(cordonArgv(name));
      cordoned.push(name);
    }
    step = 'drain';
    for (const { name } of live) {
      at = name;
      s.message(`Draining ${name}`);
      await kubectl(drainArgv(name), { timeout: RETIRE_DRAIN_MS });
    }
    step = 'stop';
    for (const { name, ip } of live) {
      at = name;
      if (!ip) throw new Error('its node reports no public address');
      await ssh(ip, ['systemctl', 'stop', 'k3s-agent']);
    }
    step = 'delete';
    for (const { name, ip } of nodes) {
      at = name;
      // The old address may come back on another server of this environment.
      if (ip) forgetHostKey(knownHostsPathForKey(sshKeyPath), ip);
      await kubectl(['delete', 'node', name, '--ignore-not-found']);
    }
  } catch (err) {
    s.error(`Could not take ${at} out of the cluster`);
    // This machine's address changed: no ssh gets through, and its own error says why.
    if (err?.code === 'OPERATOR_IP_CHANGED') throw err;
    const undo = step !== 'delete' && cordoned.length > 0;
    if (undo) for (const name of cordoned) await kubectl(uncordonArgv(name)).catch(() => {});
    const { what, hint } = RETIRE_STEPS[step];
    const out = /** @type {Error & { logLines: string[], hint: string }} */ (
      new Error(
        `Could not ${what.replace('%s', at)} (${errorReason(err)}), so scale stopped before ` +
          `deleting any server.${undo ? ' The workers it had cordoned are uncordoned again.' : ''}`,
      )
    );
    out.logLines = [out.message];
    out.hint = `${hint ?? 'run the same scale again, which picks up where this one stopped:'}\n  ${rerunCommand}`;
    throw out;
  }
  s.stop(`${names.join(', ')} out of the cluster`);
}

/**
 * Resolve the ACTING primary/standby cluster identities for a k8s/k8s-ha
 * scale run from the persisted role↔stack mapping (Task 6/7:
 * `envConfig.ha.{primary,standby}.stack` — stacks are cluster IDENTITIES
 * named at birth, roles flip at failover). Falls back to the stack-birth
 * defaults `${environment}-primary` / `${environment}-standby` for a
 * pre-Task-7 (or first-ever) env that has no `.stack` persisted yet — same
 * `??` fallback shape as `haK8sProvisionClusters` in
 * lib/deploy/effects/k8s-ha.js.
 *
 * Each returned entry carries an explicit `role` so callers key gating
 * behavior (e.g. "skip the standby's app-tier pod-Ready wait") off the ROLE
 * directly, instead of re-deriving it by sniffing the resolved `clusterEnv`
 * string — after a failover the acting standby's stack can literally be
 * named `${environment}-primary` (or vice versa), so a suffix check would
 * misidentify it.
 *
 * @param {{ environment: string, envConfig: object, region: string, secondaryRegion?: string, isHA: boolean|string }} args
 * @returns {{ primary: { clusterEnv: string, clusterRegion: string, role: 'primary' }, standby?: { clusterEnv: string, clusterRegion: string, role: 'standby' } }}
 */
function resolveHaClusterRoles({ environment, envConfig, region, secondaryRegion, isHA }) {
  if (!isHA) {
    return { primary: { clusterEnv: environment, clusterRegion: region, role: 'primary' } };
  }
  const pair = resolvePair(envConfig, { env: environment });
  return {
    primary: {
      clusterEnv: pair?.primary?.stack ?? `${environment}-primary`,
      clusterRegion: pair?.primary?.region ?? region,
      role: 'primary',
    },
    standby: {
      clusterEnv: pair?.standby?.stack ?? `${environment}-standby`,
      clusterRegion: pair?.standby?.region ?? secondaryRegion,
      role: 'standby',
    },
  };
}

/**
 * Re-patch a carbon-autoscaler Secret's `config.json` for scale: set
 * `nodeGroups['worker-pool']`'s `maxSize` and, when it changes, `serverType`;
 * every other field is untouched. Pure, so testable; `scaleApplyK8sChanges`
 * does the kubectl I/O.
 *
 * `maxSize = Math.max(0, newMax - newMin)` must match
 * `renderCarbonAutoscalerConfig`'s headroom arithmetic exactly. Throws when
 * worker-pool is missing (a hand-edited Secret) rather than apply nothing.
 *
 * @param {string} configJson  Current `config.json` Secret value (parseable JSON).
 * @param {{newMin: number, newMax: number, newType?: string}} bounds
 * @returns {string} JSON.stringify'd (2-space indent) mutated config
 */
export function applyCaBoundsToConfig(configJson, { newMin, newMax, newType }) {
  const config = JSON.parse(configJson);
  const group = config?.nodeGroups?.['worker-pool'];
  if (!group) {
    throw new Error(
      "applyCaBoundsToConfig: carbon-autoscaler-config Secret has no nodeGroups['worker-pool'] " +
        '(the only pool this repo provisions), was the Secret hand-edited?',
    );
  }
  group.maxSize = Math.max(0, newMax - newMin);
  if (newType !== undefined && newType !== group.serverType) {
    group.serverType = newType;
  }
  return JSON.stringify(config, null, 2);
}

/** kubectl argv through one cluster's operator-side kubeconfig. */
const kubectlArgv = (kubeconfigPath, args) => ['kubectl', '--kubeconfig', kubeconfigPath, ...args];

/**
 * Poll the cluster's /healthz until the API server answers (5 min budget).
 * Shared by the autoscaler re-patch and the post-resize Ready wait.
 *
 * @param {string} kubeconfigPath
 * @param {string} label
 */
async function waitForApiServer(kubeconfigPath, label) {
  // Wait for the API server to be reachable BEFORE running any kubectl
  // commands. RCA from k8s scale failure 2026-05-07 (e2e run
  // bt5zvlw7n): Pulumi's upStack returns when the Hetzner VM is back up
  // and k3s reports ready inside the master, but the floating IP that
  // kubeconfig points at re-attaches asynchronously — there's a 30-90s
  // window where `kubectl --kubeconfig ...` returns
  // `ServiceUnavailable: the server is currently unable to handle the
  // request`. The next call (`kubectl rollout status` for hcloud-csi-node)
  // exits in <1s with that error, then `kubectl wait --for=Ready pods`
  // does the same, and scale fails for what looks like "pods didn't
  // settle" but is actually "API server wasn't reachable yet". Poll
  // `--raw=/healthz` until we see ok before continuing — k3s's healthz
  // returns "ok" only when the apiserver + scheduler + controller-manager
  // are all alive, so a single success here means the cluster control
  // plane has truly stabilized post-resize.
  const apiSpinner = spinner();
  apiSpinner.start(`Waiting for API server to be reachable (${label})`);
  const API_READY_BUDGET_MS = 300_000;
  // Fixed 5s interval (backoffFactor: 1) under a 300s budget — the probe
  // throws while the floating IP is re-attaching (runCommand rejects on
  // nonzero exit when silent), and pollUntil retries a throwing probe.
  // Timeout still throws (preserving the old fail-fast); we re-wrap so the
  // operator-facing message and last-error detail are unchanged.
  try {
    await pollUntil(
      () => {
        runCommand(kubectlArgv(kubeconfigPath, ['get', '--raw=/healthz']), {
          silent: true,
          timeout: 10_000,
        });
        return true;
      },
      {
        budgetMs: API_READY_BUDGET_MS,
        initialDelayMs: 5000,
        backoffFactor: 1,
        description: 'k8s API healthy after resize',
      },
    );
    apiSpinner.stop(`API server reachable (${label})`);
  } catch (err) {
    apiSpinner.stop(`API server (${label}) not reachable within 5 min`);
    const cause = err.cause;
    const lastApiErr = cause
      ? cause.message?.split('\n')[0]?.slice(0, 120) || String(cause).slice(0, 120)
      : '';
    throw new Error(
      `Kube API server for ${label} never returned /healthz=ok within 5 min after Pulumi resize. ` +
        `Last error: ${lastApiErr}`,
    );
  }
}

/**
 * Re-patch one cluster's carbon-autoscaler-config Secret (`config.json`'s
 * worker-pool bounds and server type) after a scale changed them. Waits for
 * the cluster's API server first (waitForApiServer): a type change reboots the
 * master, and the reads below would otherwise fail while it is down. A failure
 * after that is a warning, not an abort: the servers are already resized and
 * the scale still has to record them. The warning names the deploy that writes
 * the settings again (the k3s-apply gate keys on them). `caEnv` is the
 * provider's `k8sAutoscalerEnv()`, read once before the scale changed
 * anything (scaleApplyK8sChanges): the Secret is written with those keys, as
 * deploy writes it, since an apply that left one out would remove it
 * (secret-apply.js).
 */
async function repatchClusterAutoscaler({
  caEnv,
  clusterEnv,
  label,
  newMin,
  newMax,
  newType,
  environment,
  workerTypeChanged,
}) {
  const kubeconfigPath = localKubeconfigPath(process.cwd(), clusterEnv);
  if (!existsSync(kubeconfigPath)) {
    p.log.warn(`kubeconfig missing at ${kubeconfigPath} (${label}); skipping CA re-patch`);
    return;
  }
  await waitForApiServer(kubeconfigPath, label);
  // Re-patch the carbon-autoscaler-config Secret's config.json in
  // place: read both keys (config.json + token) off the live Secret,
  // mutate ONLY the worker-pool node group's maxSize/serverType via
  // the pure applyCaBoundsToConfig helper, and re-apply via the same
  // stdin `kubectl apply -f -` pattern applyK3sManifests uses to
  // create this Secret (src/lib/deploy/k8s/k3s.js) — secrets never
  // touch argv. A rollout restart repoints both CA containers at the
  // fresh mount; the sidecar also hot-reloads on its own
  // mtime-watched Refresh, but the restart keeps `scale`'s completion
  // deterministic instead of polling for the sidecar to notice.
  const caSpinner = spinner();
  caSpinner.start(`Re-patching cluster-autoscaler config (${label})`);
  try {
    // .data values in a kubectl-returned Secret are ALWAYS base64: decode
    // both keys before treating them as plain text/JSON. runCommand returns
    // the captured stdout string when `silent: true`.
    const readSecretKey = (key) =>
      runCommand(
        kubectlArgv(kubeconfigPath, [
          '-n',
          'kube-system',
          'get',
          'secret',
          'carbon-autoscaler-config',
          '-o',
          `jsonpath={.data.${key}}`,
        ]),
        { silent: true, secret: true },
      );
    const configB64Raw = readSecretKey('config\\.json');
    const tokenB64Raw = readSecretKey('token');
    const configJson = Buffer.from(
      typeof configB64Raw === 'string' ? configB64Raw.trim() : '',
      'base64',
    ).toString('utf8');
    const token = Buffer.from(
      typeof tokenB64Raw === 'string' ? tokenB64Raw.trim() : '',
      'base64',
    ).toString('utf8');
    const mutatedConfigJson = applyCaBoundsToConfig(configJson, { newMin, newMax, newType });
    // The Secret applyK3sManifests writes, piped via stdin so neither the
    // token nor the JSON reaches argv, and applied server-side as deploy
    // does (applySecrets), so neither lands in a last-applied annotation.
    const caSecretYaml = carbonAutoscalerSecretYaml({
      token,
      configJson: mutatedConfigJson,
      env: caEnv,
    });
    runCommand(kubectlArgv(kubeconfigPath, [...SECRET_APPLY_ARGV]), {
      silent: true,
      input: caSecretYaml,
    });
    runCommand(
      kubectlArgv(kubeconfigPath, [
        '-n',
        'kube-system',
        'rollout',
        'restart',
        'deploy/cluster-autoscaler',
      ]),
      { silent: true },
    );
    const maxSize = Math.max(0, newMax - newMin);
    caSpinner.stop(`cluster-autoscaler re-patched (${label}): worker-pool 0:${maxSize}:${newType}`);
    if (workerTypeChanged) {
      p.log.warn(
        `CA-spawned workers (if any) are still on the old type. ` +
          `Drain them with kubectl drain so CA respawns at the new type.`,
      );
    }
  } catch (err) {
    caSpinner.stop(`CA re-patch failed (${label})`);
    p.log.warn(
      `Could not update the cluster autoscaler's worker settings (${label}): ${
        err.message?.split('\n')[0] || err
      }. It still makes new workers with the old ones. Run \`vibecarbon deploy ${environment}\` to write them again.`,
    );
  }
}

/**
 * k8s/k8s-ha `apply-scale-changes` effect: apply server-type changes via
 * Pulumi (in-place resize per node, ~2 min reboot) to one cluster: the single
 * cluster, or the k8s-ha side `side` names (the plan resizes the standby,
 * waits for it to stream again, then resizes the primary). Gated by the
 * master-replace defense (refuses to proceed if the Pulumi preview would
 * replace the master node) and followed by that cluster's cluster-autoscaler
 * config re-patch when worker type/bounds changed.
 *
 * One cohesive, per-cluster routine (Pulumi program build → k3sToken probe →
 * preview + master-replace guard → upStack → CA re-patch), the same for
 * every cluster.
 *
 * @param {object} ctx
 * @param {{ side?: 'primary'|'standby' }} [args]
 */
async function scaleApplyK8sChanges(ctx, { side = 'primary' } = {}) {
  const {
    environment,
    envConfig,
    projectConfig,
    region,
    secondaryRegion,
    isHA,
    changes,
    newValues,
    // Only currentWorkerType is still read here (CA re-patch). The converge
    // seam re-derives master/database current types from envConfig.
    currentWorkerType,
    apiToken,
    infraChanges,
    Provider,
    rerunCommand,
  } = ctx;

  // The keys the autoscaler's Secret carries for this provider, read before
  // anything changes. One it cannot read (Scaleway without
  // SCALEWAY_DEFAULT_PROJECT_ID) refuses the scale here, as it refuses a
  // deploy: found at the re-patch instead, the servers would already be
  // resized and the scale would record bounds the autoscaler never got.
  let caEnv;
  try {
    caEnv = Provider.k8sAutoscalerEnv();
  } catch (err) {
    p.log.error(err.message);
    process.exit(1);
  }

  /** @type {Array<{clusterEnv: string, label: string, newMin: number, newMax: number, newType: string}>} */
  const caRepatches = [];

  async function applyScaleChanges({
    role,
    clusterEnv,
    clusterRegion,
    label,
    overrides,
    caBounds,
  }) {
    // Apply server type changes to this cluster via the hardened, reusable
    // converge seam (src/lib/iac/converge-cluster.js) — the SAME Pulumi path
    // the pilot-light failover uses to bring a standby's workers 0→N. The seam
    // owns the danger zone (HA shared-key re-resolve, s3Config reconstruction,
    // k3sToken probe/replay, master-replace preview guard, upStack) and THROWS
    // on any fatal condition instead of calling process.exit — callers own exit
    // behavior. We reproduce scale's exact prior UX here: a thrown abort
    // carries `logLines` (the p.log.error sequence the block used to emit
    // inline); replay each line, then process.exit(1).
    if (infraChanges.length > 0) {
      try {
        const { outputs } = await convergeClusterInfra({
          projectConfig,
          envConfig,
          Provider,
          apiToken,
          clusterEnv,
          clusterRegion,
          environment,
          isHA,
          // overrides fills buildProgramConfig's `newValues` slot. Callers
          // pass `newValues` verbatim for the primary/single invocation, and
          // `{ ...newValues, minWorkers: 0, maxWorkers: 0 }` for the standby
          // invocation — a scale must never re-warm the pilot-light cluster.
          overrides,
          // s3Creds null → the module owns the prompt, so scale's observable
          // prompt order/count is byte-identical (prompt fires inside the
          // converge sequence, once per applyScaleChanges call — HA prompts
          // twice, exactly as before this extraction).
          s3Creds: null,
          label,
          // A resize the provider leaves powered off on its old plan stops
          // the up, with this command as the way back (resize-stall.js); the
          // side says whether the app is on the stalled cluster.
          rerunCommand,
          side: role,
          // The workers the preview replaces leave the cluster before the up
          // deletes their servers (BaseProvider.SCALE_REPLACES_WORKERS).
          retireWorkers: Provider.SCALE_REPLACES_WORKERS
            ? (names) =>
                retireReplacedWorkers(names, {
                  masterIp: clusterMasterIp(envConfig, environment, isHA, role),
                  sshKeyPath: sshKeyPathFor(environment),
                  rerunCommand,
                })
            : null,
        });
        // The workers as this up left them, for the join wait
        // (scaleVerifyK8sReady) and the record (scaleUpdateK8sConfig).
        ctx.convergedWorkers = {
          ...ctx.convergedWorkers,
          [role]: { workerIps: outputs?.workerIps ?? [], k3sToken: outputs?.k3sToken },
        };
        // The database node as this up left it: a resize that replaced it
        // gave it a new address, which the record takes only when the scale
        // saves that side (scaleUpdateK8sConfig). The k8s-ha tunnel rebuild and its
        // firewall re-open run before that and read it from here
        // (scaleReestablishHaTunnel).
        ctx.convergedDb = {
          ...ctx.convergedDb,
          [role]: { dbIp: outputs?.dbIp, dbPrivateIp: outputs?.dbPrivateIp },
        };
      } catch (err) {
        const lines = Array.isArray(err.logLines) ? err.logLines : [err.message];
        for (const line of lines) p.log.error(line);
        if (typeof err.hint === 'string') p.log.info(err.hint);
        process.exit(1);
      }
    }

    // Phase 8: re-patch the carbon-autoscaler-config Secret's `config.json`
    // whenever bounds or worker type changed. `nodeGroups['worker-pool']`
    // carries `maxSize` (the CA headroom above the Pulumi-static floor) and
    // `serverType` (what CA spawns for new nodes) — bumping the type without
    // re-patching this Secret leaves CA spawning the OLD type for any new
    // nodes. Bumping bounds without a type change still requires a re-patch.
    // See `applyCaBoundsToConfig` (above) for the pure mutate step.
    //
    // When --type is passed alongside bounds (or vs Pulumi already
    // resized workers), CA-spawned workers should also be drained so CA
    // re-spawns them at the new type. That drain step is deferred to a
    // follow-up — for now we surface a 1-line warning.
    //
    // Recorded here and done in repatchClusterAutoscaler once the cluster is
    // resized and its API server answers: a type change reboots the
    // master, and reading the Secret right after the up raced that reboot
    // (3 of 8 k8s scales in the 2026-11-13 matrix lost it, and CA kept
    // spawning the old type).
    const needsCaRepatch = changes.includes('workerType') || changes.includes('workerBounds');
    if (needsCaRepatch) {
      // The pilot-light standby is a special case: Pulumi's static worker
      // floor stays 0/0 (see `overrides` above), but the cluster-autoscaler
      // config's `maxSize` must keep the DORMANT bounds a failover relies on
      // — deploy renders the standby's CA with min=caBoundsMin (the primary's
      // floor) and max=the primary's max, so a failover only flips CA's
      // replica count 0→1 and NEVER re-renders its config. Rendering the
      // standby CA from its 0/0 overrides would destroy those bounds.
      // `caBounds` carries the dormant floor/max explicitly for the
      // standby invocation; primary/single keep deriving from
      // overrides→envConfig.
      const newMin = caBounds
        ? caBounds.min
        : (overrides.minWorkers ?? envConfig.minWorkers ?? DEFAULT_WORKER_MIN);
      const newMax = caBounds
        ? caBounds.max
        : (overrides.maxWorkers ?? envConfig.maxWorkers ?? DEFAULT_WORKER_MAX);
      const newType = overrides.workerType ?? currentWorkerType;
      caRepatches.push({ clusterEnv, label, newMin, newMax, newType });
    }
  }

  // Resolve the ACTING cluster identities from the persisted role↔stack
  // mapping — after a failover, roles are swapped and a scale must target
  // whichever physical stack is CURRENTLY playing each role, not the
  // stack-birth `${environment}-primary`/`-standby` names.
  const haRoles = resolveHaClusterRoles({ environment, envConfig, region, secondaryRegion, isHA });

  // k8s-ha: each cluster keeps its OWN recorded types for every role this
  // scale does not change. The top-level types describe the side that was
  // primary at the first deploy; the two sides may run different types (the
  // standby's location may not sell the primary's), and a failover swaps
  // them. Seeding each cluster's overrides from its own record keeps Pulumi
  // from resizing an unchanged role to a type its location does not sell,
  // and the CA re-patch on that cluster's own worker type. The side's new
  // types win: the primary's are the new values, the standby's the ones
  // scaleK8s settled for its location (ctx.standbyValues). Plain k8s keeps
  // the new values alone.
  const records = isHA ? haStacksFrom(envConfig) : null;
  const ownTypes = (record, values) => {
    const recorded = {
      masterType: record?.masterServerType,
      dbType: record?.dbServerType,
      workerType: record?.workerServerType,
    };
    return Object.fromEntries(
      Object.entries(recorded).filter(([key, type]) => type && values[key] == null),
    );
  };

  if (side === 'primary') {
    // The primary (or single) cluster keeps envConfig's persisted sizing.
    await applyScaleChanges({
      role: 'primary',
      clusterEnv: haRoles.primary.clusterEnv,
      clusterRegion: haRoles.primary.clusterRegion,
      label: isHA ? `primary: ${haRoles.primary.clusterRegion}` : haRoles.primary.clusterRegion,
      overrides: isHA ? { ...ownTypes(records?.primary, newValues), ...newValues } : newValues,
    });
  } else if (isHA) {
    // The standby: Pulumi's static worker floor forced to 0/0 (the
    // pilot-light standby must never be re-warmed by a routine scale; only
    // `failover` converges it 0→N). The carbon-autoscaler config Secret's
    // node-group bounds, however, keep the DORMANT bounds a failover relies
    // on: min = the primary's floor (matching deploy's caBoundsMin =
    // minWorkers ?? 1), max = the scale's effective primary max. Rendering it
    // from 0/0 would delete those bounds and a failover (which only scales CA
    // 0→1) could never spawn workers.
    const standbyValues = ctx.standbyValues ?? {};
    p.log.step(`Resizing the standby cluster first (${haRoles.standby.clusterRegion})...`);
    await applyScaleChanges({
      role: 'standby',
      clusterEnv: haRoles.standby.clusterEnv,
      clusterRegion: haRoles.standby.clusterRegion,
      label: `standby: ${haRoles.standby.clusterRegion}`,
      overrides: {
        ...ownTypes(records?.standby, standbyValues),
        ...standbyValues,
        minWorkers: 0,
        maxWorkers: 0,
      },
      caBounds: {
        min: newValues.minWorkers ?? envConfig.minWorkers ?? 1,
        max: newValues.maxWorkers ?? envConfig.maxWorkers ?? DEFAULT_WORKER_MAX,
      },
    });
  }

  // Each re-patch first waits for its cluster's API server: a type change
  // reboots the master.
  for (const repatch of caRepatches) {
    await repatchClusterAutoscaler({
      ...repatch,
      caEnv,
      environment,
      workerTypeChanged: changes.includes('workerType'),
    });
  }
}

/**
 * k8s-ha `re-establish-ha-tunnel` effect (item I-1): a database-node resize
 * reboots away the host `wg0`, and the hostNetwork repl-gateway crash-loops,
 * so the pods-Ready wait would time out. Recreate wg0 (and its boot unit) and
 * bounce the gateway on both clusters before that wait, after each side's
 * resize. Then open UDP 51821 on both firewalls for the tunnel's addresses
 * (openReplicationFirewallForPeers); the converge's outputs (ctx.convergedDb)
 * win over the record, so a replaced db node's new address gets the rule.
 *
 * A no-op unless the DATABASE node type changed: other resizes leave wg0
 * healthy. Best-effort: a failure warns (`vibecarbon deploy` restores it).
 */
async function scaleReestablishHaTunnel(ctx) {
  const { environment, envConfig, projectConfig, isHA, infraChanges } = ctx;
  if (!isHA) return; // single-cluster k8s has no replication tunnel
  if (!infraChanges?.includes('dbType')) {
    // Master/worker-only resize: the database node (owner of wg0) never
    // rebooted, so the tunnel is intact — leave the healthy wg0 alone.
    p.log.info(
      'Database node type unchanged, skipping WireGuard tunnel re-establish (wg0 not disrupted).',
    );
    return;
  }

  const { identifyServers } = await import('./failover.js');
  const { reestablishReplicationTransport } = await import('./lib/deploy/k8s/index.js');
  const servers = identifyServers(environment, envConfig, projectConfig);
  // Each database node as this scale's up left it, else as recorded.
  const dbOf = (role) => ({
    dbIp: ctx.convergedDb?.[role]?.dbIp || servers?.[role]?.dbIp,
    dbPrivateIp: ctx.convergedDb?.[role]?.dbPrivateIp || servers?.[role]?.dbPrivateIp,
  });
  const primaryDb = dbOf('primary');
  const standbyDb = dbOf('standby');
  if (!servers || !primaryDb.dbIp || !standbyDb.dbIp) {
    p.log.warn(
      'Could not resolve HA database node IPs from config, skipping post-resize WireGuard ' +
        're-establish. If replication is down, run `vibecarbon deploy` to restore it.',
    );
    return;
  }
  // The gateway restart below runs kubectl on each master, and the resize may
  // still be rebooting one: wait for both API servers first, as the autoscaler
  // re-patch does (that one lost this race in the 2026-11-13 matrix).
  const haRoles = resolveHaClusterRoles({
    environment,
    envConfig,
    region: ctx.region,
    secondaryRegion: ctx.secondaryRegion,
    isHA,
  });
  let apiServersAnswer = true;
  try {
    for (const [role, side] of [
      ['primary', haRoles.primary],
      ['standby', haRoles.standby],
    ]) {
      const kubeconfigPath = localKubeconfigPath(process.cwd(), side.clusterEnv);
      if (existsSync(kubeconfigPath)) {
        await waitForApiServer(kubeconfigPath, `${role}: ${side.clusterRegion}`);
      }
    }
  } catch (err) {
    apiServersAnswer = false;
    p.log.warn(
      `Could not re-establish the replication tunnel after resize: ${err.message?.split('\n')[0] || err}. ` +
        'Run `vibecarbon deploy` to fully restore replication.',
    );
  }
  if (apiServersAnswer) {
    const sshKeyPath = sshKeyPathFor(environment);
    const s = spinner();
    s.start('Re-establishing WireGuard replication tunnel after database-node resize');
    try {
      await reestablishReplicationTransport({
        primaryIp: servers.primary.ip,
        standbyIp: servers.standby.ip,
        primaryDbIp: primaryDb.dbIp,
        standbyDbIp: standbyDb.dbIp,
        primaryDbPrivateIp: primaryDb.dbPrivateIp,
        standbyDbPrivateIp: standbyDb.dbPrivateIp,
        sshKeyPath,
      });
      s.stop('WireGuard tunnel re-established (wg0 recreated, repl-gateway restarted)');
    } catch (err) {
      s.error('WireGuard tunnel re-establish failed, continuing to readiness wait');
      p.log.warn(
        `Could not re-establish the replication tunnel after resize: ${err.message?.split('\n')[0] || err}. ` +
          'Run `vibecarbon deploy` to fully restore replication.',
      );
    }
  }
  // Each cluster's firewall admits the other's database node as it is now.
  // The opener warns per cluster and never throws; building the provider can.
  try {
    const { openReplicationFirewallForPeers } = await import('./lib/deploy/effects/k8s-ha.js');
    await openReplicationFirewallForPeers({
      provider: ctx.apiToken ? new ctx.Provider(ctx.apiToken) : null,
      projectName: projectConfig.projectName,
      primaryStack: haRoles.primary.clusterEnv,
      standbyStack: haRoles.standby.clusterEnv,
      primaryDbIp: primaryDb.dbIp,
      standbyDbIp: standbyDb.dbIp,
    });
  } catch (err) {
    p.log.warn(
      `Could not open the replication firewall after resize: ${err.message?.split('\n')[0] || err}. ` +
        'Run `vibecarbon deploy` to open UDP 51821 to each peer database node.',
    );
  }
}

/**
 * Wait for the primary (or single) cluster's static workers to register and
 * be Ready after an up that replaced them (BaseProvider.SCALE_REPLACES_WORKERS),
 * by the addresses the up left them at, naming any that never joins with the
 * provider's view of it and what the cluster's k3s server sees of it. Stops
 * the scale on one that never joins: the app needs its workers.
 *
 * @param {object} ctx
 * @param {string} label
 */
async function scaleAwaitNewWorkers(ctx, label) {
  const { environment, envConfig, isHA, Provider, apiToken, rerunCommand } = ctx;
  const { workerIps = [], k3sToken } = ctx.convergedWorkers?.primary ?? {};
  if (workerIps.length === 0) return;
  const masterIp = clusterMasterIp(envConfig, environment, isHA, 'primary');
  const sshKeyPath = sshKeyPathFor(environment);
  const { waitForWorkersReady } = await import('./failover.js');
  const s = spinner();
  s.start(`Waiting for the new workers to join (${label})`);
  try {
    await perfAsync('scale.waitForNewWorkers', () =>
      waitForWorkersReady(masterIp, sshKeyPath, workerIps.length, {
        workerIps,
        describeServers: (nodes) =>
          describeServersForLog({ provider: new Provider(apiToken), Provider, nodes }),
        probeFromCluster: clusterProbe({
          providerName: Provider.NAME,
          run: (script, { timeoutMs }) =>
            sshRun(masterIp, sshKeyPath, ['sh', '-s'], {
              input: script,
              timeout: timeoutMs,
              transportRetry: false,
            }),
          readNode: nodeRead({
            run: nodeReadOverSsh({
              sshKeyPath,
              hostKeyOpts: buildHostKeyOpts(sshKeyPath),
              masterIp,
            }),
            secrets: [k3sToken],
          }),
        }),
      }),
    );
  } catch (err) {
    s.error(`A new worker did not join (${label})`);
    for (const line of String(err?.message ?? err).split('\n')) p.log.error(line);
    p.log.info(
      `the new types are recorded. restart the worker from the ${Provider.NAME} console, then run ` +
        `the same scale again, which waits for it again:\n  ${rerunCommand}`,
    );
    process.exit(1);
  }
  s.stop(`Every worker has joined (${label})`);
}

/**
 * k8s/k8s-ha `verify-ready` effect: wait for every resized cluster to settle
 * before returning: API server healthz, then the join of any worker the
 * scale replaced (scaleAwaitNewWorkers), then on a type change every kubelet
 * back and reporting, then the hcloud-csi-node DaemonSet rollout, then
 * (primary/single only — the standby's replica-mode app tier
 * is not expected to Ready until failover) all vibecarbon pods Ready. With
 * `side`, only that k8s-ha cluster: the plan waits for the standby before the
 * primary is resized.
 *
 * @param {object} ctx
 * @param {{ side?: 'primary'|'standby' }} [args]
 */
async function scaleVerifyK8sReady(ctx, { side } = {}) {
  const { environment, envConfig, region, secondaryRegion, isHA, Provider, infraChanges } = ctx;

  // A resize returns once the VM is up, before Postgres finishes its start and
  // WAL replay, so wait for every vibecarbon pod Ready (the db's probe is
  // pg_isready on 5432). Clusters come from resolveHaClusterRoles, so the
  // ACTING roles are verified after a failover, each tagged `isStandby`.
  // Why: docs/decisions/2026-04-29-k8s-scale-waits-for-the-primary-s-pods-never-bounces-them-and.md
  const haRoles = resolveHaClusterRoles({ environment, envConfig, region, secondaryRegion, isHA });
  const clustersToVerify = isHA
    ? [
        {
          env: haRoles.primary.clusterEnv,
          label: `primary: ${haRoles.primary.clusterRegion}`,
          isStandby: false,
        },
        {
          env: haRoles.standby.clusterEnv,
          label: `standby: ${haRoles.standby.clusterRegion}`,
          isStandby: true,
        },
      ]
    : [{ env: environment, label: region, isStandby: false }];
  const verified = side
    ? clustersToVerify.filter(({ isStandby }) => isStandby === (side === 'standby'))
    : clustersToVerify;
  // 10 min is the floor that holds for HA (k8s-ha rerun 2026-04-28: standby
  // timed out 12/12 pods at 5 min — the db pod alone needs ~60-90s to
  // start postgres after a node reboot, then the rest of the tier
  // dependency-chains off it, then app pulls images that may not be cached
  // on the freshly-rebooted node). Single-cluster k8s only used ~70s of
  // its old 300s budget, so the bump costs nothing on the happy path.
  const WAIT_TIMEOUT_SEC = 600;
  for (const { env: clusterEnv, label, isStandby } of verified) {
    const kubeconfigPath = localKubeconfigPath(process.cwd(), clusterEnv);
    if (!existsSync(kubeconfigPath)) {
      p.log.warn(
        `kubeconfig missing at ${kubeconfigPath} (${label}); skipping post-resize Ready wait`,
      );
      continue;
    }
    await waitForApiServer(kubeconfigPath, label);
    // A replaced worker is a new server, not a node, until it registers, and
    // the waits below read the nodes that are there. On every run, so a rerun
    // after a failed wait waits again.
    if (!isStandby && Provider.SCALE_REPLACES_WORKERS && infraChanges?.includes('workerType')) {
      await scaleAwaitNewWorkers(ctx, label);
    }
    // A resize powers each server off and back on, and the provider's answer
    // comes back when the power does. Every wait below reads Ready conditions,
    // and until a dead kubelet is noticed those still say Ready: on Hetzner
    // k8s at 776400cb the CSI and pod waits took 3 s in all, scale reported
    // done, and worker-1's kubelet started 9 s later with Traefik still
    // routing to its dead pod. Only a type change reboots anything, so only a
    // type change pays for this. Both HA clusters run it, as the CSI wait does.
    if (infraChanges?.length) {
      const { waitForKubeletsRenewing } = await import('./lib/deploy/k8s/index.js');
      const kubeletSpinner = spinner();
      kubeletSpinner.start(`Waiting for every node to report in (${label})`);
      const { settled, pending } = await perfAsync('scale.waitForKubelets', async () =>
        waitForKubeletsRenewing({
          readLeases: () =>
            runCommand(
              kubectlArgv(kubeconfigPath, ['-n', 'kube-node-lease', 'get', 'leases', '-o', 'json']),
              { silent: true, timeout: 10_000 },
            ),
        }),
      );
      kubeletSpinner.stop(
        settled ? `Every node has reported in (${label})` : `Still waiting on nodes (${label})`,
      );
      if (!settled) {
        p.log.warn(
          `No word from ${pending.join(', ') || 'any node'} after 5 min (${label}). Checking the pods next, which will show what is wrong.`,
        );
      }
    }
    // Wait for the Hetzner CSI driver DaemonSet to register on every
    // node BEFORE checking pod-Ready. RCA from k8s-ha standby failure
    // 2026-04-28 (live cluster repro under triple-node-reboot):
    // kubelet can flip the database node Ready before hcloud-csi-node
    // pod registers; the db pod then tries to mount its PVC and
    // hits "MountVolume.MountDevice failed... driver name
    // csi.hetzner.cloud not found in the list of registered CSI
    // drivers". The pod sandbox gets killed + recreated in a tight
    // loop, eventually enters CrashLoopBackOff with a 5-min backoff
    // timer that the pod-Ready wait then can't outrun. Waiting for
    // the DS rollout first eliminates the race entirely.
    // Display name derived from the same Provider.K8S_ASSETS value the
    // kubectl call below uses (was hardcoded to Hetzner's "hcloud-csi-node"
    // regardless of provider); stripping the "daemonset/" kind-prefix keeps
    // Hetzner's spinner text byte-identical to before.
    const csiDaemonSetName = Provider.K8S_ASSETS.csiNodeDaemonSet.replace(/^daemonset\//, '');
    const csiSpinner = spinner();
    csiSpinner.start(`Waiting for ${csiDaemonSetName} DaemonSet rollout (${label})`);
    try {
      await perfAsync('scale.waitForCsiNode', async () =>
        runCommand(
          kubectlArgv(kubeconfigPath, [
            '-n',
            'kube-system',
            'rollout',
            'status',
            Provider.K8S_ASSETS.csiNodeDaemonSet,
            '--timeout=300s',
          ]),
          { silent: true },
        ),
      );
      csiSpinner.stop(`${csiDaemonSetName} Ready on all nodes (${label})`);
    } catch {
      csiSpinner.stop(`${csiDaemonSetName} rollout did not complete in 5 min (${label})`);
      // Continue anyway — the pod-Ready wait below will surface any
      // real persistent issue via the diag dump.
    }
    // Never bounce pods to break a CrashLoopBackOff: it strands the CSI
    // VolumeAttachment and the db pod sits in Init for 10+ min. The standby
    // skips the pod wait: its app pods cannot pass readiness against a
    // read-only replica, and failover proves them. Gated on the ROLE
    // (`isStandby`), never the stack name, which can read `-primary` after a
    // failover.
    // Why: docs/decisions/2026-04-29-k8s-scale-waits-for-the-primary-s-pods-never-bounces-them-and.md
    if (isStandby) {
      p.log.info(
        `Skipping pod-Ready wait on standby (${label}): replica-mode app tier ` +
          `is not expected to Ready until failover; CSI rollout above already ` +
          `verified node-level health.`,
      );
      continue;
    }
    const podSpinner = spinner();
    podSpinner.start(`Waiting for vibecarbon pods to be Ready (${label})`);
    try {
      await perfAsync('scale.waitForPodsReady', async () =>
        runCommand(
          kubectlArgv(kubeconfigPath, [
            '-n',
            'vibecarbon',
            'wait',
            '--for=condition=Ready',
            'pods',
            '--all',
            // Completed CronJob pods (the in-cluster backup job) never
            // report Ready, and `wait --all` blocks on them for the whole
            // budget — a time-of-day flake that fires only when a run
            // crosses the backup schedule during scale (e4 2026-08-29:
            // every pod 1/1 Running, one backup-* 0/1 Completed, 10-min
            // timeout). Terminal-phase pods are done, not not-ready.
            // phase!=Succeeded/Failed rather than phase=Running so Pending
            // pods still coming up are correctly waited on.
            '--field-selector=status.phase!=Succeeded,status.phase!=Failed',
            `--timeout=${WAIT_TIMEOUT_SEC}s`,
          ]),
          { silent: true },
        ),
      );
      podSpinner.stop(`Pods Ready (${label})`);
    } catch (err) {
      podSpinner.stop(
        `Pods did not all become Ready within ${WAIT_TIMEOUT_SEC / 60} min (${label})`,
      );
      // On timeout, dump pod state + describe + logs of any non-Ready
      // pods so the next debug session knows *which* pods didn't
      // recover and *why* (CrashLoopBackOff/ImagePullBackOff/post-reboot
      // postgres init failure). Without this the failure attribution is
      // just "kubectl wait timed out" with no signal as to which
      // controller is wedged.
      try {
        runCommand(kubectlArgv(kubeconfigPath, ['-n', 'vibecarbon', 'get', 'pods', '-o', 'wide']), {
          silent: false,
          ignoreError: true,
        });
        runCommand(
          kubectlArgv(kubeconfigPath, [
            '-n',
            'vibecarbon',
            'get',
            'events',
            '--sort-by=.lastTimestamp',
          ]),
          { silent: false, ignoreError: true },
        );
        // Per-non-Ready-pod describe + previous-container logs. We
        // shell-pipe through bash because kubectl doesn't have a native
        // way to "describe + logs everything that isn't Ready". Pre-Ready
        // pods have no `--previous` so we attempt both with-and-without.
        // Container name is left out so kubectl picks the main container
        // (works for single-container pods; multi-container pods get a
        // generic dump which still tells us *something*).
        runCommand(
          [
            'bash',
            '-c',
            `KCFG="${kubeconfigPath}"; for pod in $(kubectl --kubeconfig "$KCFG" -n vibecarbon get pods --no-headers 2>/dev/null | awk '$2 !~ /^([0-9]+)\\/\\1$/ {print $1}'); do
  echo "=== describe $pod ===";
  kubectl --kubeconfig "$KCFG" -n vibecarbon describe pod "$pod" 2>&1 | head -n 80;
  echo "=== logs $pod (current) ===";
  kubectl --kubeconfig "$KCFG" -n vibecarbon logs "$pod" --tail=80 --all-containers 2>&1 | head -n 200;
  echo "=== logs $pod (previous) ===";
  kubectl --kubeconfig "$KCFG" -n vibecarbon logs "$pod" --tail=80 --all-containers --previous 2>&1 | head -n 200;
done`,
          ],
          { silent: false, ignoreError: true },
        );
      } catch {
        /* best-effort diag */
      }
      throw err;
    }
  }
}

/**
 * k8s-ha `verify-standby-streaming` effect: after the standby's resize, the
 * primary is not touched until pg_stat_replication shows the standby streaming;
 * if it does not, the scale stops with the primary untouched. No type change,
 * nothing to prove. With `after: 'primary'` the proof runs again; a failure
 * then records replication degraded (failover refuses it) and tells the user
 * to resync with vibecarbon deploy, without failing the scale.
 * Why: docs/decisions/2026-12-02-ha-scale-resizes-the-standby-first-and-settles-each-side-s.md
 * and docs/decisions/2026-12-02-k8s-scale-records-each-resize-before-waiting-k8s-ha-proves.md
 *
 * @param {object} ctx
 * @param {{ after?: 'standby'|'primary' }} [args] the side just resized
 */
async function scaleVerifyStandbyStreaming(ctx, { after = 'standby' } = {}) {
  const { environment, envConfig, projectConfig, isHA, infraChanges } = ctx;
  if (!isHA || !infraChanges?.length) return;
  const { identifyServers } = await import('./failover.js');
  const primaryIp = identifyServers(environment, envConfig, projectConfig)?.primary?.ip;
  const sshKeyPath = sshKeyPathFor(environment);
  const s = spinner();
  s.start('Waiting for the standby to stream from the primary again');
  // The deploy's own budget for the same proof: 24 reads 5 s apart.
  const { streaming, lastState } = primaryIp
    ? await verifyStreaming({
        readState: () => readK8sReplicationState(primaryIp, sshKeyPath),
        attempts: 24,
        delaysMs: [5000],
      })
    : { streaming: false, lastState: 'no primary address on record' };
  if (!streaming && after === 'primary') {
    s.error('The standby is not streaming');
    markStandbyUnproven({ environment });
    ctx.replicationDegraded = true;
    p.log.warn(
      `DEGRADED HA: the primary was resized, but the standby is not streaming from it (last state: ` +
        `${lastState || 'no replica connected'}). Disaster recovery is NOT guaranteed, and failover ` +
        `refuses the standby until it streams again. Run vibecarbon deploy ${environment} to resync it`,
    );
    return;
  }
  if (!streaming) {
    s.error('The standby is not streaming');
    throw new Error(
      `the standby was resized but is not streaming from the primary (last state: ` +
        `${lastState || 'no replica connected'}), so scale stopped before resizing the primary, which ` +
        `still serves. The standby's new sizes are recorded. Run vibecarbon deploy ${environment} to ` +
        `resync it, then: ${ctx.rerunCommand}`,
    );
  }
  s.stop('The standby streams from the primary again');
}

/**
 * k8s/k8s-ha `update-project-config` effect: save the new server types and
 * autoscaler bounds to .vibecarbon.json (a resize keeps each address; a
 * replaced k8s-ha database node's new addresses go on its `ha` record, and a
 * replaced worker's on its `servers[]` entry). Runs straight after the last
 * resize, before any readiness wait, so
 * a failed or killed wait never leaves a resized cluster recorded at old types
 * for the next deploy to resize back. With `side` (record-standby), only that
 * side's `ha` record.
 * Why: docs/decisions/2026-12-02-k8s-scale-records-each-resize-before-waiting-k8s-ha-proves.md
 *
 * @param {object} ctx
 * @param {{ side?: 'primary'|'standby' }} [args]
 */
async function scaleUpdateK8sConfig(ctx, { side } = {}) {
  const { environment, newValues, isHA } = ctx;
  // The standby's own types: the new values' equivalents for its location
  // (scaleK8s settles them; settleStandbyScaleTypes).
  const standbyValues = ctx.standbyValues ?? {};
  const writes = (role) => !side || side === role;
  // Patched onto the env as it is on disk now, under the config lock: the
  // in-memory envConfig predates everything this scale saved.
  updateProjectConfig((config) => {
    const envConfig = config.environments?.[environment] ?? ctx.envConfig;
    // Each side's database node as this scale's up left it
    // (scaleApplyK8sChanges, ctx.convergedDb). A resize that replaced one gave
    // it a new address, and the next up declares the peer's replication rule
    // from this record (replicationPeerIpFor): a stale address there would
    // move the peer's firewall back to the old node. Only a defined value that
    // differs from the record is saved.
    const movedDb = (role) => {
      const recorded = resolvePair(envConfig, { env: environment })?.[role];
      const converged = ctx.convergedDb?.[role];
      if (!isHA || !recorded || !converged) return null;
      const moved = Object.fromEntries(
        ['dbIp', 'dbPrivateIp']
          .filter((key) => converged[key] && converged[key] !== recorded[key])
          .map((key) => [key, converged[key]]),
      );
      return Object.keys(moved).length > 0 ? moved : null;
    };
    const sideTypes = (values) => ({
      ...(values.masterType && { masterServerType: values.masterType }),
      ...(values.dbType && { dbServerType: values.dbType }),
    });
    // Task 11: a worker-type scale must also update the PILOT standby's
    // provisioning spec: `preflightPilotFailover` (src/failover.js) reads
    // `ha.standbyWorkerSpec.serverType` to decide what hardware to bring up
    // when it converges the standby 0→N. Without this, the NEXT failover
    // would still provision the OLD worker type even after an operator
    // scaled the live cluster to the new one. Spread envConfig.ha first so
    // the role↔stack mapping (primary/standby/.stack) and scaleUpList stay
    // untouched; only the worker spec and each side's types change.
    // Each side's own record (ha.{primary,standby}.*ServerType) takes that
    // side's new types: scaleApplyK8sChanges resized both clusters, and a
    // redeploy builds each side from its record, so a stale one would undo
    // this scale (and, after a failover, resize the live primary back).
    // A side whose database node moved takes its new addresses (movedDb).
    const ha = isHA &&
      envConfig.ha && {
        ...envConfig.ha,
        ...(envConfig.ha.primary &&
          writes('primary') && {
            primary: {
              ...envConfig.ha.primary,
              ...sideTypes(newValues),
              ...(newValues.workerType && { workerServerType: newValues.workerType }),
              ...movedDb('primary'),
            },
          }),
        ...(envConfig.ha.standby &&
          writes('standby') && {
            standby: {
              ...envConfig.ha.standby,
              ...sideTypes(standbyValues),
              ...movedDb('standby'),
            },
          }),
        ...(standbyValues.workerType &&
          writes('standby') && {
            standbyWorkerSpec: {
              ...envConfig.ha.standbyWorkerSpec,
              serverType: standbyValues.workerType,
            },
          }),
      };
    // Single k8s records each static worker's address in servers[], in the
    // order the up lists them; a worker the scale replaced has a new one.
    const workerIps = ctx.convergedWorkers?.primary?.workerIps ?? [];
    let worker = 0;
    const servers =
      !isHA && workerIps.length > 0 && Array.isArray(envConfig.servers)
        ? envConfig.servers.map((entry) =>
            entry.role === 'worker' && workerIps[worker]
              ? { ...entry, ip: workerIps[worker++] }
              : entry,
          )
        : null;
    const updatedEnvFields = {
      ...(servers && { servers }),
      ...(!side && {
        ...(newValues.workerType && {
          workerServerType: newValues.workerType,
          serverType: newValues.workerType,
        }),
        ...(newValues.masterType && { masterServerType: newValues.masterType }),
        ...(newValues.dbType && { dbServerType: newValues.dbType }),
        // Phase 8: persist CA bounds so subsequent `vibecarbon deploy` and
        // `vibecarbon scale` runs replay the operator's most recent choice
        // rather than falling back to defaults.
        ...(newValues.minWorkers != null && { minWorkers: newValues.minWorkers }),
        ...(newValues.maxWorkers != null && { maxWorkers: newValues.maxWorkers }),
      }),
      ...(ha && { ha }),
    };

    config.environments = config.environments ?? {};
    config.environments[environment] = preserveSafetyFields(config.environments[environment], {
      ...envConfig,
      ...updatedEnvFields,
    });
  });
}

/** k8s/k8s-ha `finish-outro` effect. */
async function scaleFinishK8sOutro(ctx) {
  // Cluster convergence may have created replacement/new droplets — re-file
  // them into the dedicated cloud project where the provider needs post-hoc
  // assignment (DO). The k8s ctx carries no provider instance, so build one.
  const K8sProvider = ctx.Provider ?? providerFor(ctx.envConfig);
  await runProjectAssignment(new K8sProvider(ctx.apiToken), {
    projectName: ctx.projectConfig.projectName,
    environment: ctx.environment,
  });
  p.outro(
    `${c.success('Scale complete!')} The new sizes are recorded in .vibecarbon/state.json${degradedOutroNote(ctx)}`,
  );
}

// ============================================================================
// SCALE EFFECT REGISTRY
// ============================================================================
//
// The scale step-plan runner (runPlan) executes planScale(tier)'s steps
// (src/lib/deploy/plan/scale-plan.js) against this registry. Each effect is a
// thin, faithful relocation of the corresponding block from the (now removed)
// inlined `scaleCompose` / `scaleK8s` — same operations, order, args, fan-out
// parallelism, and warn/throw/exit semantics. compose and compose-ha share
// the SAME compose effects (the primary/standby fan-out is driven by
// ctx.targetServers, exactly as the removed SCALE_STRATEGIES table shared
// scaleCompose across both tiers); likewise k8s and k8s-ha share the k8s
// effects (k8s-ha's plan runs them once per side, standby first).
//
// This registry lives here (not in lib/deploy/effects/index.js): scale.js
// registers no module-load process handlers (unlike destroy.js's
// SIGINT/SIGTERM handlers), so either location would work, but keeping the
// per-server blue-green pipeline physically in this file keeps
// tests/integration/cli/scale/scale.test.ts — which greps src/scale.js for
// the exact VITE build-arg wiring — meaningful without a rewrite.
export const SCALE_EFFECTS = {
  // compose / compose-ha scale tier
  scaleRegisterSshKey,
  scaleServers,
  scaleUpdateComposeConfig,
  scaleFinishComposeOutro,
  // k8s / k8s-ha scale tier
  scaleApplyK8sChanges,
  scaleReestablishHaTunnel,
  scaleVerifyK8sReady,
  scaleVerifyStandbyStreaming,
  scaleUpdateK8sConfig,
  scaleFinishK8sOutro,
};

// Exported for tests.
export { SPEC };
