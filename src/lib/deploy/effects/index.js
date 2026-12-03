/**
 * Effect registry for the step-plan runner. Effects are the ONLY place I/O
 * happens; planners stay pure and reference effects by name. Effects read from
 * and mutate the shared `ctx` (e.g. provision-server sets ctx.serverIp, which
 * the downstream effects read).
 *
 * The compose effects here run on every server of the deploy (composeNodes,
 * ./compose-nodes.js): compose's one, or compose-ha's pair. compose-ha's own
 * effects (both regions, replication, the standby's stack, the pair's record)
 * live in ./compose-ha.js; the k8s (single-cluster) effect lives in ./k8s.js
 * and the k8s-ha effects in ./k8s-ha.js, all spread into EFFECTS below.
 */

import { readFileSync } from 'node:fs';
import * as p from '@clack/prompts';
import { backupStorageConfig } from '../../backups-bucket.js';
import { spinner } from '../../cli/progress.js';
import { readOperatorVar } from '../../operator-env.js';
import { writeOperatorRulesAfterUp } from '../../operator-ip.js';
import { perfAsync } from '../../perf.js';
import { providerFor, providerIdFor } from '../../providers/index.js';
import { queueBootTiming } from '../boot-timing.js';
import { requireDeployKey } from '../deploy-key.js';
import { writeApexRecord } from '../dns-result.js';
import { buildRemote } from '../remote-build.js';
import { fingerprintSecret } from '../secret-fingerprint.js';
import { generateSSHKeyPair } from '../utils.js';
import { COMPOSE_HA_EFFECTS } from './compose-ha.js';
import {
  awaitServerImages,
  composeNodes,
  forgetEarlierServer,
  ledgerStep,
  onEveryNode,
  reachServer,
  startNodeStack,
} from './compose-nodes.js';
import { GATE_EFFECTS } from './gates.js';
import { K8S_EFFECTS } from './k8s.js';
import { K8S_HA_EFFECTS } from './k8s-ha.js';

/**
 * Provision one VPS via Pulumi, wait for SSH, and seed the trusted host key.
 * Sets ctx.serverIp / providerServerId / providerServerName / providerFirewallId
 * so the downstream effects (and the orchestrator's return value) can read
 * them. Gated by `when: !ctx.serverIp`: a warm redeploy skips it, so no
 * deploy runs an up on a server the env records.
 *
 * Every run makes a new machine. Its IP may be one an earlier server had
 * (Hetzner reissues addresses), and a known_hosts file can outlive the record
 * that named that server (a teammate destroyed the env from their machine, or
 * a destroy stopped before its local cleanup). So any key pinned for the IP
 * goes before the SSH wait (accept-new would refuse the new machine on the
 * old key, not trust it), and the new key is pinned after.
 */
async function provisionServer(ctx) {
  const {
    projectConfig,
    environment,
    region,
    serverType,
    apiToken,
    s3Config,
    sshKeyPath,
    envConfig,
  } = ctx;
  // A server on record and no key here: stop before a new key replaces it.
  requireDeployKey({ environment, envConfig, keyPath: sshKeyPath });
  generateSSHKeyPair(sshKeyPath);
  const { upStack } = await import('../../iac/index.js');
  // Resolved once per flow — see providerFor() in lib/providers/index.js.
  const Provider = providerFor(envConfig);
  // CD2 — lazy dispatch through the provider class (no named
  // buildHetznerComposeProgram import) so Phase B providers slot in without
  // editing this file.
  const program = await Provider.getComposeProgram({
    projectName: projectConfig.projectName,
    environment,
    sshPublicKey: readFileSync(`${sshKeyPath}.pub`, 'utf-8').trim(),
    location: region,
    serverType: serverType || Provider.DEFAULT_COMPOSE_TYPE,
    labels: { 'managed-by': 'vibecarbon' },
    allowedSshIps: (projectConfig.operatorCidrs ?? []).map((e) => e.cidr),
  });
  // A spinner over the whole provision: Pulumi upStack (typical 30-90s on
  // Hetzner cx23) followed by the SSH-up wait ran with a dead cursor before —
  // no per-step UI (the plan runner is silent; effects own their own spinners).
  // spinner() registers as active so any retry chatter fired underneath updates
  // the line cleanly instead of corrupting it.
  const s = spinner();
  s.start(`Provisioning VPS in ${region}...`);
  try {
    const result = await perfAsync('deploy.iac.upStack', () =>
      upStack(environment, program, {
        perfStem: 'deploy.iac.upStack',
        provider: providerIdFor(envConfig),
        providerToken: apiToken,
        s3Config,
        projectName: projectConfig.projectName,
        // Recover stale-EMPTY outputs reads in place (read-only poll inside
        // upStack) — the hard gate below stays as the loud last resort.
        requiredOutputs: ['serverIp'],
        // What a stalled resize's stop names (lib/iac/resize-stall.js).
        resizeStall: ctx.resizeStall,
      }),
    );
    // Hard gate: a stale S3 state read after a throttled stack-create can
    // return a "successful" up with EMPTY outputs (same family as the
    // stale-CHECKPOINT/stale-stack-select fixes in lib/iac). Without this,
    // undefined cascades into "Waiting for SSH on undefined" and finally a
    // misleading "Command array must contain only strings" from ssh-keyscan
    // (observed: compose e2e restore re-deploy, 2026-08-06). Fail loudly at
    // the source instead — a plain re-run reads fresh state and succeeds.
    if (!result.outputs?.serverIp) {
      throw new Error(
        'provision-server: Pulumi up returned no serverIp output; almost ' +
          'always a stale S3 state-backend read right after stack creation. ' +
          'Re-run the deploy; if it persists, inspect `pulumi stack output` ' +
          `for env '${environment}'.`,
      );
    }
    ctx.serverIp = result.outputs.serverIp;
    // This deploy created the server: persist-provisioned-server records it
    // before anything points DNS at it.
    ctx.serverProvisioned = true;
    // A new machine: what the ledger and known_hosts hold for its IP belongs
    // to an earlier one.
    forgetEarlierServer(ctx, composeNodes(ctx)[0]);
    ctx.providerServerId = result.outputs.serverId || null;
    ctx.providerServerName = `${projectConfig.projectName}-${environment}`;
    // Both compose programs export firewallId; nothing used to read it, so
    // `vibecarbon scale` built its blue-green replacement with `firewalls: []`
    // and the new server came up with NO cloud firewall while the old
    // (firewalled) one was deleted. Persisting it here is what makes
    // scale-servers able to re-attach — see buildReplacementServerArgs.
    ctx.providerFirewallId = result.outputs.firewallId || null;
    // A provider whose programs leave the operator rules to REST
    // (OPERATOR_RULES_AFTER_UP) made this firewall with no SSH rule: write it
    // now, before the first ssh (waitForSSH below), as deployK3s does.
    // Nothing on every other provider. A failed write stops the deploy here:
    // the wait behind it could never get in.
    await writeOperatorRulesAfterUp({
      Provider,
      apiToken,
      projectName: projectConfig.projectName,
      stackName: environment,
      operatorCidrs: projectConfig.operatorCidrs ?? [],
    });
    // Then the new machine's host key is pinned (ssh-keyscan into the per-env
    // known_hosts), so a Hetzner-recycled IP (destroy → redeploy) is pinned to
    // it. The seed is best-effort: accept-new pins on the first connect.
    s.message(`Waiting for SSH on ${ctx.serverIp}...`);
    await perfAsync('deploy.iac.waitForSSH', () =>
      reachServer(ctx, { ...composeNodes(ctx)[0], fresh: true }),
    );
  } catch (err) {
    s.stop('Provisioning failed', 1);
    throw err;
  }
  s.stop(`VPS provisioned: ${ctx.serverIp} (${region})`);
}

/**
 * The env's `servers` entry for a compose VPS: the same record the
 * orchestrator's final save builds (name 'master', the provider id and name
 * destroy and scale look the server up by, its firewall, IP, region, type).
 */
export function composeServerRecord({
  serverIp,
  providerServerId,
  providerServerName,
  providerFirewallId,
  region,
  serverType,
}) {
  return {
    name: 'master',
    ...(providerServerId && providerServerId !== 'manual' && { id: providerServerId }),
    ...(providerServerName && { providerServerName }),
    ...(providerFirewallId && { firewallId: providerFirewallId }),
    ip: serverIp,
    region,
    serverType,
  };
}

/**
 * Record the server provision-server just created in the env (status stays
 * 'deploying'), before start-dns-update points the domain at it. destroy
 * deletes only DNS records whose target it can attribute to this env
 * (planDestroyTargets ownedIps, read from `servers`), so a deploy that fails
 * after the early write must already have the IP on disk; compose-ha's
 * persist-pending-config does the same. The final save keeps this entry (it
 * prefers a persisted one carrying an id) and it is the same record.
 */
async function persistProvisionedServer(ctx) {
  const { updateProjectConfig } = await import('../../config.js');
  const record = composeServerRecord(ctx);
  updateProjectConfig((onDisk) => {
    const env = onDisk.environments?.[ctx.environment];
    if (env) env.servers = [record];
  });
}

/**
 * Wait for cloud-init to finish (ufw + unattended-upgrades), then for dockerd:
 * the image delivery, the registry logins and the stack pull that follow all
 * talk to it. State-gated per server: a warm redeploy against an unchanged
 * server skips it. A pair's server is keyed by its type too, so one an `up`
 * just resized (a reboot) is waited for again.
 *
 * The readiness budget is provider-owned (see
 * BaseProvider.CLOUD_INIT_READY_TIMEOUT_MS) — resolved the same way
 * provisionServer resolves its Provider class, via ctx.envConfig — since how
 * long cloud-init takes depends on what the provider's base image already
 * has installed. Every provider installs the latest Docker INSIDE cloud-init
 * (src/lib/iac/docker-install.js), so they all get the same long budget.
 */
async function setupServer(ctx) {
  const { state, sshKeyPath, envConfig } = ctx;
  const { setupServer: setupServerRemote, waitForDockerReady } = await import(
    '../compose/index.js'
  );
  const Provider = providerFor(envConfig);
  const timeoutMs = Provider.CLOUD_INIT_READY_TIMEOUT_MS;
  ctx.onProgress?.('Configuring servers...');
  await onEveryNode(ctx, async (node) => {
    const step = ledgerStep('compose-setup-server', node);
    const setupInputs = {
      serverIp: node.ip,
      ...(node.serverType && { serverType: node.serverType }),
    };
    if (state.shouldSkip(step, setupInputs)) return;
    state.startStep(step, setupInputs);
    await perfAsync(`${node.perf}.cloudInitReady`, async () => {
      await setupServerRemote(node.ip, sshKeyPath, timeoutMs);
      await waitForDockerReady(node.ip, sshKeyPath);
    });
    // First-boot timing (`[perf] <prefix>.boot.*`, VIBECARBON_PERF only):
    // queued now, read once the command is over (lib/deploy/boot-timing.js).
    queueBootTiming([{ ip: node.ip, prefix: node.perf }], sshKeyPath);
    state.completeStep(step, { serverIp: node.ip });
  });
}

/**
 * Get the app image onto every server. Local: start each server's pull of the
 * runtime base the project's Dockerfile names, await the one local build kicked
 * off during provisioning, then send the image by layer delta (deliverImage,
 * layer-delta.js): only the layers the server does not already hold, which on
 * a cold server is the app's own layers on top of the pulled base. Direct:
 * each server builds it via DOCKER_HOST=ssh://. Gated by `when` to local/direct
 * modes; push mode is a no-op (the servers pull from GHCR at compose-up).
 *
 * A pair's servers get the identical image under the tag their compose
 * resolves. compose-ha used to build natively on each server as well, after
 * the local build had already made the image (DO e2e 2026-11-02: a 117 s
 * two-server build fan, 51 s of it blocking compose up); vibecarbon is amd64
 * only since 2026-07-30 (platform.js).
 */
async function transferImage(ctx) {
  const { sshKeyPath, isComposeLocal, isDirectDeploy, localImageTag, projectConfig } = ctx;
  // F2: kick the image transfer off WITHOUT awaiting so it streams concurrently
  // with the two registry logins + the bundle upload (setupServerFiles) + DNS.
  // The barrier is awaitServerImages, which start-compose-stack awaits before
  // `docker compose up`: compose references the app image, so it MUST be
  // present by reconcile time (LOAD-BEARING barrier; do not remove).
  if (isComposeLocal) {
    // The base pull starts inside, before the build is awaited, so a cold
    // server holds the base by the time the delta asks what it has (ruling
    // R3). The local build was kicked off in the orchestrator in parallel with
    // provisioning; it is usually already done by now. Completion is announced
    // by the barrier spinner, not here: this promise resolves mid-flight
    // (concurrent with the bundle upload). The one local build's failure is
    // this machine's and stays unprefixed; a server's base pull or delta
    // failure names a pair's server (label).
    const { deliverComposeAppImage } = await import('../compose/app-image.js');
    ctx.transferImagePromise = Promise.all(
      composeNodes(ctx).map((node) =>
        deliverComposeAppImage({
          ip: node.ip,
          sshKeyPath,
          tag: localImageTag,
          built: ctx.composeLocalBuildPromise,
          label: node.label,
        }),
      ),
    );
  } else if (isDirectDeploy) {
    ctx.transferImagePromise = (async () => {
      const { collectComposeBuildArgs } = await import('../compose/build-args.js');
      const directBuildArgs = collectComposeBuildArgs(process.cwd(), {
        projectName: projectConfig.projectName,
      });
      await Promise.all(
        composeNodes(ctx).map(async (node) => {
          // A failure on a pair's server names it (label), loud at the barrier.
          const success = await perfAsync('deploy.image.directBuild', () =>
            buildRemote(
              node.ip,
              sshKeyPath,
              localImageTag,
              process.cwd(),
              directBuildArgs,
              ctx.dockerHubCreds,
            ),
          ).catch((err) => {
            if (!node.label) throw err;
            throw new Error(`${node.label}: ${err?.message ?? err}`, { cause: err });
          });
          if (!success) throw new Error(`${node.label ?? node.ip}: remote build failed`);
        }),
      );
    })();
  }
  // Attach a no-op rejection handler so an in-flight failure doesn't surface as
  // an unhandledRejection before the barrier attaches its await; the real throw
  // still happens at the barrier (awaiting an already-rejected promise rethrows).
  ctx.transferImagePromise?.catch(() => {});
}

/**
 * Log the server into Docker Hub so reconcile.sh's `docker compose pull` of the
 * stack's service images isn't subject to the per-IP unauthenticated pull
 * quota. State-gated on the creds fingerprint; `when` gates on creds present.
 */
/**
 * Skip-gate fingerprint for a registry token.
 *
 * This was `token.slice(0, 8)`, which carries ZERO entropy for the token
 * formats we actually see: every Docker Hub PAT begins `dckr_pat_`, so the
 * "fingerprint" was the literal constant `dckr_pat` for every token ever
 * issued (GitHub fine-grained PATs reduce to `github_p` the same way). A
 * rotated credential therefore produced an IDENTICAL gate input and the login
 * step skipped — the server kept using the revoked token, and pulls silently
 * degraded to anonymous, hitting the per-IP rate limit that the login exists
 * to avoid.
 *
 * The prefix was also plaintext token material in
 * `.vibecarbon/deploy-state-*.json`, which the comment at the GHCR call site
 * said it was trying to avoid. A real digest fixes both at once.
 *
 * @param {string|undefined} token
 * @returns {string} '' when absent, else a truncated keyed HMAC
 */
function tokenFingerprint(token) {
  if (!token) return '';
  return fingerprintSecret(token);
}

async function dockerhubLogin(ctx) {
  const { state, sshKeyPath, dockerHubCreds } = ctx;
  const { dockerLoginOnServer } = await import('../compose/index.js');
  await onEveryNode(ctx, async (node) => {
    const step = ledgerStep('compose-dockerhub-login', node);
    const dhLoginInputs = {
      serverIp: node.ip,
      registry: 'docker.io',
      user: dockerHubCreds.username,
      tokenFp: tokenFingerprint(dockerHubCreds.token),
    };
    if (state.shouldSkip(step, dhLoginInputs)) return;
    state.startStep(step, dhLoginInputs);
    await dockerLoginOnServer(node.ip, sshKeyPath, dockerHubCreds);
    state.completeStep(step, { serverIp: node.ip });
  });
}

/**
 * Make the server's ghcr.io login match the pull credential the orchestrator
 * resolved once (ctx.ghcrPull, compose/ghcr-login.js): the read:packages
 * token for a private image, no login for a public image or an image this
 * deploy builds (null). State-gated on the mode and a keyed fingerprint of the
 * token, never the token. The gate an older vibecarbon recorded (its user and
 * gh token fingerprint) has another shape and never matches, so the first
 * deploy after an upgrade runs this and replaces or removes that token.
 */
async function ghcrLogin(ctx) {
  const { state, sshKeyPath, ghcrPull = null } = ctx;
  const { ensureGhcrLoginOn } = await import('../compose/ghcr-login.js');
  await onEveryNode(ctx, async (node) => {
    const step = ledgerStep('compose-ghcr-login', node);
    const loginInputs = {
      serverIp: node.ip,
      registry: 'ghcr.io',
      mode: ghcrPull?.mode ?? 'none',
      tokenFp: ghcrPull?.mode === 'token' ? tokenFingerprint(ghcrPull.token) : 'none',
    };
    if (state.shouldSkip(step, loginInputs)) return;
    state.startStep(step, loginInputs);
    await ensureGhcrLoginOn(node.ip, sshKeyPath, ghcrPull);
    state.completeStep(step, { serverIp: node.ip });
  });
}

/**
 * Tar the rendered bundle locally, stream over SSH, extract on every server.
 * Then start each server's stack image pull (every service but `app`) in the
 * background: it needs the compose files this step just wrote, and both
 * registry logins ran before it. start-compose-stack awaits ctx.stackPullPromise
 * before reconcile (awaitServerImages), so the pulls overlap the image
 * transfer, DNS and restore-tls instead of running inside `compose up`. A warm
 * redeploy whose bundle is unchanged still starts it: the files are already
 * there, and `--policy missing` makes it a no-op when the images are present.
 *
 * Every upload settles before a failure is thrown (onEveryNode): they all read
 * the one rendered bundle, which the deploy removes once its dispatch settles.
 */
async function setupServerFiles(ctx) {
  const { state, sshKeyPath, projectConfig, imageRef, domain, services, bundlePath } = ctx;
  const { setupServerFiles: setupServerFilesRemote, pullComposeImages } = await import(
    '../compose/index.js'
  );
  const { digestDir } = await import('../digest.js');
  // Content digest of the rendered bundle. Without it the gate is blind to
  // file-content-only changes (e.g. editing docker-compose.observability.yml
  // with imageRef/domain/services unchanged): the stale bundle would never
  // re-upload and reconcile would run `docker compose up` against old server
  // files. Bug confirmed in prod 2026-07-11.
  const bundleDigest = digestDir(bundlePath);
  ctx.onProgress?.('Copying project files...');
  await onEveryNode(ctx, async (node) => {
    const step = ledgerStep('compose-setup-files', node);
    const bundleInputs = {
      serverIp: node.ip,
      projectName: projectConfig.projectName,
      imageRef,
      domain,
      services,
      bundleDigest,
    };
    if (state.shouldSkip(step, bundleInputs)) return;
    state.startStep(step, bundleInputs);
    await perfAsync('deploy.bundle.upload', () =>
      setupServerFilesRemote(node.ip, sshKeyPath, projectConfig.projectName, {
        ...services,
        domain,
        image: imageRef,
        bundlePath,
      }),
    );
    state.completeStep(step, { serverIp: node.ip });
  });
  ctx.stackPullPromise = Promise.all(
    composeNodes(ctx).map((node) =>
      pullComposeImages(node.ip, sshKeyPath, projectConfig.projectName),
    ),
  );
  // Same contract as transferImagePromise: the real throw happens at the
  // barrier (awaitServerImages); this only keeps an early failure from being
  // an unhandledRejection before that await attaches.
  ctx.stackPullPromise.catch(() => {});
}

/**
 * Write the real DNS A record (after the 0.0.0.0 warm-up write it must not
 * race), state-gated on {domain, provider, serverIp}. Throws when the provider
 * refuses the write. Silent by default: startDnsUpdate runs it in the
 * background while another step owns the spinner, so `onProgress` is its only
 * output.
 *
 * @returns {Promise<{written: boolean}>} written: false when the gate skipped it
 */
async function writeDnsRecord(ctx, { onProgress: report = () => {} } = {}) {
  const { serverIp, domain, dnsProvider, dnsZoneId, dnsToken, state, dnsWarmupPromise } = ctx;
  return writeApexRecord({
    step: 'compose-dns-update',
    domain,
    dnsProvider,
    ip: serverIp,
    state,
    dnsWarmupPromise,
    getDnsProvider: async (id) => (await import('../../dns-provider.js')).getDnsProvider(id),
    // onProgress suppresses setupSimple's own internal spinner, which would
    // fight the caller's (or, in the background, another step's) for the line.
    write: (updateDnsIp) =>
      updateDnsIp(dnsToken, dnsZoneId, domain, serverIp, { onProgress: report }),
  });
}

/**
 * Start the A-record write the moment the server IP is known, in the
 * background, so it (and the record's propagation) overlaps cloud-init instead
 * of following the bundle upload (DO e2e 2026-10-31). The same record and the
 * same gate as before; only the timing moves. update-dns, at its old place
 * before anything starts Traefik, awaits it and fails the deploy on a refused
 * write. Same `when` as update-dns.
 */
async function startDnsUpdate(ctx) {
  ctx.dnsUpdatePromise = writeDnsRecord(ctx);
  // Awaited (and thrown) by updateDns; this only keeps a refusal that lands
  // while cloud-init is still running from being an unhandledRejection.
  ctx.dnsUpdatePromise.catch(() => {});
}

/**
 * The DNS barrier before compose-up: the A record written (by startDnsUpdate's
 * background write, or now when nothing started it) and visible to public
 * resolvers, so Traefik's first ACME challenge sees real DNS. `when` gates on
 * a domain + a non-manual provider.
 */
async function updateDns(ctx) {
  const { serverIp, domain } = ctx;
  const dnsSpinner = spinner();
  dnsSpinner.start(`Pointing ${domain} → ${serverIp}...`);
  let written;
  try {
    ({ written } = await (ctx.dnsUpdatePromise ??
      writeDnsRecord(ctx, { onProgress: (m) => dnsSpinner.message(m) })));
  } catch (error) {
    dnsSpinner.stop('DNS A record not set', 1);
    throw error;
  }
  dnsSpinner.stop(
    written
      ? `DNS A record set: ${domain} → ${serverIp}`
      : `DNS A record already points ${domain} → ${serverIp}`,
  );
  // Let's Encrypt rejects the HTTP-01 challenge with "no valid A records
  // found" if its resolver sees stale or absent records, so wait for the A
  // record to be VISIBLE to public resolvers before Traefik starts. Fail-open:
  // it returns false on timeout and the deploy proceeds, since Traefik retries
  // on its own and a false abort of a healthy deploy is worse than this wait.
  // Kept on p.spinner (not the progress.js wrapper): the wrapper's spinner()
  // forwards no args, so it would drop `{ indicator: 'timer' }`.
  const { waitForDNSPropagation } = await import('../../dns-propagation.js');
  const waitSpinner = spinner({ indicator: 'timer' });
  waitSpinner.start(`Waiting for ${domain} to resolve to ${serverIp}`);
  const dnsPropagated = await perfAsync('deploy.dns.waitForPropagation', () =>
    waitForDNSPropagation(domain, serverIp, 120_000),
  );
  waitSpinner.stop(
    dnsPropagated
      ? `DNS resolves: ${domain} → ${serverIp}`
      : `DNS propagation timed out, proceeding anyway`,
  );
}

/**
 * Refuse a server whose database the retired stack made (tables, no
 * migration ledger): the app's baseline would fail on it after the old
 * services are gone. Runs before the bundle upload and the image transfer,
 * so a refusal leaves every server exactly as it was. One read per server.
 */
async function checkDbLedger(ctx) {
  const { sshKeyPath, projectConfig } = ctx;
  const { assertDbMadeByThisStack } = await import('../compose/db-ledger-preflight.js');
  ctx.onProgress?.('Checking the databases were made by this stack...');
  await perfAsync('deploy.compose.checkDbLedger', () =>
    assertDbMadeByThisStack(
      composeNodes(ctx).map((node) => node.ip),
      sshKeyPath,
      projectConfig.projectName,
      { perfName: 'deploy.compose.serverFloors' },
    ),
  );
}

/**
 * wal-g WRITE-GUARD: the wal-g role file on each server, its role
 * (walg-role.js). A pair's servers share one S3 prefix (so the standby can
 * READ the primary's base backups); `standby` makes wal-archive.sh and
 * compose-backup.sh no-op there, so it never WRITES into it (split-brain
 * guard). Before start-compose-stack, so each db's first start reads it;
 * after setup-server-files, which made /opt/<project>. The role is never in
 * .env (compose-role-not-in-dotenv-census.test.ts).
 */
async function writeNodeRoles(ctx) {
  const { sshKeyPath, projectConfig } = ctx;
  const { writeComposeWalgRole } = await import('../walg-role.js');
  await onEveryNode(ctx, (node) =>
    perfAsync(`${node.perf}.writeNodeRoles`, () =>
      writeComposeWalgRole({
        ip: node.ip,
        sshKeyPath,
        projectName: projectConfig.projectName,
        role: node.role,
      }),
    ),
  );
}

/** Reconcile the Compose stack (`docker compose pull` + `up -d`) on the VPS. */
async function startComposeStack(ctx) {
  await awaitServerImages(ctx);
  await startNodeStack(ctx, composeNodes(ctx)[0]);
}

/**
 * Wait for the app to report its migrations applied and its super admin
 * ready (one /api/health probe), on the primary. The app applies
 * db/migrations at startup, then creates the admin from ADMIN_EMAIL /
 * ADMIN_PASSWORD in the bundled .env. Shipped-bug guard: a deploy once
 * reported success with no admin, shipping a prod app the operator couldn't
 * log into. FATAL on failure (waitForAdminReady throws with the app's log
 * tail; mirrors k3s.js's awaitAppAdminReady). A standby's app needs no wait
 * of its own: its database is a replica, so the admin row arrives with
 * replication.
 */
async function waitAdminReady(ctx) {
  const { sshKeyPath, projectConfig } = ctx;
  const [primary] = composeNodes(ctx);
  const { waitForAdminReady } = await import('../compose/index.js');
  ctx.onProgress?.('Waiting for the app to report its super admin ready...');
  const result = await perfAsync(`${primary.perf}.waitAdminReady`, () =>
    waitForAdminReady(primary.ip, sshKeyPath, projectConfig.projectName),
  );
  p.log.success(result.message);
}

/**
 * The two ground-truth audits against the live database once the app has
 * migrated it: RLS (rls-audit.js) and wal-g backups (walg-audit.js), each of
 * which FAILS the deploy. On the primary: a standby is a replica of the same
 * catalog, and its wal-g probe skips itself (walg-audit.js). Shipped-bug
 * guard: they used to ride inside the deploy's own migration runner, which the
 * app's startup migrations replaced; they must not be lost with it.
 */
async function auditDatabase(ctx) {
  const { sshKeyPath, projectConfig } = ctx;
  const [primary] = composeNodes(ctx);
  const { runDatabaseAudits } = await import('../compose/index.js');
  ctx.onProgress?.('Auditing the primary database (RLS, backups)...');
  await perfAsync(`${primary.perf}.databaseAudits`, () =>
    runDatabaseAudits(primary.ip, sshKeyPath, projectConfig.projectName),
  );
}

/**
 * restore-tls: put the last validated snapshot from the backups bucket into
 * the primary's Traefik acme.json when it has no apex certificate
 * (compose/tls-restore.js holds the rule). The CA is the one the
 * bundle wrote into the server .env (ACME_CA_SERVER), the same value
 * verify-tls records. Prints one info line and never fails the deploy.
 */
async function restoreTlsSnapshot(ctx) {
  let result;
  let line;
  try {
    const { domain, sshKeyPath, projectConfig, environment } = ctx;
    const { restoreComposeTls, tlsRestoreLine } = await import('../compose/tls-restore.js');
    line = tlsRestoreLine;
    const { caSlug } = await import('../tls-snapshot.js');
    result = await perfAsync('deploy.tls.restore', () =>
      restoreComposeTls({
        ip: composeNodes(ctx)[0].ip ?? null,
        sshKeyPath,
        projectName: projectConfig.projectName,
        domain,
        envName: environment,
        ca: caSlug(readOperatorVar('ACME_CA_SERVER').value ?? ''),
        // The backups bucket at its own region and endpoint.
        s3Config: backupStorageConfig(ctx.s3Config, ctx.backupS3Config),
      }),
    );
  } catch {
    // Fixed phrase: the error could come from anywhere in the restore path.
    p.log.info('TLS certificate not restored (restore errored). Traefik requests a new one.');
    return;
  }
  p.log.info(line(result, ctx.domain));
}

/**
 * Install the scheduled wal-g backup cron on every server. A standby's cron is
 * a guarded no-op until promoted; installing it there means the survivor keeps
 * backing up after a failover. Shipped-bug guard: a fresh compose deploy used
 * to collect backupConfig but never schedule a backup. A cron-install failure
 * must NOT fail an already-healthy deploy: each server's is a warning naming
 * it.
 */
async function setupBackupCron(ctx) {
  const { sshKeyPath, projectConfig, backupConfig } = ctx;
  const { setupComposeBackupCron } = await import('../compose/index.js');
  ctx.onProgress?.('Installing the backup cron...');
  await Promise.all(
    composeNodes(ctx).map(async (node) => {
      try {
        await perfAsync(`${node.perf}.backupCron`, async () =>
          setupComposeBackupCron(node.ip, sshKeyPath, projectConfig.projectName, backupConfig, {
            domain: ctx.domain,
          }),
        );
      } catch (err) {
        p.log.warn(
          `Scheduled backup cron install failed${node.label ? ` on ${node.label}` : ''} ` +
            `(deploy still succeeded): ${err?.message ?? err}`,
        );
      }
    }),
  );
}

/**
 * Open the deploy's state backend before an HA pair's two engines reach it.
 * See `openStateBackend`.
 */
async function openHaStateBackend(ctx) {
  const { openStateBackend } = await import('../../iac/index.js');
  await perfAsync('deploy.ha.stateBackend.open', () => openStateBackend(ctx.stateBackend));
}

export const EFFECTS = {
  noop: async () => {},
  // both HA deploy tiers, before their fan-out
  openStateBackend: openHaStateBackend,
  // compose deploy tiers: each runs on every server (compose's one, compose-ha's pair)
  provisionServer,
  setupServer,
  transferImage,
  dockerhubLogin,
  ghcrLogin,
  setupServerFiles,
  persistProvisionedServer,
  startDnsUpdate,
  updateDns,
  checkDbLedger,
  writeNodeRoles,
  startComposeStack,
  waitAdminReady,
  auditDatabase,
  restoreTlsSnapshot,
  setupBackupCron,
  // every tier's last gates: verify-health, verify-tls, snapshot-tls
  ...GATE_EFFECTS,
  // compose-ha's own: both regions, replication, the standby's stack, the pair's record
  ...COMPOSE_HA_EFFECTS,
  // k8s deploy tier (single k3s cluster — wraps deployK3s)
  ...K8S_EFFECTS,
  // k8s-ha deploy tier (two k3s clusters + WireGuard replication)
  ...K8S_HA_EFFECTS,
};
