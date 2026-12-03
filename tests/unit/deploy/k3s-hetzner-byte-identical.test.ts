/**
 * Hetzner's k8s renders with its static private IPs.
 *
 * The registry and API refs (`10.0.1.1`) and the node image (`ubuntu-26.04`)
 * are data: `infraOutputs.masterPrivateIp` and `ProviderClass.OS_IMAGE`,
 * because DigitalOcean's VPC cannot pin private IPs the way Hetzner's Pulumi
 * program does. Hetzner's program still exports the static `10.0.1.1`, and
 * every call site defaults to it when a caller (deployK3s on state from
 * before the outputs existed) passes none, so both paths must render the
 * same autoscaler config.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({
  lastBuildLocalImageOptions: null as Record<string, unknown> | null,
}));

// buildAppImage delegates to buildLocalImage (src/lib/deploy/image.js) for
// the actual `docker build` shell-out — mocked here so the pin exercises
// ONLY buildAppImage's own contribution (the options it passes), without
// needing a real Dockerfile/docker daemon.
vi.mock('../../../src/lib/deploy/image.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    buildLocalImage: vi.fn(async (_projectDir: string, options: Record<string, unknown>) => {
      H.lastBuildLocalImageOptions = options;
      return {
        tag: `${options.tagPrefix ?? 'vibecarbon-local'}/proj:abc1234-20260101000000`,
        gitSha: 'abc1234',
        isDirty: false,
      };
    }),
  };
});

const { renderCarbonAutoscalerConfig, buildAppImage } = await import(
  '../../../src/lib/deploy/k8s/k3s.js'
);
const { HetznerProvider } = await import('../../../src/lib/providers/hetzner.js');

describe('M3 Task 2 — Hetzner byte-identical pin', () => {
  beforeEach(() => {
    H.lastBuildLocalImageOptions = null;
  });

  it('renderCarbonAutoscalerConfig(HetznerProvider): the 10.0.1.1 default and an explicit masterPrivateIp render the same config', async () => {
    const args = {
      k3sVersion: 'v1.37.2+k3s1',
      k3sToken: 'deadbeefcafe1234567890abcdef',
      clusterName: 'acme-prod',
      environment: 'prod',
      providerId: 'hetzner',
      ProviderClass: HetznerProvider,
      region: 'nbg1',
      workerServerType: 'cx23',
      minWorkers: 1,
      maxWorkers: 4,
    };
    // deployK3s on state from before the outputs existed passes no
    // masterPrivateIp; after, it passes Hetzner's exported static 10.0.1.1.
    const implicit = await renderCarbonAutoscalerConfig(args);
    expect(await renderCarbonAutoscalerConfig({ ...args, masterPrivateIp: '10.0.1.1' })).toBe(
      implicit,
    );
    const pool = JSON.parse(implicit).nodeGroups['worker-pool'];
    expect(pool.image).toBe('ubuntu-26.04');
    // A worker joins the master's API and pulls from its registry at 10.0.1.1.
    expect(pool.cloudInit).toContain('REGISTRY_IP=10.0.1.1\n');
    expect(pool.cloudInit).toContain('K3S_URL="https://10.0.1.1:6443"');
  });

  it('buildAppImage names no registry; the Hetzner registry ref is still 10.0.1.1:5000', async () => {
    // The build now starts before the cluster exists, so it tags for no
    // registry (buildLocalImage's vibecarbon-local default) and
    // deliverAppImage retags it with the master's private IP. Hetzner's
    // program exports the static 10.0.1.1, so the ref the pods run is the
    // same bytes as before.
    const built = await buildAppImage('/tmp/proj', 'proj', false, undefined);
    expect(H.lastBuildLocalImageOptions?.tagPrefix).toBeUndefined();
    const { registryImageTag } = await import('../../../src/lib/deploy/k8s/image-delivery.js');
    expect(registryImageTag(built.tag, '10.0.1.1')).toBe(
      '10.0.1.1:5000/proj:abc1234-20260101000000',
    );
  });
});
