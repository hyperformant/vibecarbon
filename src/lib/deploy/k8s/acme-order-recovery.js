/**
 * Recovery for terminally-failed cert-manager ACME issuance.
 *
 * cert-manager v1.21.3 can mark an Order Errored for good (a 403
 * orderNotReady when two Orders share one Boulder order, cert-manager#8960),
 * and its own retry waits at least an hour. The repair deletes the failed
 * CertificateRequest and clears `lastFailureTime` on the Certificate, since
 * the backoff keys off that stamp. The cause is logged first: the repair
 * deletes the Challenge that holds Let's Encrypt's reason.
 * Why: docs/decisions/2026-08-11-a-terminally-failed-acme-order-is-named-then-repaired.md
 */

import { rowFor } from '../../runtime-floors.js';
import { explainOrderFailure } from './acme-challenges.js';

/**
 * `Order.status.state` values that cert-manager never transitions out of on
 * its own. Mirrors the State constants in pkg/apis/acme/v1/types_order.go
 * (valid / ready / pending / processing are all live states; these three are
 * the dead ends).
 */
export const TERMINAL_ORDER_STATES = Object.freeze(['errored', 'invalid', 'expired']);

/**
 * `CertificateRequest` Ready=False reasons that are terminal. Mirrors
 * CertificateRequestReasonFailed / CertificateRequestReasonDenied in
 * pkg/apis/certmanager/v1/types_certificaterequest.go — "Pending" is the
 * live one and must never appear here.
 */
export const TERMINAL_REQUEST_REASONS = Object.freeze(['Failed', 'Denied']);

/** Read a condition off a cert-manager status block. */
function condition(item, type) {
  return (item?.status?.conditions || []).find((c) => c?.type === type) || null;
}

/**
 * Everything a thrown kubectl failure might carry its diagnosis in.
 * runCommandAsync rejects with an Error whose `message` is the wrapper and
 * whose `stderr` holds what kubectl actually said, so both have to be read.
 */
function errorText(err) {
  if (!err) return '';
  const parts = [
    err instanceof Error ? err.message : String(err),
    err?.stderr?.toString?.() ?? '',
    err?.stdout?.toString?.() ?? '',
  ];
  return parts.filter(Boolean).join('\n');
}

/** Name of the owner of `item` with the given kind, or null. */
function ownerNamed(item, kind) {
  const ref = (item?.metadata?.ownerReferences || []).find((o) => o?.kind === kind);
  return ref?.name || null;
}

/**
 * Find Certificates whose issuance is parked in a state cert-manager will
 * not leave without help.
 *
 * Takes the `items` array of a
 * `kubectl get certificate,certificaterequest,order -A -o json` and walks
 * ownership downward (Certificate → CertificateRequest → Order) so a finding
 * always carries the exact resource names a recovery has to act on.
 *
 * A Certificate that is already Ready=True is never reported, even if a
 * stale errored Order from a previous revision is still lying around — that
 * one is harmless history, not a live outage.
 *
 * @param {Array<Record<string, any>>} items
 * @returns {Array<{namespace: string, certificate: string, request: string|null,
 *   order: string|null, state: string|null, reason: string}>}
 */
export function findTerminalAcmeFailures(items) {
  const byKind = (kind) =>
    (items || []).filter((i) => i?.kind === kind && i?.metadata?.name && i?.metadata?.namespace);

  const certificates = byKind('Certificate');
  const requests = byKind('CertificateRequest');
  const orders = byKind('Order');

  const findings = [];
  for (const cert of certificates) {
    const ready = condition(cert, 'Ready');
    if (ready?.status === 'True') continue;

    const ns = cert.metadata.namespace;
    const certName = cert.metadata.name;
    // Requests this Certificate owns, newest revision last. The revision
    // annotation is authoritative; fall back to name order so a request
    // missing the annotation still sorts deterministically.
    const owned = requests
      .filter((r) => r.metadata.namespace === ns && ownerNamed(r, 'Certificate') === certName)
      .sort((a, b) => {
        const rev = (r) =>
          Number(r?.metadata?.annotations?.['cert-manager.io/certificate-revision'] ?? 0);
        return rev(a) - rev(b) || String(a.metadata.name).localeCompare(String(b.metadata.name));
      });

    for (const req of owned) {
      const reqReady = condition(req, 'Ready');
      const order = orders.find(
        (o) =>
          o.metadata.namespace === ns && ownerNamed(o, 'CertificateRequest') === req.metadata.name,
      );
      const orderState = order?.status?.state ?? null;
      const orderTerminal = orderState != null && TERMINAL_ORDER_STATES.includes(orderState);
      const requestTerminal =
        reqReady?.status === 'False' && TERMINAL_REQUEST_REASONS.includes(reqReady?.reason);
      if (!orderTerminal && !requestTerminal) continue;

      // Prefer the Order's own reason — it carries the ACME problem
      // document (the "orderNotReady ... already processing" text), which is
      // the line an operator actually needs. The request message is a
      // wrapper around it.
      const reason = order?.status?.reason || reqReady?.message || `order in "${orderState}" state`;
      findings.push({
        namespace: ns,
        certificate: certName,
        request: req.metadata.name,
        order: order?.metadata?.name ?? null,
        state: orderState,
        reason,
      });
    }
  }
  return findings;
}

/**
 * Un-stick one finding.
 *
 * Idempotent, in order: delete the failed CertificateRequest (its Order goes
 * with it), then null `lastFailureTime` and `failedIssuanceAttempts` on the
 * Certificate's status by merge patch, which skips the one-hour backoff and
 * leaves a Certificate that never failed.
 *
 * @param {object} args
 * @param {{namespace: string, certificate: string, request: string|null}} args.finding
 * @param {(argv: string[]) => Promise<string>} args.runKubectl
 * @returns {Promise<string[][]>} the argv of each command actually run
 */
export async function recoverTerminalAcmeFailure({ finding, runKubectl }) {
  const ran = [];
  const run = async (argv) => {
    ran.push(argv);
    await runKubectl(argv);
  };
  if (finding.request) {
    await run([
      '-n',
      finding.namespace,
      'delete',
      'certificaterequest',
      finding.request,
      '--ignore-not-found',
    ]);
  }
  try {
    await run([
      '-n',
      finding.namespace,
      'patch',
      'certificate',
      finding.certificate,
      '--type=merge',
      '--subresource=status',
      '-p',
      JSON.stringify({ status: { lastFailureTime: null, failedIssuanceAttempts: null } }),
    ]);
  } catch (err) {
    // `kubectl patch --subresource` is the kubectl floor. On an older client the
    // request delete above still happened, so issuance WILL retry — just not
    // until cert-manager's one-hour backoff elapses, long after any budget we
    // hold. That is a materially different outcome from "the patch failed",
    // so name it rather than letting it read as a generic kubectl error.
    if (/unknown flag:\s*--subresource/i.test(errorText(err))) {
      throw new Error(
        `clearing the issuance-failure backoff on ${finding.namespace}/${finding.certificate} ` +
          `requires kubectl >= ${rowFor('kubectl-patch-subresource').min} (this client has no \`patch --subresource\`). The failed ` +
          `CertificateRequest was deleted, so cert-manager will reissue; but only after its ` +
          `~1h backoff, not within this deploy. Upgrade kubectl to recover in-deploy.`,
        { cause: err },
      );
    }
    throw err;
  }
  return ran;
}

/**
 * `<namespace>/<name>` of every Certificate this deploy creates and therefore
 * owns: one, since one certificate per name. The
 * watchdog READS the whole cluster (a foreign Certificate racing ours for the
 * same ACME order is exactly the kind of thing we want in the log), but it
 * only ever WRITES to these.
 *
 * The write is destructive (it deletes a CertificateRequest), so the blast
 * radius has to be a list we can point at, not "whatever the finder returned".
 * A user's own cert-manager Certificates, or an operator's, live in the same
 * cluster and are none of our business: repairing one would delete a resource
 * we did not create, on a schedule the user never asked for.
 */
export const DEPLOY_OWNED_CERTIFICATES = Object.freeze(['vibecarbon/vibecarbon-tls']);

/**
 * The one Certificate whose Secret terminates TLS for the apex the health
 * probe fetches (`carbon/k8s/base/traefik/`). Only this one may stop the
 * probe: it is the only Certificate whose failure PROVES the probed URL can
 * never serve. Any other owned Certificate would be repaired and logged, but
 * never abort the deploy.
 */
export const PROBED_APEX_CERTIFICATE = 'vibecarbon/vibecarbon-tls';

/**
 * Build the watchdog the public health probe polls with.
 *
 *   - `none`: nothing we own is terminal, or anything went wrong. It fails
 *     open (a catch-all around the poll): never the reason a deploy fails.
 *   - `recovered`: failures cleared; the probe keeps polling.
 *   - `abort`: only once `PROBED_APEX_CERTIFICATE` has used its
 *     `maxRecoveries` (per Certificate, kept in the closure) and is still
 *     terminal, so the caller reports the ACME reason instead of waiting.
 *
 * Each terminal failure is logged as `[acme-watchdog] order <name> failed:
 * <cause>` (explainOrderFailure) before any repair deletes the evidence.
 *
 * @param {object} args
 * @param {(argv: string[]) => Promise<string>} args.runKubectl
 * @param {number} [args.maxRecoveries] repairs attempted per Certificate
 * @param {(msg: string) => void} [args.log]
 * @param {readonly string[]} [args.repairable] `ns/name` keys we may write to
 * @param {string} [args.abortOn] the `ns/name` key allowed to stop the probe
 * @returns {() => Promise<{action: 'none'|'recovered'|'abort', findings?: any[], reason?: string}>}
 */
export function createAcmeIssuanceWatchdog({
  runKubectl,
  maxRecoveries = 2,
  log = () => {},
  repairable = DEPLOY_OWNED_CERTIFICATES,
  abortOn = PROBED_APEX_CERTIFICATE,
}) {
  /** @type {Map<string, number>} */
  const attempts = new Map();
  /** Foreign Certificates already reported — log each once, not every poll. */
  const reportedForeign = new Set();
  const owned = new Set(repairable);
  // A logger that throws must not take the deploy with it (LOW-2).
  const safeLog = (msg) => {
    try {
      log(msg);
    } catch {
      /* a broken logger is not a deploy failure */
    }
  };
  const keyOf = (f) => `${f.namespace}/${f.certificate}`;

  /**
   * One compact line naming why a finding failed (acme-challenges.js,
   * explainOrderFailure): `order <name> failed: <cause>`. A request that
   * failed before it had an Order carries its own message. Never throws.
   */
  async function explain(f, items) {
    if (!f.order) {
      const cause = f.reason || 'reason unavailable: the request has no Order and no message';
      return {
        found: Boolean(f.reason),
        cause,
        line: `[acme-watchdog] request ${f.request} failed: ${cause}`,
      };
    }
    const { found, cause } = await explainOrderFailure({
      items,
      namespace: f.namespace,
      order: f.order,
      runKubectl,
    });
    return { found, cause, line: `[acme-watchdog] order ${f.order} failed: ${cause}` };
  }

  async function pollOnce() {
    let findings;
    /** @type {Array<Record<string, any>>} */
    let items;
    try {
      // Challenges ride along: when an Order fails, the reason Let's Encrypt
      // gave is on its Challenge (acme-challenges.js), and the Challenge is
      // gone once the failed request below is deleted.
      const raw = await runKubectl([
        'get',
        'certificate,certificaterequest,order,challenge',
        '--all-namespaces',
        '-o',
        'json',
      ]);
      items = JSON.parse(raw)?.items ?? [];
      findings = findTerminalAcmeFailures(items);
    } catch (err) {
      // No kubeconfig, API server not reachable, malformed JSON — none of
      // these are a reason to fail a deploy that might still converge.
      safeLog(`[acme-watchdog] state check skipped: ${errorText(err).split('\n')[0]}`);
      return { action: 'none' };
    }
    if (findings.length === 0) return { action: 'none' };

    // Foreign Certificates: report once, never touch. If one of these is
    // racing us for a shared ACME order, this line is the evidence.
    for (const f of findings.filter((x) => !owned.has(keyOf(x)))) {
      if (reportedForeign.has(keyOf(f))) continue;
      reportedForeign.add(keyOf(f));
      safeLog(
        `[acme-watchdog] ${keyOf(f)} is terminally failed (state="${f.state}") but is NOT ` +
          `deploy-owned, reporting only, not repairing: ${f.reason}`,
      );
      safeLog((await explain(f, items)).line);
    }

    const ours = findings.filter((f) => owned.has(keyOf(f)));
    if (ours.length === 0) return { action: 'none' };

    // Abort only for the Certificate that actually terminates the probed
    // apex, and only once it has spent its whole repair budget.
    const stuckApex = ours.find(
      (f) => keyOf(f) === abortOn && (attempts.get(keyOf(f)) ?? 0) >= maxRecoveries,
    );
    if (stuckApex) {
      // The cause, when the cluster or the controller log names one, in place
      // of cert-manager's wording: for an Order a failed Challenge turned
      // invalid that wording ends in `order is in "invalid" state: `.
      const why = await explain(stuckApex, items);
      return {
        action: 'abort',
        findings: [stuckApex],
        reason:
          `cert-manager issuance for ${keyOf(stuckApex)} is terminally failed ` +
          `after ${maxRecoveries} recovery attempts` +
          (stuckApex.order ? ` (order ${stuckApex.order}, state "${stuckApex.state}")` : '') +
          `: ${why.found ? why.cause : stuckApex.reason}`,
      };
    }

    let attempted = 0;
    for (const f of ours) {
      const key = keyOf(f);
      const used = attempts.get(key) ?? 0;
      if (used >= maxRecoveries) {
        // Budget spent on a non-apex cert. Nothing more to do
        // for it, and it must not stop the probe — the apex may still land.
        continue;
      }
      attempts.set(key, used + 1);
      attempted++;
      safeLog(
        `[acme-watchdog] ${key} is terminally failed (${f.order ? `order ${f.order} ` : ''}state="${f.state}"): ${f.reason}`,
      );
      // WHY, before the delete below takes the Order and its Challenges (and
      // so the reason) with it.
      safeLog((await explain(f, items)).line);
      safeLog(
        `[acme-watchdog] recovering ${key}, deleting failed request ${f.request} and clearing the issuance-failure backoff (attempt ${used + 1}/${maxRecoveries})`,
      );
      try {
        await recoverTerminalAcmeFailure({ finding: f, runKubectl });
      } catch (err) {
        // A failed repair still consumed an attempt — that is what bounds
        // the loop. The next poll retries; the one after that escalates.
        safeLog(`[acme-watchdog] recovery of ${key} failed: ${errorText(err).split('\n')[0]}`);
      }
    }
    // Nothing left to try: everything we own has spent its budget and none of
    // it is the apex. Stay quiet and let the probe run its own course.
    if (attempted === 0) return { action: 'none' };
    return { action: 'recovered', findings: ours };
  }

  return async function pollAcmeIssuance() {
    // Structural fail-open (LOW-2): whatever goes wrong in there — a thrown
    // logger, an unexpected resource shape, a bug of ours — the probe keeps
    // its own schedule and the deploy keeps its own verdict.
    try {
      return await pollOnce();
    } catch (err) {
      safeLog(`[acme-watchdog] poll failed, continuing: ${errorText(err).split('\n')[0]}`);
      return { action: 'none' };
    }
  };
}
