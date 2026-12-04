/**
 * No kube-system workload a master installs can need two schedulable nodes.
 *
 * A pilot-light standby (master plus a db node tainted dedicated=db:NoSchedule,
 * no workers) has ONE schedulable node, and so has any primary scaled to 0
 * workers. A workload asking for two replicas with REQUIRED hostname
 * anti-affinity seats one and leaves the other Pending for good: Vultr's CSI
 * controller did, and the standby read "kube-system 6/7" (run 46783862586).
 *
 * The manifests are the upstream releases the masters install, kept under
 * tests/fixtures/kube-system-manifests/ (one file per release, named for it;
 * each fetched from the URL the master script installs, 2026-12-01), and
 * Scaleway's committed render. The rule: every workload that asks for more
 * than one replica with required hostname anti-affinity must have its master
 * relax it IN the manifest it applies (csi_patch, a kustomize patch that
 * nulls the required term), and refuse to apply a build that still carries
 * the term. Never a kubectl patch after the apply: pod 0 then keeps the
 * required term, which the scheduler holds pod 1 to, and the StatefulSet
 * never rolls pod 0 (run 47266814350; boot-no-post-apply-patch-census). The
 * behavioral half, a real kustomize and a real scheduler placing every one of
 * these on such a cluster, is
 * tests/integration/docker/kube-system-placement.test.ts.
 *
 * When a version bumps, re-fetch the fixture and re-run this census: a new
 * replicated workload with a required term fails here until its master
 * relaxes it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAll } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { csiUpstreamImagePins } from '../../../src/lib/images.js';
import { PROVIDERS } from '../../../src/lib/providers/index.js';
import {
  renderedCcmRewrites,
  renderedCsiPatches,
  renderedCsiRewrites,
  runCsiDriverInstall,
} from '../../_shared/csi-install-rewrite.js';

const DIR = join(import.meta.dirname, '../../fixtures/kube-system-manifests');
const SCALEWAY = join(import.meta.dirname, '../../../carbon/cloud-init/k3s/_scaleway-csi.yaml');
const WORKLOADS = ['Deployment', 'StatefulSet', 'DaemonSet'];

type Term = { topologyKey?: string };
type Container = { name: string; image: string };
type Doc = {
  kind?: string;
  metadata?: { name?: string };
  spec?: {
    replicas?: number;
    template?: {
      spec?: {
        affinity?: { podAntiAffinity?: Record<string, Term[]> };
        containers?: Container[];
        initContainers?: Container[];
      };
    };
  };
};

const workloads = (file: string) =>
  (loadAll(readFileSync(file, 'utf8')) as Doc[]).filter((d) => d && WORKLOADS.includes(d.kind));

/** "hetzner-csi-v2.24.1.upstream.txt" -> provider and release. */
const fixtures = readdirSync(DIR).map((f) => {
  const [, provider, component, version] = /^(\w+?)-(\w+)-(v[\d.]+)\.upstream\.txt$/.exec(f) ?? [];
  return { file: join(DIR, f), provider, component, version };
});

const render = async (provider: string) =>
  (
    PROVIDERS as unknown as Record<string, { getK8sMasterUserData: (v: object) => Promise<string> }>
  )[provider].getK8sMasterUserData({
    k3s_version: 'v1.34.1+k3s1',
    k3s_token: 'census-token',
    floating_ip: '203.0.113.10',
    project_name: 'census',
    project_tag: 'project:census',
  });

describe('kube-system workloads fit a cluster with one schedulable node', () => {
  it('has a fixture for every provider that installs an upstream manifest', () => {
    expect(fixtures.every((f) => f.provider && f.version)).toBe(true);
    expect([...new Set(fixtures.map((f) => f.provider))].sort()).toEqual([
      'digitalocean',
      'hetzner',
      'linode',
      'vultr',
    ]);
  });

  it.each(fixtures)(
    '$provider $component $version: the master installs this release',
    async ({ provider, version }) => {
      expect(await render(provider)).toContain(`${version}`);
    },
  );

  it.each([
    ...fixtures.map((f) => [`${f.provider} ${f.component} ${f.version}`, f.provider, f.file]),
    ['scaleway csi (committed render)', 'scaleway', SCALEWAY],
  ])(
    '%s: a replicated workload with required hostname anti-affinity is relaxed in the manifest its master applies',
    async (_n, provider, file) => {
      const rendered = await render(provider);
      for (const w of workloads(file)) {
        const anti = w.spec?.template?.spec?.affinity?.podAntiAffinity;
        const required = anti?.requiredDuringSchedulingIgnoredDuringExecution ?? [];
        const spreads = required.some((t) => t.topologyKey === 'kubernetes.io/hostname');
        if (!spreads || (w.spec?.replicas ?? 1) < 2) continue;
        const patch = renderedCsiPatches(rendered).find(
          (p) => p.kind === w.kind && p.metadata.name === w.metadata?.name,
        );
        expect(
          (patch?.spec.template.spec.affinity as { podAntiAffinity?: Record<string, unknown> })
            ?.podAntiAffinity,
          `${w.kind}/${w.metadata?.name} asks for ${w.spec?.replicas} replicas with required hostname anti-affinity: its master must relax it`,
        ).toMatchObject({ requiredDuringSchedulingIgnoredDuringExecution: null });
        // A build that still carries the term (the patch did not take) is
        // never applied: the boot stops there.
        const run = runCsiDriverInstall(rendered, readFileSync(file, 'utf8'), 'identity');
        expect(run.stderr).toMatch(/^FATAL: .* still requires its replicas on separate nodes/);
        expect(run.stdout).toBe('');
        expect(run.calls).toEqual(['kustomize']);
        expect(run.applied).toBeNull();
      }
    },
  );

  it('the rule bites: Vultr ships the required term the census looks for', () => {
    const vultr = fixtures.find((f) => f.provider === 'vultr');
    const [controller] = workloads(vultr?.file ?? '');
    expect(controller.metadata?.name).toBe('csi-vultr-controller');
    expect(controller.spec?.replicas).toBe(2);
    expect(
      controller.spec?.template?.spec?.affinity?.podAntiAffinity
        ?.requiredDuringSchedulingIgnoredDuringExecution?.[0]?.topologyKey,
    ).toBe('kubernetes.io/hostname');
  });

  // Docker Hub rate-limits anonymous pulls per source IP, and a fresh server
  // often inherits an address that spent its quota. Every image a kube-system
  // workload of these installs runs must be moved by the master (the CSI list,
  // the CCM list) or pinned in place, never pulled as upstream names it.
  it.each([
    ...fixtures.map((f) => [`${f.provider} ${f.component} ${f.version}`, f.provider, f.file]),
    ['scaleway csi (committed render)', 'scaleway', SCALEWAY],
  ])(
    '%s: every container image is moved off its upstream registry by the master',
    async (_n, provider, file) => {
      const rendered = await render(provider);
      const moved = new Set([
        ...renderedCsiRewrites(rendered).map(([from]) => from),
        ...(rendered.includes('CCM_IMAGE_REWRITES')
          ? renderedCcmRewrites(rendered).map(([from]) => from)
          : []),
        ...(
          (
            csiUpstreamImagePins() as Record<
              string,
              { containers: Record<string, { upstream: string }> }[]
            >
          )[provider] ?? []
        ).flatMap(({ containers }) => Object.values(containers).map((c) => c.upstream)),
      ]);
      const images = workloads(file).flatMap((w) =>
        [
          ...(w.spec?.template?.spec?.initContainers ?? []),
          ...(w.spec?.template?.spec?.containers ?? []),
        ].map((c) => `${w.metadata?.name}/${c.name} ${c.image}`),
      );
      expect(images.length).toBeGreaterThan(0);
      expect(
        images.filter((i) => !moved.has(i.split(' ')[1])),
        'images the master leaves on their upstream registry',
      ).toEqual([]);
    },
  );
});
