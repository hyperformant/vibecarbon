/**
 * Vultr Object Storage (S3-compatible) Provider
 *
 * Endpoint/region maps over S3CompatibleProvider (s3-base.js). REGIONS are
 * cluster slugs (`<cluster>.vultrobjects.com`), not compute ids (`ord` stores
 * in `chi3`); only clusters near our compute REGIONS are mapped.
 *
 * Keys are minted per subscription, and a subscription is one cluster, so
 * `VULTR_STORAGE_REGION` is in effect required (vultr-guided-setup.js
 * records it with the keys); resolveS3Region only suggests a default.
 *
 * API Documentation: https://www.vultr.com/api/ (object-storage section)
 */

import { S3CompatibleProvider } from './s3-base.js';

export class VultrObjectStorageProvider extends S3CompatibleProvider {
  /** A new bucket answers from its first request here, so nothing waits. */
  static bucketQuietMs = 0;

  // R2: one key pair per subscription and policies apply to everyone, so the app shares it.
  static appKeyScoping = 'none';
  /** Why the app shares the infra key, in `status` (describeAppStorageAccess). */
  static appKeySharedCause = 'one key pair per subscription, no per-bucket keys';

  /**
   * Keys belong to one subscription, and a subscription is one cluster: GET
   * /v2/object-storage/{id} gives one cluster_id, one s3_hostname and that
   * subscription's s3_access_key (vultr.com/api). Every other cluster
   * answers 403 for any bucket (see the header), so only the store's own is
   * asked.
   */
  static keyRegions = 'own';

  /**
   * SIGNING region for every S3 client this class builds — same seam as
   * LinodeObjectStorageProvider.S3_SIGNING_REGION (s3-base getClient /
   * findBucketRegion honor it; pinned by s3-signing-region.test.ts).
   * Live-probed 2026-08-08 against a real ewr1 subscription: Vultr's RGW
   * rejects the SDK-injected CreateBucket LocationConstraint
   * (`ewr1` → InvalidLocationConstraint) and accepts the omitted form
   * (us-east-1 signing). Same Ceph class as Linode.
   * @type {string}
   */
  static S3_SIGNING_REGION = 'us-east-1';

  static ENDPOINTS = {
    ewr1: 'https://ewr1.vultrobjects.com',
    chi3: 'https://chi3.vultrobjects.com',
    lax1: 'https://lax1.vultrobjects.com',
    ams1: 'https://ams1.vultrobjects.com',
    sjc1: 'https://sjc1.vultrobjects.com',
    sgp1: 'https://sgp1.vultrobjects.com',
    lhr1: 'https://lhr1.vultrobjects.com',
    syd1: 'https://syd1.vultrobjects.com',
  };

  // Cluster slug → human description (city of the hosting compute region).
  static REGIONS = {
    ewr1: 'New Jersey, USA',
    chi3: 'Chicago, USA',
    lax1: 'Los Angeles, USA',
    ams1: 'Amsterdam, Netherlands',
    sjc1: 'Silicon Valley, USA',
    sgp1: 'Singapore',
    lhr1: 'London, United Kingdom',
    syd1: 'Sydney, Australia',
  };

  // Compute region id → default cluster suggestion (live cluster listing
  // 2026-08-08). NOTE `ord` → `chi3`: hostname prefixes are not region ids.
  static COMPUTE_TO_S3 = {
    ewr: 'ewr1',
    ord: 'chi3',
    lax: 'lax1',
    ams: 'ams1',
    sjc: 'sjc1',
    sgp: 'sgp1',
    lhr: 'lhr1',
    syd: 'syd1',
  };

  /**
   * Resolve the S3 region for a given deployment region — the compute →
   * cluster map first, identity for already-cluster-slug inputs, and the
   * default cluster for anything unknown (total on unknown/''/undefined —
   * s3-provider-contract pins this). Operators pin their subscription's
   * actual cluster via VULTR_STORAGE_REGION (see the class doc).
   * @param {string} deployRegion
   * @returns {string}
   */
  static resolveS3Region(deployRegion) {
    const mapped = VultrObjectStorageProvider.COMPUTE_TO_S3[deployRegion];
    if (mapped) return mapped;
    if (VultrObjectStorageProvider.ENDPOINTS[deployRegion]) return deployRegion;
    return 'ewr1';
  }
}
