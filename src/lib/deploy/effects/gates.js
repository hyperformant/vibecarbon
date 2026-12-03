/**
 * The deploy's last two gates, each defined once and run as the same plan
 * steps by every tier (deploy-plan.js), after the app is up and before the
 * final save:
 *
 *   - verify-health (verifyHealth): the app answers /api/health, or the
 *     deploy fails (`deploy.health.probe`);
 *   - verify-tls (verifyTlsReady): does the domain serve a trusted
 *     certificate (`deploy.tls.ready`)? A deploy reports its TLS state,
 *     trusted or pending; it never waits out a CA and never fails on one.
 *     snapshot-tls (snapshotTls) then saves the trusted certificate to the
 *     backups bucket (`deploy.tls.snapshot`).
 *
 * What each gate asks is its runtime's (tier-registry), and these are the
 * only differences between the tiers:
 *
 *   - compose, compose-ha: the health probe asks the app on the role primary
 *     over SSH (localhost:3000 inside the app container, so neither DNS nor a
 *     certificate still issuing can hold it; 3 minutes), and an unhealthy app
 *     fails the deploy with the containers' states and log tail. A pending
 *     TLS names the Traefik log tail; the server's tls-retry cron retries
 *     issuance, and manual DNS gets the short first look. The snapshot copies
 *     acme.json from the primary.
 *   - k8s, k8s-ha: the health probe asks the public URL (DNS, the ingress and
 *     the app together, certificate verification off; 20 minutes for a cold
 *     cluster), so it needs a domain, and an unhealthy app fails the deploy
 *     with a dump of the cluster. The TLS look runs the ACME issuance
 *     watchdog on the cluster serving the domain, cert-manager retries
 *     issuance, and the snapshot copies Secret/vibecarbon-tls from that
 *     cluster.
 *
 * The TLS look is one probe for every tier (tls-ready.js waitForTrustedTls:
 * a TLS handshake with full verification, resolved through public DNS).
 */
import { existsSync } from 'node:fs';
import { relative } from 'node:path';
import * as p from '@clack/prompts';
import { backupStorageConfig } from '../../backups-bucket.js';
import { progressLog, spinner } from '../../cli/progress.js';
import { link } from '../../colors.js';
import { runCommandAsync } from '../../command.js';
import { resolveKubeconfigPath } from '../../kubeconfig.js';
import { readOperatorVar } from '../../operator-env.js';
import { perfAsync } from '../../perf.js';
import { VC_COMPOSE } from '../compose/command.js';
import {
  checkReissueAfterRestore,
  createAcmeIssuanceWatchdog,
  k8sTlsIdentity,
  liveK8sTlsSecretSerial,
  quietKubectl,
  snapshotK8sTlsSecret,
} from '../k8s/index.js';
import { fetchPublicDomain, publicCurlResolveArgs } from '../public-domain-probe.js';
import { isK8sTier } from '../tier-registry.js';
import {
  probeTlsTrustOnce,
  TLS_FIRST_LOOK_BUDGET_MS,
  TLS_READY_MANUAL_BUDGET_MS,
  tlsVerdict,
  waitForTrustedTls,
} from '../tls-ready.js';
import { caSlug, normalizeSerial } from '../tls-snapshot.js';

/** The compose gates' server: the one compose server, or compose-ha's role primary. */
const composePrimaryIp = (ctx) => ctx.serverIp ?? ctx.primary?.ip ?? null;

/** The kubeconfig of the cluster serving the domain: single k8s's, or k8s-ha's role primary's. */
const servingKubeconfig = (ctx) =>
  resolveKubeconfigPath(process.cwd(), ctx.environment, ctx.envConfig).path;

/**
 * The health gate, every tier: wait for the app to answer /api/health
 * (`deploy.health.probe`). A healthy app is one line; an unhealthy one fails
 * the deploy the runtime's way (see the file header).
 */
async function verifyHealth(ctx) {
  const k8s = isK8sTier(ctx.tier);
  // The public probe needs a URL: a k8s deploy without a domain has none.
  if (k8s && !ctx.domain) return;
  const s = spinner({ indicator: 'timer' });
  s.start(
    k8s
      ? `Probing ${link(`https://${ctx.domain}/api/health`)} ...`
      : 'Waiting for app to start serving requests',
  );
  let health;
  try {
    health = await perfAsync('deploy.health.probe', () =>
      k8s
        ? // TLS verification off: a certificate still issuing must not hold
          // this gate (p99 cold k8s-ha = 8-12 min; warm <60s). The trust
          // verdict is the TLS gate's.
          probePublicHealth(ctx.domain, { timeoutMs: 1_200_000, verifyTls: false })
        : probeComposeApp(ctx),
    );
  } catch (err) {
    s.stop('App health probe errored', 1);
    throw err;
  }
  if (health.ok) {
    s.stop(`App is serving requests (HTTP ${health.status})`);
    return;
  }
  // k8s: the cluster dump, then a throw (failPublicProbe never returns).
  if (k8s) await failPublicProbe(ctx, s, health);
  s.stop(`App not serving requests (status: ${health.status})`, 1);
  p.log.error(
    `Deploy produced an unhealthy app (probe status: ${health.status}):\n${health.details}`,
  );
  // A throw, not process.exit(1): the deploy's finally blocks (the bundle's
  // removal, the deploy log's flush) run, and the CLI still exits 1.
  throw new Error(`App health probe failed: status ${health.status}`);
}

/**
 * The compose health probe: the app's own /api/health on the role primary
 * (via localhost + Host header), bypassing DNS and TLS. A healthy deploy
 * must yield a 2xx; otherwise `details` holds the container states and log
 * tail (compose/index.js verifyAppHealth).
 */
async function probeComposeApp(ctx) {
  const { verifyAppHealth } = await import('../compose/index.js');
  const health = await verifyAppHealth(
    composePrimaryIp(ctx),
    ctx.sshKeyPath,
    ctx.projectConfig.projectName,
    { domain: ctx.domain },
  );
  return { ...health, ok: health.healthy };
}

/**
 * Probe the public /api/health endpoint to verify the app is reachable
 * over the internet: the k8s health gate.
 *
 * K8s cold deploys need a generous budget: after the GHA workflow returns,
 * cert-manager may still be finishing cert issuance, DNS may be
 * propagating, and the ingress may be picking up new routes. The DNS warmup
 * record (0.0.0.0) to real IP swap propagates through Cloudflare's edge in
 * 1-3 min (TTL=auto = 5 min worst case). The old 10-min budget tripped on
 * the cold tail (observed 2026-04-25 batch run #1, k8s standalone and k8s-ha
 * both failed at the probe); 20 min covers the p99 cold path, and warm
 * rollouts still finish in <60s.
 *
 * When `ACME_CA_SERVER` is set to a Let's Encrypt staging URL (e2e
 * tests, dev envs avoiding LE rate limits), cert-manager issues a cert
 * signed by the LE Staging CA which Node's default trust store does not
 * include. fetchPublicDomain's trust store is the system roots PLUS the
 * vendored LE staging roots (src/lib/deploy/staging-ca.js), so verification
 * stays on wherever it is on, and an actually-broken chain still fails.
 *
 * `verifyTls: false` is the ONE verification opt-out, and only the k8s
 * health gate passes it: it asks whether the app answers from the public
 * internet, while the trust verdict is the TLS gate's (verifyTlsReady), which
 * probes with full verification and records a miss as TLS pending. A chain is
 * never silently passed. Everything else (SNI, public DNS) is the same in
 * both gates (publicProbeConnect).
 *
 * Returns `{ ok: true, status }` on first 2xx, or a structured failure
 * descriptor on timeout, never null. Capturing last-status and last-error
 * lets the caller throw with actionable context (e.g. "lastStatus=503 over
 * 120 attempts" tells you ingress is up but app is failing) instead of the
 * old opaque null which made the error message default to whatever stderr
 * tail the runner happened to scrape (the 2026-04-27 morning matrix's k8s
 * timeout surfaced as a CSP header dump because of this exact gap).
 */
async function probePublicHealth(
  domain,
  { timeoutMs = 60_000, intervalMs = 10_000, verifyTls = true } = {},
) {
  const url = `https://${domain}/api/health`;
  const deadline = Date.now() + timeoutMs;
  let firstAttempt = true;
  let attempts = 0;
  let lastStatus = null;
  let lastErrorClass = null;
  let lastErrorMessage = null;
  let lastErrorCause = null;
  // The probe runs IMMEDIATELY after we (re)write the DNS record, so the
  // system resolver may hold a stale entry for the name, worst of all a
  // NEGATIVE one: any query made while the record didn't exist (a prior
  // teardown window, a failure diagnostic's curl) is cached as NXDOMAIN for
  // the zone's SOA minimum TTL (an hour on Hetzner DNS) by systemd-resolved
  // and most home routers, and the probe then ENOTFOUNDs for its whole
  // budget against a healthy deploy (e4 2026-08-28: 118 attempts while
  // 1.1.1.1 served the record the entire time). fetchPublicDomain resolves
  // through public DNS on every attempt (public-domain-probe.js, the one
  // path every probe of the app's domain takes), with SNI pinned to the
  // domain and the shared trust policy.
  // Periodic progress logging: every 5 attempts, write a one-line summary
  // of the most recent failure class + lastStatus to stderr. Without this,
  // the only signal we get from a 5-min probe is the FINAL outcome, which
  // tells us nothing about whether the early failures were DNS-related,
  // TCP-refused, or app-side 5xx. iter-perfwave2 analysis: k8s-ha probe
  // hits exactly 300s = 30 × 10s (DNS TTL match suspicious), but with no
  // per-attempt visibility we can't distinguish "DNS cached for 300s" from
  // "ACME issuance pending for 300s" from "app slow to converge".
  const startTime = Date.now();
  const logProgress = () => {
    const elapsedSec = Math.round((Date.now() - startTime) / 1000);
    const lastSig = lastStatus
      ? `lastStatus=${lastStatus}`
      : lastErrorCause
        ? `lastError=${lastErrorClass}/${lastErrorCause}`
        : lastErrorClass
          ? `lastError=${lastErrorClass}`
          : 'no-response-yet';
    // Route through progressLog: the caller wraps probePublicHealth in an active
    // spinner ("Probing https://…/api/health"), and this every-5-attempts line
    // would otherwise shred that spinner's cursor line. progressLog updates the
    // spinner message when one is up, else falls back to console.error verbatim.
    progressLog(`[probe] ${url} attempt=${attempts} elapsed=${elapsedSec}s ${lastSig}`);
  };
  while (Date.now() < deadline) {
    if (!firstAttempt) await new Promise((r) => setTimeout(r, intervalMs));
    firstAttempt = false;
    attempts++;
    try {
      const res = await fetchPublicDomain(
        url,
        { method: 'GET', signal: AbortSignal.timeout(8_000) },
        { verifyTls },
      );
      lastStatus = res.status;
      if (res.ok) return { ok: true, status: String(res.status), attempts };
    } catch (err) {
      // Capture failure class + short message so the eventual throw can
      // say *why* the probe never reached 2xx. Common patterns:
      //   - TimeoutError → ingress not routing or pod hung
      //   - TypeError "fetch failed" → DNS or TCP refused
      // Undici nests the actual reason in err.cause (e.g. ENOTFOUND,
      // ECONNREFUSED, EAI_AGAIN, UND_ERR_SOCKET). The wrapper "fetch
      // failed" is useless without it, so capture the cause's name+message
      // so we can distinguish DNS failure from TCP refused from TLS
      // handshake failure without re-running the matrix.
      lastErrorClass = err?.name ?? 'Unknown';
      lastErrorMessage = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      const cause = err && typeof err === 'object' && 'cause' in err ? err.cause : null;
      if (cause) {
        const causeName = cause?.name ?? cause?.code ?? 'UnknownCause';
        const causeMsg = (cause instanceof Error ? cause.message : String(cause)).slice(0, 200);
        lastErrorCause = `${causeName}: ${causeMsg}`;
      }
    }
    if (attempts % 5 === 0) logProgress();
  }
  return {
    ok: false,
    attempts,
    timeoutMs,
    lastStatus,
    lastErrorClass,
    lastErrorMessage,
    lastErrorCause,
    url,
  };
}

/**
 * One-line summary of a failed probePublicHealth run.
 *
 * @param {object|null|undefined} probeResult
 * @returns {string}
 */
function probeFailureReason(probeResult) {
  const r = probeResult ?? {};
  if (r.lastStatus) {
    return `last HTTP status ${r.lastStatus} after ${r.attempts} attempts over ${Math.round((r.timeoutMs ?? 0) / 1000)}s`;
  }
  if (r.lastErrorClass) {
    return `${r.lastErrorClass}: ${r.lastErrorMessage}${r.lastErrorCause ? ` (cause: ${r.lastErrorCause})` : ''} (${r.attempts} attempts)`;
  }
  return 'never connected';
}

/**
 * A failed k8s health probe: the one-line reason as the spinner's stop, a
 * dump of the cluster, the reason again as the last line on both streams,
 * then the throw that fails the deploy.
 */
async function failPublicProbe(ctx, s, probeResult) {
  const { domain, environment, envConfig } = ctx;
  // Build a concise one-line failure summary as the spinner stop text
  // AND as the first line of the diagnostic dump below. The runner
  // captures the stderr tail as the step's error message; if this
  // line is the most recent error-level emission, the runner's
  // failure attribution will say WHAT went wrong (last status, last
  // network error class) instead of just dumping curl HEAD response
  // headers, which was the 2026-04-27 morning matrix's "[unknown]
  // CSP header dump" failure mode.
  const reason = probeFailureReason(probeResult);
  s.stop(`Public health probe failed against ${link(`https://${domain}/api/health`)}; ${reason}`);
  // Capture diagnostics inline so a CI run failure surfaces the
  // root cause without requiring a follow-up `vibecarbon diagnose`.
  // The cluster is about to be destroyed by the test runner; once
  // it's gone, kubectl probes return nothing. We spawn each tool via
  // runCommandAsync (array argv, no shell): domain and environment come
  // from validated config, but we still avoid shell-string interp.
  try {
    const { path: kubeconfig, candidates: kubeconfigCandidates } = resolveKubeconfigPath(
      process.cwd(),
      environment,
      envConfig,
    );
    // Run each tool via runCommandAsync. Capture stderr alongside stdout
    // (kubectl prints errors to stderr; without merging we get the
    // useless first line of err.message, as observed 2026-04-26 run #5
    // where every kubectl probe surfaced as "(kubectl failed: Command
    // failed: kubectl ...)" with no actual diagnostic).
    const safeRun = async (cmd, argv) => {
      try {
        const output = await runCommandAsync([cmd, ...argv], {
          silent: true,
          timeout: 30_000,
        });
        return output.trim();
      } catch (err) {
        const stdout = err?.stdout?.toString?.()?.trim() ?? '';
        const stderr = err?.stderr?.toString?.()?.trim() ?? '';
        const tail = [stdout, stderr].filter(Boolean).join('\n').slice(0, 2000);
        return `(${cmd} failed exit=${err?.status ?? '?'}):\n${tail || (err instanceof Error ? err.message : String(err))}`;
      }
    };
    const dig = await safeRun('dig', ['+short', domain, '@1.1.1.1']);
    const kcExists = existsSync(kubeconfig);
    // One kubectl read through the deploy's kubeconfig, or the line the
    // dump shows in its place when there is none.
    const kube = (argv, skipped = '(skipped: no kubeconfig)') =>
      kcExists ? safeRun('kubectl', ['--kubeconfig', kubeconfig, ...argv]) : skipped;
    // ALL namespaces, not just `vibecarbon`: a vibecarbon-only dump
    // cannot show a Certificate elsewhere (a leftover or a user's own)
    // racing ours for the same ACME order, exactly the ambiguity that
    // made the 2026-08-11 e3 post-mortem harder than it needed to be.
    const certs = await kube(
      ['get', 'certificate,certificaterequest,order,challenge', '--all-namespaces', '-o', 'wide'],
      `(kubeconfig not present at ${kubeconfig}, checked ${kubeconfigCandidates.join(', ')})`,
    );
    const events = await kube(['get', 'events', '-n', 'vibecarbon', '--sort-by=.lastTimestamp']);
    // Trim events to the most recent 30 lines.
    const recentEvents = events.split('\n').slice(-30).join('\n');
    // Direct curl probes surface the actual TLS/HTTP error from the
    // public side (cert-manager not yet issued, traefik not routing,
    // app 503, etc.). curl exits non-zero on connect/TLS errors so we
    // route through safeRun. -k skips cert validation: we want the
    // body even if origin's cert is staging or self-signed. Pinned to
    // the public answer (--resolve), like every probe of the domain:
    // an unpinned curl asks the system resolver, which may hold a stale
    // NXDOMAIN, and caches one more if the record is not there yet.
    const curlPin = await publicCurlResolveArgs(domain);
    const curlVerbose = await safeRun('curl', [
      '-skvI',
      '--max-time',
      '10',
      ...curlPin,
      `https://${domain}/api/health`,
    ]);
    const curlPodIp = await safeRun('curl', [
      '-skv',
      '--max-time',
      '10',
      '--http1.1',
      ...curlPin,
      `https://${domain}/api/health`,
    ]);
    // Pods + endpoints + app logs. When traefik returns a 19-byte
    // "404 page not found" but everything in cert-manager is green,
    // the cause is almost always "service `app` has zero endpoints
    // because all app pods are NotReady". Capturing pod state +
    // endpoints + the app pod's stdout (where the readiness probe
    // failure logs live: `Readiness check failed: { error: ... }`)
    // turns "deploy probe got 404" from a riddle into a directly
    // actionable error.
    const pods = await kube(['get', 'pods', '-n', 'vibecarbon', '-o', 'wide']);
    const endpoints = await kube(['get', 'endpoints', '-n', 'vibecarbon']);
    // App pod logs (last 100 lines). If multiple replicas, this picks
    // by deployment selector, same as `kubectl logs deploy/app`.
    const appLogs = await kube([
      'logs',
      'deployment/app',
      '-n',
      'vibecarbon',
      '--tail=100',
      '--all-containers',
    ]);
    p.log.error(
      `Deploy completed but the app is not serving traffic.\n` +
        `\n--- DNS (dig +short ${domain}) ---\n${dig || '(empty)'}\n` +
        `\n--- cert-manager state (all namespaces) ---\n${certs}\n` +
        `\n--- Pods (vibecarbon ns) ---\n${pods}\n` +
        `\n--- Service endpoints (vibecarbon ns) ---\n${endpoints}\n` +
        `\n--- App pod logs (last 100) ---\n${appLogs}\n` +
        `\n--- Recent events (last 30) ---\n${recentEvents}\n` +
        `\n--- curl -kvI https://${domain}/api/health (HEAD) ---\n${curlVerbose}\n` +
        `\n--- curl -kv https://${domain}/api/health (GET) ---\n${curlPodIp}\n`,
    );
  } catch (diagErr) {
    // The serving cluster's file, from the project: k8s-ha has no
    // kubeconfig-<env>, and none lives under ~/.
    const kubeconfig = relative(process.cwd(), servingKubeconfig(ctx));
    p.log.error(
      `Deploy completed but the app is not serving traffic. Check:\n` +
        `  - DNS: dig +short ${domain}\n` +
        `  - Pods: kubectl --kubeconfig ${kubeconfig} get pods -A\n` +
        `  - Certs: kubectl --kubeconfig ${kubeconfig} get certificate -n vibecarbon\n` +
        `(Auto-diagnostic capture failed: ${diagErr instanceof Error ? diagErr.message : String(diagErr)})`,
    );
  }
  // Emit the structured probe reason as the VERY LAST line on BOTH
  // stdout and stderr so the e2e runner's failure-tail capture
  // grabs it regardless of which stream wins. An earlier version
  // wrote it to stderr only, but the runner's `detail = stdoutClean
  // || stderrClean` prefers stdout, where @clack's p.log.error
  // wrote a CSP header dump from the curl -kvI diagnostic, masking
  // the structured reason in matrix attributions. Writing to both
  // streams costs nothing and guarantees the runner sees it as the
  // last line.
  const failLine = `\nFAIL: public health probe never reached 2xx; ${reason}\n`;
  console.error(failLine);
  console.log(failLine);
  // Throw rather than process.exit(1): process.exit aborts before
  // the deploy-logger's stream flushes, so the entire diagnostic
  // dump above is silently lost from the .vibecarbon/logs/ file.
  // (RCA from k8s-ha probe failure 2026-04-30: detail log ended
  // mid-spinner with no diagnostic preserved.) withDeployLog's
  // catch path writes the error trace, awaits the file close, then
  // re-throws, so the deploy still exits non-zero, but with a
  // self-contained log.
  throw new Error(`Public health probe failed: ${reason}`);
}

/**
 * cert-manager's ACME issuance watchdog over one cluster
 * (acme-order-recovery.js): repairs a terminally failed Order in place, or
 * ends the TLS look with the ACME problem as its reason. Fails open.
 */
const acmeWatchdog = (kubeconfig) =>
  createAcmeIssuanceWatchdog({
    runKubectl: async (argv) =>
      (
        await runCommandAsync(['kubectl', '--kubeconfig', kubeconfig, ...argv], {
          silent: true,
          timeout: 30_000,
        })
      ).trim(),
    log: (msg) => progressLog(msg),
  });

/**
 * The TLS gate, every tier. THE RULE: a deploy reports its TLS state; it
 * does not wait out a CA. Issuance runs asynchronously (Traefik's ACME from
 * start-compose-stack on, cert-manager from the manifest apply), so this
 * looks for a trusted apex certificate for one first-look window
 * (waitForTrustedTls) and then sets ctx.tlsState, trusted or pending, which
 * the orchestrator's final save persists as envConfig.tls. It never fails the
 * deploy: a pending state is one warning that names the cause and who retries
 * (the server's tls-retry cron, carbon/backup/tls-retry.sh, or cert-manager)
 * and points at `vibecarbon status`. Skipped without a domain (the step's
 * when).
 */
async function verifyTlsReady(ctx) {
  const { domain, dnsProvider } = ctx;
  const k8s = isK8sTier(ctx.tier);
  const managedDns = Boolean(dnsProvider) && dnsProvider !== 'manual';
  const kubeconfig = k8s ? servingKubeconfig(ctx) : null;
  // The CA the deploy asked for, which failover and scale pick a snapshot by,
  // never a guess: the cluster's issuer, or the ACME_CA_SERVER the bundle
  // wrote into the server .env (unset is prod).
  const ca = k8s
    ? k8sTlsIdentity({ projectDir: process.cwd(), domain }).ca
    : caSlug(readOperatorVar('ACME_CA_SERVER').value ?? '');
  const tlsSpinner = spinner({ indicator: 'timer' });
  tlsSpinner.start(`Waiting for ${domain} to serve a trusted TLS certificate`);
  const result = await perfAsync('deploy.tls.ready', () =>
    waitForTrustedTls(domain, {
      // Manual DNS gets a shorter courtesy window when nothing has proven the
      // domain points here yet (see tls-ready.js). k8s's health gate asked
      // the public URL, so there it has.
      budgetMs: managedDns || k8s ? TLS_FIRST_LOOK_BUDGET_MS : TLS_READY_MANUAL_BUDGET_MS,
      onProgress: (msg) => tlsSpinner.message(msg),
      onPoll: kubeconfig && existsSync(kubeconfig) ? acmeWatchdog(kubeconfig) : undefined,
    }),
  );
  const checkedAt = new Date().toISOString();
  if (result.trusted) {
    tlsSpinner.stop(
      `TLS certificate trusted (issued within ${Math.round(result.elapsedMs / 1000)}s)`,
    );
    ctx.tlsState = { state: 'trusted', checkedAt, ca };
    return;
  }
  tlsSpinner.stop('TLS pending: the domain does not serve a trusted certificate yet');
  // Name the cause in the warning itself: on a compose server the ACME error
  // lives in Traefik's log. Manual DNS skips it, since the usual cause there
  // is a domain that does not point here yet.
  const ip = composePrimaryIp(ctx);
  let traefikLogTail = '';
  if (!k8s && managedDns && ip && ctx.sshKeyPath) {
    const { sshRunAsync } = await import('../compose/index.js');
    traefikLogTail =
      (await sshRunAsync(
        ip,
        ctx.sshKeyPath,
        `cd /opt/${ctx.projectConfig.projectName} && ${VC_COMPOSE} logs --tail=60 traefik 2>&1 | tail -40`,
        { timeout: 15_000, ignoreError: true },
      )) || '';
  }
  const verdict = tlsVerdict({
    trusted: false,
    managedDns,
    reason: result.reason,
    served: result.served,
    traefikLogTail,
    fixHint: k8s
      ? ''
      : `Check that ${domain} resolves to this server and that port 80 is reachable from the internet, because Let's Encrypt validates the certificate over HTTP-01 on port 80. The Traefik log tail below shows the failure.`,
  });
  ctx.tlsState = { state: 'pending', checkedAt, reason: verdict.reason, ca };
  // Manual DNS on compose ("deploy first, point DNS after"): the server waits
  // until the domain points at it, then retries for 24 hours; past that only
  // a deploy re-arms the retries (setupComposeBackupCron clears the counter).
  const retries = k8s
    ? 'In the background, cert-manager keeps retrying issuance.'
    : managedDns
      ? 'The server retries issuance every 30 minutes.'
      : `Once ${domain} points at this server, it retries issuance every 30 minutes for 24 hours.`;
  const rearm =
    k8s || managedDns
      ? ''
      : 'If it still has no certificate after that, this restarts the retries:\n' +
        `  vibecarbon deploy ${ctx.environment}\n`;
  p.log.warn(
    `TLS pending: ${domain} does not serve a trusted certificate yet (${verdict.reason}). ` +
      `The app is deployed. ${retries} Run \`vibecarbon status\` to follow it.\n` +
      `${rearm}${verdict.detail}`,
  );
}

/**
 * snapshot-tls, every tier: once verify-tls found the domain trusted, save
 * its certificate to the backups bucket (at the bucket's own region and
 * endpoint, backupStorageConfig) now instead of at the next scheduled backup.
 * Never fails the deploy: a failure is one warning, and the next scheduled
 * backup saves it.
 */
async function snapshotTls(ctx) {
  if (isK8sTier(ctx.tier)) {
    await snapshotK8sTls({
      domain: ctx.domain,
      environment: ctx.environment,
      projectName: ctx.projectConfig.projectName,
      kubeconfig: servingKubeconfig(ctx),
      s3Config: ctx.s3Config,
      backupS3Config: ctx.backupS3Config,
      // Set by the cluster deploy when it restored Secret/vibecarbon-tls.
      tlsRestoredAt: ctx.primaryResult?.tlsRestoredAt ?? null,
    });
    return;
  }
  // The server's backup/tls-snapshot.sh, with all its guards.
  try {
    const { snapshotComposeTlsNow } = await import('../compose/tls-restore.js');
    await perfAsync('deploy.tls.snapshot', () =>
      snapshotComposeTlsNow({
        ip: composePrimaryIp(ctx),
        sshKeyPath: ctx.sshKeyPath,
        projectName: ctx.projectConfig.projectName,
      }),
    );
  } catch (err) {
    p.log.warn(
      `TLS certificate snapshot not saved (${err.message}). The deploy still succeeded, and the next scheduled backup saves it.`,
    );
  }
}

/**
 * The k8s snapshot of a trusted domain: the serving cluster's
 * Secret/vibecarbon-tls is saved as the env's snapshot (its public serial is
 * logged). One certificate per name: a trusted domain must serve the very
 * certificate Secret/vibecarbon-tls holds, since that is the one the snapshot
 * and every restore cover; a different served serial is one warning (another
 * certificate for the same name is loaded in Traefik). On a deploy whose
 * restore wrote Secret/vibecarbon-tls (`tlsRestoredAt`), it also runs the
 * one-shot re-issue check (tls-reissue-watch.js): a CertificateRequest
 * created after the restore is one warning with cert-manager's reason. Never
 * throws. `deps` are test seams.
 *
 * @param {{ domain: string, environment: string, projectName: string,
 *   kubeconfig: string, s3Config?: object,
 *   backupS3Config?: import('../../backups-bucket.js').BackupsTarget | null,
 *   tlsRestoredAt?: string|null, deps?: object }} args
 */
export async function snapshotK8sTls({
  domain,
  environment,
  projectName,
  kubeconfig,
  s3Config,
  backupS3Config,
  tlsRestoredAt = null,
  deps = {},
}) {
  const kubeconfigExists = deps.kubeconfigExists ?? existsSync;
  const identity = deps.identity ?? k8sTlsIdentity;
  const kubectlFor =
    deps.kubectlFor ?? ((path) => quietKubectl({ ...process.env, KUBECONFIG: path }));
  const snapshot = deps.snapshot ?? snapshotK8sTlsSecret;
  const servedSerial =
    deps.servedSerial ?? (async (d) => (await probeTlsTrustOnce(d)).serialNumber ?? null);
  const secretSerial = deps.secretSerial ?? liveK8sTlsSecretSerial;
  const reissueCheck = deps.reissueCheck ?? checkReissueAfterRestore;
  if (!kubeconfigExists(kubeconfig)) {
    p.log.warn(
      `TLS certificate snapshot not saved (no kubeconfig at ${kubeconfig}). The deploy still succeeded, and the next scheduled backup saves it.`,
    );
    return;
  }
  const { dnsNames, ca } = identity({ projectDir: process.cwd(), domain });
  const saved = await perfAsync('deploy.tls.snapshot', () =>
    snapshot({
      s3Config: backupStorageConfig(s3Config, backupS3Config),
      projectName,
      envName: environment,
      ca,
      dnsNames,
      runKubectl: kubectlFor(kubeconfig),
    }),
  );
  if (!saved?.ok) {
    p.log.warn(
      `TLS certificate snapshot not saved (${saved?.reason ?? 'unknown'}). The deploy still succeeded, and the next scheduled backup saves it.`,
    );
  } else if (saved.serial) {
    p.log.info(`TLS certificate snapshot saved (serial ${saved.serial}).`);
  }
  await warnOnServedSerialMismatch({
    domain,
    environment,
    readServed: () => servedSerial(domain),
    readSecret: () => secretSerial(kubectlFor(kubeconfig)),
  });
  if (tlsRestoredAt) {
    await reissueCheck({
      restoredAt: tlsRestoredAt,
      domain,
      environment,
      runKubectl: kubectlFor(kubeconfig),
      warn: (message) => p.log.warn(message),
    });
  }
}

/**
 * Warn when `domain` serves another certificate than Secret/vibecarbon-tls
 * holds. Both serials are public. Silent when either cannot be read: an
 * unread serial proves nothing either way. Never throws.
 *
 * @param {{ domain: string, environment: string,
 *   readServed: () => Promise<string|null>, readSecret: () => Promise<string|null> }} args
 */
async function warnOnServedSerialMismatch({ domain, environment, readServed, readSecret }) {
  let served = '';
  let secret = '';
  try {
    [served, secret] = (await Promise.all([readServed(), readSecret()])).map(normalizeSerial);
  } catch {
    return;
  }
  if (!served || !secret || served === secret) return;
  p.log.warn(
    `${domain} serves certificate serial ${served}, but Secret vibecarbon-tls holds serial ${secret}. ` +
      'Traefik has a second certificate for this name, so a restored certificate may not be the one your domain serves. ' +
      `Run \`vibecarbon diagnose ${environment}\` and look for another Certificate or TLS Secret that covers ${domain}.`,
  );
}

export const GATE_EFFECTS = { verifyHealth, verifyTlsReady, snapshotTls };
