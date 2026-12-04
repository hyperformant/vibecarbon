import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The in-cluster registry has NO object-storage dependency. It is a transport
 * cache (every deploy builds and pushes its own image), so it runs on the
 * master's local disk (hostPath; the pod is pinned there for hostPort), with
 * no bucket credentials or public egress. Its S3 backend once failed every
 * hetzner k8s push with a 500 on Object Storage weather (run 33332292268):
 * the fix for weather on a removable dependency is removing it, not a retry.
 */

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const read = (rel: string) => readFileSync(`${ROOT}/${rel}`, 'utf-8');

describe('the in-cluster registry has no object-storage dependency', () => {
  const manifest = read('carbon/k8s/base/registry/local-registry.yaml');

  it('no S3 storage driver, env, or credentials anywhere in the manifest', () => {
    expect(manifest).not.toMatch(/REGISTRY_STORAGE_S3/);
    expect(manifest).not.toMatch(/value:\s*s3\b/);
    // No secretKeyRef at all — the pod needs no credentials of any kind.
    expect(manifest).not.toMatch(/secretKeyRef/);
  });

  it('image layers persist on the master node disk (hostPath), not emptyDir', () => {
    // emptyDir loses the cache on every pod restart; hostPath survives it.
    // The Deployment is already pinned to the master (nodeSelector for
    // hostPort placement), so the volume rides the same pin.
    expect(manifest).toMatch(/hostPath:/);
    expect(manifest).toMatch(/DirectoryOrCreate/);
    // Config shape, not prose — the history comment may name emptyDir.
    expect(manifest).not.toMatch(/emptyDir\s*:/);
  });

  it('the NetworkPolicy grants the registry no public egress', () => {
    // Filesystem backend = no outbound calls at all. The old S3 arm allowed
    // 443 to 0.0.0.0/0 from a pod holding bucket-wide credentials.
    expect(manifest).not.toMatch(/cidr:\s*0\.0\.0\.0\/0/);
  });

  it('the VPC S3-egress overlay carries no arm for the registry', () => {
    // Selector shape, not prose — the tombstone comment may name the file.
    const vpc = read('carbon/k8s/base/s3-egress-vpc/s3-egress-vpc.yaml');
    expect(vpc).not.toMatch(/app:\s*local-registry/);
  });
});
