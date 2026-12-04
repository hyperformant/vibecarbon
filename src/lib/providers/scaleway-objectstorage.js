/**
 * Scaleway Object Storage (S3-compatible) Provider
 *
 * Endpoint/region maps over S3CompatibleProvider (s3-base.js). REGIONS are
 * storage regions (`fr-par`); a compute zone maps by dropping its ordinal
 * (zoneToS3Region). Only regions behind ScalewayProvider.REGIONS are mapped.
 *
 * No `S3_SIGNING_REGION` override (unlike Linode and Vultr): Scaleway signs
 * with its own region and accepts CreateBucket's LocationConstraint
 * (s3-signing-region census). Storage uses the compute key pair; its
 * "preferred Project" must be the deploy's Project. Why: docs/decisions/2026-08-09-scaleway-needs-a-dedicated-project-and-a-policy-bound-application-key.md
 *
 * API Documentation: https://www.scaleway.com/en/docs/object-storage/
 */

import { S3CompatibleProvider } from './s3-base.js';

/**
 * Derive a Scaleway Object Storage REGION from a compute ZONE by stripping
 * the trailing AZ ordinal (`fr-par-1` → `fr-par`, `nl-ams-2` → `nl-ams`).
 * Total and pure: a non-zone input comes back unchanged. The single home
 * of the zone→region derivation (resolveS3Region below and the e2e sweep
 * both use it) — deliberately NOT a lookup table, the derivation is
 * structural (SDK zone regex `^[a-z]{2}-[a-z]{3,7}-[0-9]{1,2}$`).
 * @param {string} zone
 * @returns {string}
 */
export function zoneToS3Region(zone) {
  return String(zone ?? '').replace(/-\d+$/, '');
}

export class ScalewayObjectStorageProvider extends S3CompatibleProvider {
  /** A new bucket answers from its first request here, so nothing waits. */
  static bucketQuietMs = 0;

  // R2: a one-bucket key needs org-wide IAM write on the deploy key, a privilege escalation, so the app shares it.
  static appKeyScoping = 'none';
  /** Why the app shares the infra key, in `status` (describeAppStorageAccess). */
  static appKeySharedCause = 'a one-bucket key needs org-wide IAM write on the deploy key';

  /**
   * The IAM key pair is bound to a Project (its preferred Project for Object
   * Storage), not to a region: the same key signs for fr-par and nl-ams
   * (scaleway docs-content, IAM, using API keys with Object Storage).
   */
  static keyRegions = 'all';

  static ENDPOINTS = {
    'fr-par': 'https://s3.fr-par.scw.cloud',
    'nl-ams': 'https://s3.nl-ams.scw.cloud',
  };

  // Region slug → human description (same shape as the sibling S3 REGIONS
  // maps). Keys are S3-client region strings AND embed themselves in their
  // endpoint hostname (s3-provider-contract pins both).
  static REGIONS = {
    'fr-par': 'Paris, France',
    'nl-ams': 'Amsterdam, Netherlands',
  };

  /**
   * Resolve the S3 region for a given deployment region: the zone-strip
   * derivation first, identity for already-region inputs, and the default
   * region for anything unknown (total on unknown/''/undefined —
   * s3-provider-contract pins this).
   * @param {string} deployRegion - compute zone (fr-par-1) or S3 region
   * @returns {string}
   */
  static resolveS3Region(deployRegion) {
    const stripped = zoneToS3Region(deployRegion);
    if (ScalewayObjectStorageProvider.ENDPOINTS[stripped]) return stripped;
    return 'fr-par';
  }
}
