/**
 * Which lifecycle step proves the observability add-on, per mode. A k8s-ha
 * pilot-light standby never installs observability, so right after failover
 * the promoted cluster has no Grafana and `/admin/grafana/*` falls through to
 * the app's SPA: k8s-ha proves it at `reconverge-deploy`. compose-ha's standby
 * runs the full stack with add-ons, so it proves it at verify-failover.
 */

import type { VerificationResult } from './types.js';

/** Every check runObservabilityChecks reports, in its order. */
export const OBSERVABILITY_CHECK_NAMES = [
  'grafana_route_protected',
  'grafana_health',
  'prometheus_targets',
] as const;

export type ObservabilityStepPlan =
  | { kind: 'off' }
  | { kind: 'run' }
  | { kind: 'skip'; reason: string };

const PILOT_LIGHT_OBSERVABILITY_SKIP_REASON =
  'k8s-ha pilot-light design: the standby never installs observability, so the ' +
  'cluster failover promoted has no Grafana or Prometheus yet. These checks run ' +
  'after reconverge-deploy, the redeploy that makes it a full primary.';

/**
 * What a verification step does with the observability checks.
 * `off` when the feature is not enabled; `skip` (with the reason recorded on
 * each check) for k8s-ha verify-failover; `run` everywhere else.
 */
export function observabilityPlanForStep(
  stepName: string,
  mode: string,
  features: readonly string[],
): ObservabilityStepPlan {
  if (!features.includes('observability')) return { kind: 'off' };
  if (stepName === 'verify-failover' && mode === 'k8s-ha') {
    return { kind: 'skip', reason: PILOT_LIGHT_OBSERVABILITY_SKIP_REASON };
  }
  return { kind: 'run' };
}

/** Whether `reconverge-deploy` must prove observability was restored. */
export function provesObservabilityAfterReconverge(
  mode: string,
  features: readonly string[],
): boolean {
  return mode === 'k8s-ha' && features.includes('observability');
}

/** One `skip` result per observability check, each carrying the reason. */
export function observabilitySkipResults(reason: string): VerificationResult[] {
  return OBSERVABILITY_CHECK_NAMES.map((checkName) => ({
    checkName,
    status: 'skip' as const,
    details: { skipped: true, reason },
  }));
}

// Structural mirrors of the check seams, so this module stays importable by
// unit tests without pulling the check modules' network code.
interface AdminSession {
  result: VerificationResult;
  jar?: unknown;
}

export interface PostReconvergeObservabilityDeps<Jar> {
  /**
   * waitForGrafanaReady from checks/grafana-ready.ts, run before anything is
   * probed from outside: the reconverge is the promoted cluster's first
   * observability apply, so Grafana boots from an empty volume and its route
   * falls through to the app until the pod is Ready.
   */
  waitReady?: () => Promise<VerificationResult>;
  /** adminSignIn from checks/app-functional.ts. */
  signIn: (
    domain: string,
    email: string,
    password: string,
  ) => Promise<AdminSession & { jar?: Jar }>;
  /** runObservabilityChecks from checks/feature-observability.ts. */
  runChecks: (opts: {
    appDomain: string;
    isCompose: boolean;
    adminJar?: Jar;
    adminUnavailableReason?: string;
    attempts?: number;
  }) => Promise<VerificationResult[]>;
}

/**
 * Sign in as the super admin afresh (the verify-failover session belongs to a
 * step that may be long gone) and run the observability checks against the
 * reconverged primary, once Grafana is Ready (waitReady). Returns grafana_ready,
 * auth_admin_login, then the observability results. Missing credentials are a FAIL here, not a skip: this is the only
 * place k8s-ha proves Grafana after a failover, and a skip would let the run
 * go green without that proof.
 */
export async function runPostReconvergeObservability<Jar>(
  opts: {
    domain: string;
    adminEmail?: string;
    adminPassword?: string;
    /** Authenticated-read attempts; Grafana may still be warming up. */
    attempts?: number;
  },
  deps: PostReconvergeObservabilityDeps<Jar>,
): Promise<VerificationResult[]> {
  if (!opts.adminEmail || !opts.adminPassword) {
    return [
      {
        checkName: 'auth_admin_login',
        status: 'fail',
        errorMessage:
          'ADMIN_EMAIL/ADMIN_PASSWORD not found in .env.local: cannot prove reconverge-deploy restored Grafana and Prometheus',
      },
    ];
  }
  // A Grafana that never became Ready within its own startup allowance is
  // the finding; probing a route it cannot serve would only report the app's
  // page instead.
  const ready = deps.waitReady ? await deps.waitReady() : null;
  if (ready && ready.status !== 'pass') return [ready];
  const session = await deps.signIn(opts.domain, opts.adminEmail, opts.adminPassword);
  const obs = await deps.runChecks({
    appDomain: opts.domain,
    isCompose: false,
    adminJar: session.jar,
    adminUnavailableReason: session.jar
      ? undefined
      : 'auth_admin_login failed after reconverge-deploy',
    attempts: opts.attempts,
  });
  return [...(ready ? [ready] : []), session.result, ...obs];
}
