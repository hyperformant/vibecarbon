/**
 * Reusable IaC converge seam for the hardened Hetzner-k8s scale path.
 *
 * `convergeClusterInfra` is the DANGER-ZONE block lifted verbatim out of
 * scale.js's `applyScaleChanges`. It drives ONE Pulumi cluster stack from its
 * current shape to a desired shape (server-type resize and/or worker floor),
 * defending etcd at every step. Both `vibecarbon scale` and the pilot-light
 * failover reuse it so a standby stack converges 0→N workers through the exact
 * same guarded path.
 *
 * The behaviors below are load-bearing and MUST stay in order (every input
 * that flows into a Server's sshKeys/firewallIds/labels/userData is a tripwire
 * for a destructive `replace`, and replacing master wipes etcd):
 *
 *   1. SSH-key resolution — HA reads the SHARED key file and re-resolves the
 *      Hetzner SshKey id by name via `Provider.createSSHKey` (byte-identical
 *      inputs to the deploy's `existingSshKeyId`, or Pulumi plans a node
 *      replace); single-cluster reads `.vibecarbon/ssh-<clusterEnv>.pub`.
 *   2. s3Config reconstruction — points Pulumi at the same state backend the
 *      deploy used. Accepts `s3Creds` to skip the interactive prompt.
 *   3. `buildProgramConfig` — assembles byte-identical program inputs, with
 *      `overrides` taking the `newValues` slot.
 *   4. k3sToken probe/replay — reads prior outputs and replays the token so
 *      userData hashes match (in-place resize, not replace). A stack that
 *      records none gets the token derived from the state passphrase
 *      (k3s-token.js), never a random one.
 *   5. master-replace preview guard — runs a Pulumi preview and refuses to
 *      proceed if ANY role=master resource is scheduled for replacement. With
 *      `keepServerTypes` (failover), the same preview also refuses a plan that
 *      changes any existing server's size (ServerResizeRefusedError).
 *   6. `upStack` — applies the change and returns its flattened outputs.
 *
 * LAZINESS (CD2): the Pulumi runtime (`./index.js`, which imports
 * `@pulumi/pulumi`) and `../deploy/k8s/index.js` are reached ONLY through
 * dynamic imports inside the function — importing this module never loads
 * @pulumi. Enforced by tests/unit/iac/converge-cluster-laziness.test.ts.
 *
 * ERRORS THROW (no `process.exit`) — callers own exit behavior. Fatal aborts
 * throw an Error carrying a `logLines` array: the exact sequence of
 * `p.log.error(...)` lines the caller should replay so its console UX is
 * unchanged. scale.js's call site replays each line then `process.exit(1)`.
 */
import { existsSync, readFileSync } from 'node:fs';
import * as p from '@clack/prompts';
import { summarizeCommandError } from '../cli/error-line.js';
import { spinner } from '../cli/progress.js';
import { haSshKeyName as haSshKeyNameFor } from '../deploy/k8s/ha-ssh-key.js';
import { recordRetiredReservedIps } from '../deploy/k8s/retired-reserved-ip.js';
import { stateS3Fields } from '../deploy/s3-record.js';
import { k3sVersion } from '../images.js';
import { perfAsync } from '../perf.js';
import { providerIdFor } from '../providers/index.js';
import { assertPersistedRoleTypes, buildProgramConfig } from '../scale-plan.js';
import { sshKeyPathFor } from '../ssh.js';

/**
 * Build an abort Error whose `logLines` are the exact `p.log.error(...)` lines
 * the caller must reproduce. A plain-message Error is still handled by callers
 * that fall back to `[err.message]`.
 * @param {string[]} lines
 * @returns {Error & { logLines: string[] }}
 */
function abort(lines) {
  const err = /** @type {Error & { logLines: string[] }} */ (
    new Error(lines[0] ?? 'convergeClusterInfra aborted')
  );
  err.logLines = lines;
  return err;
}

/**
 * The cluster's program refused to build from the project's config (an
 * operatorCidrs list emptied by hand in .vibecarbon.json, a name too long for a
 * node name), so the converge stopped before it opened the stack, previewed or
 * changed any server. An abort like the others here, `logLines` included.
 * Failover checks it by name and skips its revert: a revert would build the
 * same program again and report leftover workers that were never made.
 */
export class ConvergeBuildError extends Error {
  /**
   * @param {string} stackName the stack the program was for
   * @param {unknown} cause what the build threw
   */
  constructor(stackName, cause) {
    const reason = summarizeCommandError(
      cause instanceof Error ? cause.message : String(cause),
    ).replace(/\.$/, '');
    super(
      `Couldn't build the Pulumi program for ${stackName} from your project's config: ${reason}. ` +
        `vibecarbon stopped before it previewed or changed any of the cluster's servers, so you can fix what it names and run this again.`,
      { cause },
    );
    this.name = 'ConvergeBuildError';
    /** @type {string[]} */
    this.logLines = [this.message];
  }
}

/**
 * A converge run with `keepServerTypes` (failover) whose preview planned to
 * change the size of a server the stack already holds, in place or by a
 * replacement. The converge stops there, before the up: nothing of the
 * cluster's has changed. `resizes` names each one (resize-stall.js
 * serverTypeChangeOf), for the caller to word its refusal; `logLines` is a
 * plain one for any other caller. Failover checks it by name and skips its
 * revert, as for ConvergeBuildError: nothing was made to take back.
 */
export class ServerResizeRefusedError extends Error {
  /**
   * @param {string} stackName
   * @param {string} action - the command, as the abort wording names it
   * @param {Array<{ urn: string, name: string, role: string | null, from: string, to: string }>} resizes
   */
  constructor(stackName, action, resizes) {
    const lines = resizes.map(
      (r) => `${r.name}${r.role ? ` (${r.role})` : ''}: ${r.from} to ${r.to}`,
    );
    super(
      `Refusing to ${action}: the preview of ${stackName} would resize ${resizes.length === 1 ? 'a server' : `${resizes.length} servers`}, which this ${action} never does. ` +
        `Nothing was changed. Inspect with: pulumi preview --stack ${stackName}`,
    );
    this.name = 'ServerResizeRefusedError';
    this.stackName = stackName;
    this.resizes = resizes;
    /** @type {string[]} */
    this.logLines = [this.message, ...lines.map((l) => `  ${l}`)];
  }
}

/**
 * The master as the prior state records it, for the program's db and workers
 * to be built from in place of the live master. Only a converge may do this:
 * its preview refuses any plan that replaces the master, so during the up the
 * master's id and private address cannot change. Built from the live master,
 * every worker (and DigitalOcean's db) waits for the master's own update to
 * finish before its own starts: a Linode k8s scale held its worker 7 minutes
 * behind the master's resize (2026-11-08). A stack that predates the masterId
 * output, or a failed state read, gives undefined, and the program uses the
 * live master as a deploy does.
 *
 * @param {Record<string, unknown> | null} outputs prior stack outputs
 * @returns {{ id: string, privateIp: string } | undefined}
 */
function priorMasterFrom(outputs) {
  const id = outputs?.masterId;
  const privateIp = outputs?.masterPrivateIp;
  if (id == null || id === '' || typeof privateIp !== 'string' || privateIp === '')
    return undefined;
  return { id: String(id), privateIp };
}

/**
 * Converge a single k8s cluster stack via the hardened Pulumi path.
 *
 * @param {object} args
 * @param {object} args.projectConfig            .vibecarbon.json project config.
 * @param {object} args.envConfig                Environment config (s3, worker bounds, server types).
 * @param {any} args.Provider                    Provider CLASS (providerFor result).
 * @param {string} args.apiToken                 Compute-provider API token.
 * @param {string} args.clusterEnv               Pulumi stack name (e.g. 'e4-standby').
 * @param {string} args.clusterRegion            Cluster region.
 * @param {string} args.environment              User-facing env name (shared HA key naming).
 * @param {boolean|string} args.isHA             HA topology (truthy → shared-key path).
 * @param {Record<string, unknown>} [args.overrides]  buildProgramConfig `newValues` slot.
 *   Accepts BOTH the short type keys buildProgramConfig reads
 *   (`masterType`/`dbType`/`workerType`) and the long-form persisted spec
 *   keys (`masterServerType`/`dbServerType`/`workerServerType`, matching
 *   envConfig.ha.standby.*). Long-form keys are mapped to short when the short
 *   key is absent, so a caller using either vocabulary reaches Pulumi — `scale`
 *   passes short keys, the pilot-light `failover` provisioning passes long keys.
 * @param {{accessKey: string, secretKey: string}|null} [args.s3Creds]  Skip the S3 prompt when set.
 * @param {((event: unknown) => void)|null} [args.onPreviewEvent]  Additive raw-preview-event sink.
 * @param {string} [args.label]                  Cosmetic spinner/log label (defaults to clusterEnv).
 * @param {string} [args.action]                 Operator-facing verb woven into abort wording
 *   (default 'scale'; failover passes 'failover' so a DR operator isn't told
 *   about "scaling"). Defaults keep scale's wording byte-identical.
 * @param {string|null} [args.rerunCommand]      The command that reruns this converge, as the
 *   operator gave it. Every up watches each resizing server and stops on one its provider has left
 *   down on its old plan (lib/iac/resize-stall.js); the stop names `action` as the command and
 *   ends its hint with this line.
 * @param {'primary'|'standby'|null} [args.side]  The cluster's side, which the stall message reads:
 *   a standby node's stall leaves the app up on the primary.
 * @param {boolean} [args.keepServerTypes]  Failover: refuse, at the preview and before the up, a
 *   plan that changes the size of a server the stack already holds (ServerResizeRefusedError).
 *   The caller passes each existing server's live size; this is the backstop when it does not.
 * @param {boolean} [args.stateRefreshed]  Failover: the caller refreshed this stack's state a
 *   moment ago (its size read) and only its own converges have changed it since, so the up
 *   skips its own refresh (index.js prepareStackForUp) and plans from the state this
 *   converge's preview saw. No other caller sets it.
 * @returns {Promise<{ outputs: Record<string, unknown> }>}  Flattened upStack outputs.
 */
export async function convergeClusterInfra({
  projectConfig,
  envConfig,
  Provider,
  apiToken,
  clusterEnv,
  clusterRegion,
  environment,
  isHA,
  overrides = {},
  s3Creds = null,
  onPreviewEvent = null,
  label = clusterEnv,
  action = 'scale',
  rerunCommand = null,
  side = null,
  keepServerTypes = false,
  stateRefreshed = false,
}) {
  // `current*Type` (below) come from currentRoleTypes, the SAME formula
  // scaleK8s uses, so buildProgramConfig's fallback slot is byte-identical to
  // the scale path; `overrides` (the newValues slot) wins via `??` when set.
  // `Provider` is the resolved class passed in by the caller
  // (providerFor(envConfig) at the call site) — see the @param doc above.
  // Normalize long-form server-type override keys to the short keys
  // buildProgramConfig reads. `scale` passes the short keys verbatim; the
  // pilot-light `failover` provisioning passes the persisted long-form spec
  // keys (workerServerType/masterServerType/dbServerType, matching
  // envConfig.ha.standby.*). Without this, a `-server-type` override and the
  // persisted standby types are silently dropped and Pulumi plans an in-place
  // resize of the standby's master/db node mid-failover. Map long→short only
  // when the short key is absent (short wins if a caller sets both).
  const normalizedOverrides = { ...overrides };
  if (normalizedOverrides.workerType == null && overrides.workerServerType != null)
    normalizedOverrides.workerType = overrides.workerServerType;
  if (normalizedOverrides.masterType == null && overrides.masterServerType != null)
    normalizedOverrides.masterType = overrides.masterServerType;
  if (normalizedOverrides.dbType == null && overrides.dbServerType != null)
    normalizedOverrides.dbType = overrides.dbServerType;

  // The persisted per-role types are reused verbatim for every role this call
  // does not override (scale with no `-type`, the CA worker-pool re-patch, a
  // failover that only overrides some roles): refuse an ARM one before any
  // stack is touched (assertPersistedRoleTypes).
  const {
    masterType: currentMasterType,
    dbType: currentDbType,
    workerType: currentWorkerType,
  } = assertPersistedRoleTypes(Provider, envConfig, normalizedOverrides);
  // The overrides are guarded too: a k8s-ha scale seeds each cluster's
  // overrides from its own ha record, and failover passes the persisted
  // standby types, so a hand-edited ARM type there arrives as an override.
  // vibecarbon is x86-64 only (src/lib/deploy/platform.js).
  for (const [role, type] of [
    ['master', normalizedOverrides.masterType],
    ['database', normalizedOverrides.dbType],
    ['worker', normalizedOverrides.workerType],
  ]) {
    if (type != null) Provider.assertAmd64ServerType(type, `the ${role} server type for ${label}`);
  }

  // k8s-ha: the peer cluster's recorded database address, from which the
  // program declares the replication rule (UDP 51821) the deploy wrote over
  // REST. Without it this up would reset the firewall to a list without the
  // rule: every scale dropped it on both clusters, every failover on the
  // standby. A hand-edited address stops here, before any cloud call, by the
  // name failover reads to skip its revert. Dynamic: program-inputs.js
  // reaches @pulumi/pulumi (through create-timeout.js), see CD2 below.
  const { replicationPeerIpFor, replicationRuleNotice } = await import('./program-inputs.js');
  let replicationPeerIp;
  try {
    replicationPeerIp = replicationPeerIpFor(envConfig, clusterEnv);
  } catch (err) {
    throw new ConvergeBuildError(clusterEnv, err);
  }
  if (replicationPeerIp) p.log.info(replicationRuleNotice(clusterEnv, replicationPeerIp));

  // Apply server type changes via Pulumi. Hetzner server_type is an in-place
  // resize via the provider's update path (~2 min reboot), so a legitimate
  // type-bump shows up as `update`, not `replace`. Any planned `replace` of
  // master is the destructive userData-drift bug — see the master-replace
  // defense block below.
  //
  // Dynamic imports keep @pulumi/* out of this module's static-load graph
  // (CD2). `./index.js` imports @pulumi/pulumi at its top level.
  const {
    upStack,
    getStackOutputs,
    getOrCreateStack,
    dropRetiredStackResources,
    classifyK3sTokenProbe,
    summarizePulumiError,
  } = await import('./index.js');

  // SSH key location depends on deploy topology:
  // - Single-cluster k8s: deployK3s' ensureSshKey writes
  //   `.vibecarbon/deploy_key_<env>` and lets Pulumi manage the SshKey resource.
  // - HA k8s: deployK8sHA generates a SHARED key at
  //   `.vibecarbon/deploy_key_<environment>` (one file, used by both
  //   primary and standby), uploads it ONCE via provider.createSSHKey,
  //   and passes the resulting `existingSshKeyId`
  //   into buildHetznerK8sProgram so neither stack manages the SshKey
  //   resource directly.
  //
  // If we read the wrong path, sshPublicKey resolves to `''` and Pulumi
  // would either replace the managed SshKey (single-cluster) or — for
  // HA — try to *create* a brand-new SshKey resource that the original
  // deploy never managed. The new resource has a different id,
  // master/database/worker `sshKeys: [sshKeyId]` diffs against state,
  // and Pulumi plans a destructive replace of every node (etcd loss).
  // The k3sToken probe (further down) is necessary but insufficient
  // for HA — we ALSO need to mirror the deploy's `existingSshKeyId`
  // decision, which means reading the shared key file and re-resolving
  // the Hetzner SshKey id by name.
  let sshPublicKey = '';
  let existingSshKeyId;
  if (isHA) {
    const sharedKeyPath = `${sshKeyPathFor(environment)}.pub`;
    if (existsSync(sharedKeyPath)) {
      sshPublicKey = readFileSync(sharedKeyPath, 'utf-8').trim();
    } else {
      throw abort([
        `HA shared SSH key not found at ${sharedKeyPath}. ` +
          `Was this environment deployed with the current CLI? Refusing to ` +
          `proceed; a missing key would force Pulumi to recreate every node.`,
      ]);
    }
    // Resolve the existing Hetzner SshKey id by the deploy-time name.
    // Provider.createSSHKey is idempotent: matches first by
    // <name>, then by public-key bytes, and only POSTs when neither
    // exists. Same call the deploy's haK8sUploadSshKey effect makes —
    // must match so Pulumi sees the same `existingSshKeyId` input.
    const provider = new Provider(apiToken);
    const haSshKeyName = haSshKeyNameFor(projectConfig.projectName, environment);
    try {
      const id = await provider.createSSHKey(haSshKeyName, sshPublicKey);
      existingSshKeyId = String(id);
    } catch (err) {
      throw abort([
        `Could not resolve HA SSH key '${haSshKeyName}' in ${Provider.NAME}: ${summarizePulumiError(err)}`,
      ]);
    }
  } else {
    const sshKeyPath = sshKeyPathFor(clusterEnv);
    sshPublicKey = existsSync(`${sshKeyPath}.pub`)
      ? readFileSync(`${sshKeyPath}.pub`, 'utf-8').trim()
      : '';
  }

  // Reconstruct the s3Config that the original deploy used so pulumi
  // hits the same backend bucket. envConfig persists bucket + region +
  // endpoint under `s3` (not `s3Config` — the typo on this line was
  // silently undefined-ing the config, falling pulumi back to file://
  // backend with empty state, then trying to CREATE every Hetzner
  // resource fresh and 409-ing on "name is already used"). Keys aren't
  // persisted in envConfig (resolved from HETZNER_ACCESS_KEY/HETZNER_SECRET_KEY at
  // read time instead) so we re-fetch them via
  // Provider.promptObjectStorageCredentials — unless
  // the caller supplied `s3Creds` (failover passes them to skip the prompt).
  let s3Config;
  if (envConfig.s3?.bucket) {
    const creds =
      s3Creds ||
      (await Provider.promptObjectStorageCredentials(projectConfig.projectName, {
        save: false,
      }));
    if (!creds) {
      throw abort(['S3 credentials required to access pulumi backend']);
    }
    s3Config = {
      // stateBucket is undefined for envs deployed before the state-bucket
      // split: resolveBackendUrl then falls back to the app bucket, where
      // their state still lives.
      ...stateS3Fields(envConfig),
      accessKey: creds.accessKey,
      secretKey: creds.secretKey,
    };
  }

  // Common program inputs shared by both the probe (read-only outputs())
  // and the real `up` call. They MUST be byte-identical to what deployK3s
  // passed at deploy time — every input that flows into a Server's
  // `sshKeys`, `firewallIds`, `labels`, or `userData` is a tripwire for
  // destructive replace. The k3sToken probe-and-replay (further below)
  // keeps userData stable; HA needed `existingSshKeyId` to also be
  // mirrored or master.sshKeys would still drift and replace etcd.
  // buildProgramConfig (src/lib/scale-plan.js) owns the assembly + the
  // newValues/persisted/default `??` resolution. k3sVersion and labels MUST
  // match deployK3s (both are interpolated into userData / resource labels).
  //
  const allowedCidrs = (projectConfig.operatorCidrs ?? []).map((e) => e.cidr);
  const programConfig = buildProgramConfig({
    projectName: projectConfig.projectName,
    environment: clusterEnv,
    sshPublicKey,
    allowedCidrs,
    existingSshKeyId,
    location: clusterRegion,
    newValues: normalizedOverrides,
    currentMasterType,
    currentDbType,
    currentWorkerType,
    persistedMinWorkers: envConfig.minWorkers,
    persistedMaxWorkers: envConfig.maxWorkers,
    k3sVersion: k3sVersion(),
    labels: { 'managed-by': 'vibecarbon', 'os-flavor': 'k3s' },
    replicationPeerIp,
  });

  // Probe prior stack outputs for the k3sToken so we can replay it into
  // the real program. classifyK3sTokenProbe normalizes recovered/empty/
  // missing into a tagged result so the visible logging path matches the
  // unit tests for this seam (see tests/unit/iac/probe-classify.test.ts).
  let probeOutputs = null;
  let probeError = null;
  const probeSpinner = spinner();
  probeSpinner.start(`Reading prior cluster state (${label})...`);
  try {
    // The probe only reads outputs and never runs its program, so it is an
    // empty one: the real program needs the token this probe decides, and a
    // k8s program refuses to build without one.
    probeOutputs = await perfAsync(`scale.k8s.${clusterEnv}.probeOutputs`, () =>
      getStackOutputs(clusterEnv, async () => ({}), {
        provider: providerIdFor(envConfig),
        providerToken: apiToken,
        s3Config,
        projectName: projectConfig.projectName,
      }),
    );
  } catch (err) {
    probeError = err instanceof Error ? err : new Error(String(err));
  }
  // Throws on any failed read but a missing stack (R22): a passphrase
  // failure, a stopped legacy migration or a held stack as they are, anything
  // else as a K3sTokenProbeError. Each leaves a stack that may hold the
  // cluster's token unread, and building the real program below without it
  // would mint a fresh one into every new node's user data. The spinner line
  // follows the verdict.
  let probe;
  try {
    probe = classifyK3sTokenProbe({
      outputs: probeOutputs,
      error: probeError,
      stackName: clusterEnv,
    });
  } catch (err) {
    probeSpinner.stop(`Prior cluster state can't be read (${label})`, 1);
    throw err;
  }
  probeSpinner.stop(
    probe.status === 'missing'
      ? `No prior cluster state (${label})`
      : `Prior cluster state read (${label})`,
  );
  switch (probe.status) {
    case 'recovered':
      break;
    case 'empty':
      // A first up that failed after creating servers leaves this: those
      // servers booted with the derived token, so it is the one to build
      // with. Suspicious on an established stack (an older version recorded
      // a random token there), and the master-replace defense below is what
      // protects etcd; the warning makes a misbehaving probe visible.
      p.log.warn(
        `${label}: ${probe.reason}, so this run uses the k3s token derived from your state passphrase for this stack, the one a deploy of it uses when none is recorded. The preview below still stops any plan that would replace the master.`,
      );
      break;
    case 'missing':
      // The state backend has no such stack. A converge never creates one:
      // the preview's stack open below (requireExisting) refuses, and the run
      // stops there.
      p.log.warn(
        `${label}: ${probe.reason}. \`vibecarbon ${action}\` only changes a cluster you've already deployed and never creates one, so this run stops at the preview below without creating any servers.`,
      );
      break;
    default:
      // Future-proof: classifyK3sTokenProbe is the single source of
      // truth for status values; surface any unhandled status so a
      // silent regression can't flow through. k3sTokenForStack refuses it.
      p.log.error(`${label}: unexpected probe status '${probe.status}': ${probe.reason}`);
  }
  // The recorded token, replayed, or the one derived from the project's state
  // passphrase for this stack: never logged.
  const { k3sTokenForStack } = await import('./k3s-token.js');
  const stackToken = await k3sTokenForStack(probe, {
    projectName: projectConfig.projectName,
    stackName: clusterEnv,
  });

  const priorMaster = priorMasterFrom(probeOutputs);
  // A refusal here comes before the stack opens: nothing of the cluster's has
  // changed, and the error says so by name (ConvergeBuildError).
  let program;
  try {
    program = await Provider.getK8sProgram({
      ...programConfig,
      // The recorded token, replayed, so userData hashes match and Pulumi
      // plans an in-place server-type change rather than a destructive replace
      // of every node; the derived one for a stack that records none.
      ...stackToken,
      ...(priorMaster && { priorMaster }),
    });
  } catch (err) {
    throw new ConvergeBuildError(clusterEnv, err);
  }

  // Defense in depth: run a Pulumi preview and refuse to proceed if any
  // resource with role=master is scheduled for replacement. The k3sToken
  // probe-and-replay above should make this unreachable, but if any
  // future input drift (cloud-init template change, label rename, etc.)
  // re-introduces userData hash drift, this fails fast instead of
  // silently wiping etcd. Replacements show up under three op codes:
  // "replace", "create-replacement", and "delete-replaced" — Pulumi
  // emits all three for a single replaced resource. Catching any one
  // is sufficient.
  const s = spinner();
  s.start(`Previewing infra changes (${label})...`);
  // perf coverage: scale on k8s/k8s-ha was a black box — cli.scale.total
  // landed at ~470s with only ~9s instrumented (waitForCsiNode +
  // waitForPodsReady at the tail). The dominant cost is the Pulumi
  // preview + up cycle below; wrap each so perf_substep can finally
  // attribute the gap. Tag with clusterEnv (e.g. e4-primary vs
  // e4-standby) so HA primary/standby are distinguishable.
  try {
    const previewStack = await perfAsync(`scale.k8s.${clusterEnv}.previewStack`, () =>
      getOrCreateStack(clusterEnv, program, {
        provider: providerIdFor(envConfig),
        providerToken: apiToken,
        s3Config,
        projectName: projectConfig.projectName,
        // scale/failover converge an EXISTING cluster. Never let a stale state
        // read fabricate an empty stack here — that reads as "fresh cluster"
        // and plans to re-create live infrastructure (2026-08-06 RCA).
        requireExisting: true,
      }),
    );
    // Before the preview: a resource the program no longer declares (a
    // DigitalOcean cluster's reserved IP from before 2026-11) leaves the state
    // here, so neither this preview nor the up below plans its delete. Scale
    // and failover reach a stack DNS has not moved off yet: deleting the
    // address there would cut the domain off (lib/iac/retired-resources.js).
    // The addresses it takes out go onto the environment's record, where the
    // deploy's release and destroy find them (k8s/retired-reserved-ip.js).
    await dropRetiredStackResources(previewStack, providerIdFor(envConfig), {
      recordAddresses: (addresses) =>
        recordRetiredReservedIps({ environment, stackName: clusterEnv, addresses }),
    });
    const masterReplacements = [];
    // Failover never resizes a server: a planned size change
    // of an existing server stops the converge here, before the up. Read
    // dynamically: resize-stall.js reaches @pulumi/pulumi (CD2 above).
    const typeChangeOf = keepServerTypes
      ? (await import('./resize-stall.js')).serverTypeChangeOf
      : null;
    /** @type {Map<string, { urn: string, name: string, role: string | null, from: string, to: string }>} */
    const resizes = new Map();
    await perfAsync(`scale.k8s.${clusterEnv}.preview`, () =>
      previewStack.preview({
        color: 'never',
        onEvent: (event) => {
          const meta = event?.resourcePreEvent?.metadata;
          if (meta) {
            const isReplaceOp =
              meta.op === 'replace' ||
              meta.op === 'create-replacement' ||
              meta.op === 'delete-replaced';
            if (isReplaceOp) {
              // Resource was created with `new hcloud.Server('master', ...)`
              // and labelled `role: 'master'`. Either signal flags it.
              const role = meta.new?.inputs?.labels?.role || meta.old?.inputs?.labels?.role || null;
              const urn = meta.urn || '';
              if (role === 'master' || /::master$/.test(urn)) {
                masterReplacements.push({ op: meta.op, urn });
              }
            }
            const resize = typeChangeOf?.(meta);
            if (resize && !resizes.has(resize.urn)) resizes.set(resize.urn, resize);
          }
          // Additive passthrough so a caller (failover) can observe the raw
          // preview stream. The master-replace defense above always runs
          // first and is non-optional. scale passes null → no-op.
          if (onPreviewEvent) onPreviewEvent(event);
        },
      }),
    );
    s.stop(`Preview complete (${label})`);
    if (masterReplacements.length > 0) {
      throw abort([
        `Refusing to ${action}: would replace master node (etcd loss). ` +
          `Inspect with: pulumi preview --stack ${clusterEnv}`,
        ...masterReplacements.map((r) => `  ${r.op}: ${r.urn}`),
      ]);
    }
    if (resizes.size > 0)
      throw new ServerResizeRefusedError(clusterEnv, action, [...resizes.values()]);
  } catch (err) {
    // Re-throw an already-shaped abort (master-replace) unchanged so its
    // logLines survive; a raw preview failure becomes a single-line abort
    // mirroring the prior `p.log.error(err.message)` + exit behavior.
    if (err.logLines) throw err;
    s.stop(`Pulumi preview failed (${label})`);
    throw abort([summarizePulumiError(err)]);
  }

  s.start(`Applying infra changes via Pulumi (${label})...`);
  let upResult;
  try {
    upResult = await perfAsync(`scale.k8s.${clusterEnv}.upStack`, () =>
      upStack(clusterEnv, program, {
        perfStem: `scale.k8s.${clusterEnv}.upStack`,
        provider: providerIdFor(envConfig),
        providerToken: apiToken,
        s3Config,
        projectName: projectConfig.projectName,
        requireExisting: true,
        // Stale-EMPTY outputs recovery (bc94b18 family): every k8s program —
        // primary and pilot-light standby alike — exports masterIp, so an
        // empty read here is always a stale frontend, never a real answer.
        requiredOutputs: ['masterIp'],
        // The stall watch words its stop for this command (resize-stall.js).
        resizeStall: { command: action, rerunCommand, side },
        ...(stateRefreshed && { stateRefreshed: true }),
      }),
    );
    s.stop(`Infra updated (${label})`);
  } catch (err) {
    s.stop(`Pulumi up failed (${label})`);
    // The stall watch's stop (ResizeStallError) already carries its lines
    // and its hint, which a one-line summary would cut.
    if (Array.isArray(err?.logLines)) throw err;
    throw abort([summarizePulumiError(err)]);
  }

  return { outputs: upResult?.outputs ?? {} };
}
