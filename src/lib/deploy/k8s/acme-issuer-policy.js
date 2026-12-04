/**
 * Single-ACME-issuer policy constants: only the cluster in the primary role
 * holds an ACME-issued Certificate. A standby can never pass HTTP-01 and
 * would spend the 5 failed validations per hostname per hour the promoted
 * cluster then shares.
 *
 *   - Deploy (applyK3sManifests): a standby renders issuerRef as
 *     STANDBY_SELFSIGNED_ISSUER and stamps the real issuer into
 *     PROMOTE_ISSUER_ANNOTATION (the primary too).
 *   - Promote (failover.js promoteAcmeIssuer): after the DNS flip, patch
 *     issuerRef back from the annotation; the reconverge redeploy then
 *     re-runs the deploy half per the swapped roles.
 *
 * The ClusterIssuer: carbon/k8s/infra/cert-manager-resources/cluster-issuer-standby-selfsigned.yaml
 * Why: docs/decisions/2026-08-28-one-certificate-issuer-per-ha-environment.md
 */

import { STANDBY_SELFSIGNED_ISSUER } from '../tls-issuer-names.js';

// The local, contention-free issuer a pilot-standby's Certificates use.
export { STANDBY_SELFSIGNED_ISSUER };

/**
 * Annotation carrying the environment's real ACME ClusterIssuer name
 * (pickIssuerName's output) — what the failover promote patches issuerRef
 * back to.
 */
export const PROMOTE_ISSUER_ANNOTATION = 'vibecarbon.dev/promote-issuer';

/**
 * The deploy-owned Certificates the promote half may touch, as
 * `{namespace, name}`: the same blast-radius doctrine as the ACME
 * watchdog's DEPLOY_OWNED_CERTIFICATES (a user's own cert-manager resources
 * are none of our business). One, since one certificate per name; the
 * promote half still skips not-found quietly.
 */
export const PROMOTABLE_CERTIFICATES = Object.freeze([
  { namespace: 'vibecarbon', name: 'vibecarbon-tls' },
]);
