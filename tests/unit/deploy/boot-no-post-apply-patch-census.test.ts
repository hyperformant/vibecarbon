/**
 * Census: a boot script never changes a pod template after the apply that
 * made it.
 *
 * Vultr's master relaxed csi-vultr-controller's required pod anti-affinity
 * with a `kubectl patch` after `kubectl apply`. Pod 0 already existed with
 * the required term, the scheduler holds a newcomer to an EXISTING pod's
 * required anti-affinity, and an OrderedReady StatefulSet never rolls pod 0
 * while pod 1 is not Ready: on a standby's one schedulable node the second
 * replica waited Pending for good (run 47266814350, "kube-system 6/7"). The
 * class is any value set by an in-place kubectl after an apply, where a pod
 * made in between keeps the old one. Every such value now goes into the
 * manifest before its one apply (csi_patch, _csi-image-mirror.sh).
 *
 * Two halves. The walk reads every script and snippet in
 * carbon/cloud-init/k3s/: a kubectl line that changes an object in place
 * fails unless it is judged below, with its reason. The run takes each
 * provider's rendered master and runs its own CSI driver install against a
 * recording kubectl: the build comes before the apply, the apply gets the
 * built file, nothing is patched afterwards, and a build that fails stops the
 * boot with nothing applied. What a real kustomize and a real scheduler make
 * of the patches is tests/integration/docker/kube-system-placement.test.ts.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load, loadAll } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { PROVIDERS } from '../../../src/lib/providers/index.js';
import {
  csiDriverInstallSteps,
  renderedCsiPatches,
  runCsiDriverInstall,
} from '../../_shared/csi-install-rewrite.js';
import { k8sBootScripts } from '../../_shared/k3s-boot-scripts.js';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';

const K3S_DIR = 'carbon/cloud-init/k3s';
const FIXTURES = join(REPO_ROOT, 'tests/fixtures/kube-system-manifests');

const MUTATE = /^(patch|set|edit|label|annotate|scale|restart|replace)$/;

/**
 * The in-place kubectl lines a boot script may keep, each with the reason no
 * pod can be left holding an old value.
 */
const JUDGED: { file: string; line: RegExp; why: string }[] = [
  {
    file: '_host-reporter.sh',
    line: /annotate --overwrite node "\$name" "vibecarbon\.dev\/host-state=\$json"/,
    why: 'a Node annotation the deploy reads: no pod template, and no pod is made from it',
  },
];

/** The non-comment kubectl lines of `text` that change an object in place. */
function inPlaceKubectl(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line) && /\bkubectl\b/.test(line))
    .filter((line) => line.split(/\s+/).some((word) => MUTATE.test(word)))
    .map((line) => line.trim());
}

describe('no boot script changes an object in place after its apply', () => {
  const files = readdirSync(join(REPO_ROOT, K3S_DIR)).filter((f) => f.endsWith('.sh'));
  const hits = files.flatMap((file) =>
    inPlaceKubectl(readRepoFile(K3S_DIR, file)).map((line) => ({ file, line })),
  );

  it('every in-place kubectl line in carbon/cloud-init/k3s is judged', () => {
    expect(files.length).toBeGreaterThan(20);
    expect(
      hits
        .filter((h) => !JUDGED.some((j) => j.file === h.file && j.line.test(h.line)))
        .map((h) => `${h.file}: ${h.line}`),
    ).toEqual([]);
  });

  it('every judged line is still there', () => {
    for (const j of JUDGED) {
      expect(
        hits.some((h) => h.file === j.file && j.line.test(h.line)),
        `${j.file}: ${j.line} (${j.why})`,
      ).toBe(true);
    }
  });

  it('bites: the three retired lines, and not an apply, a wait or a comment', () => {
    expect(
      inPlaceKubectl(
        [
          '  if kubectl patch statefulset csi-vultr-controller -n kube-system --type=merge -p \\',
          '  if kubectl patch daemonset csi-do-node -n kube-system --type=merge -p \\',
          'kubectl -n kube-system set env deployment/hcloud-csi-controller \\',
          '    && kubectl apply -f /root/csi-driver.yaml; then',
          '    && kubectl kustomize "$1.d" > "$1" && return',
          'kubectl wait --for=condition=established crd/volumesnapshots.snapshot.storage.k8s.io',
          '# it was a kubectl patch after the apply',
        ].join('\n'),
      ),
    ).toHaveLength(3);
  });
});

const VARS = {
  k3s_version: 'v1.34.1+k3s1',
  k3s_token: 'census-token',
  floating_ip: '203.0.113.10',
  project_name: 'census',
  project_tag: 'project:census',
};

type Workload = {
  kind?: string;
  metadata?: { name?: string };
  spec?: { template?: { spec?: { containers?: { name: string }[] } } };
};

/** The CSI manifest `provider`'s master installs: its release fixture, or Scaleway's committed render. */
function csiManifestOf(provider: string): string {
  if (provider === 'scaleway') return readRepoFile(K3S_DIR, '_scaleway-csi.yaml');
  const [file] = readdirSync(FIXTURES).filter((f) => f.startsWith(`${provider}-csi-`));
  return readFileSync(join(FIXTURES, file), 'utf8');
}

describe('each master builds its pod template changes into the CSI manifest it applies', async () => {
  const masters = await Promise.all(
    (await k8sBootScripts())
      .filter(({ role }) => role === 'master')
      .map(async ({ provider }) => ({
        provider,
        rendered: await (
          PROVIDERS as unknown as Record<
            string,
            { getK8sMasterUserData: (v: object) => Promise<string> }
          >
        )[provider].getK8sMasterUserData(VARS),
      })),
  );
  const patching = masters.filter(({ rendered }) => renderedCsiPatches(rendered).length > 0);

  it('walks all five masters; Hetzner, DigitalOcean and Vultr patch', () => {
    expect(masters.map(({ provider }) => provider).sort()).toEqual([
      'digitalocean',
      'hetzner',
      'linode',
      'scaleway',
      'vultr',
    ]);
    expect(patching.map(({ provider }) => provider).sort()).toEqual([
      'digitalocean',
      'hetzner',
      'vultr',
    ]);
  });

  it.each(masters)(
    '$provider: the build runs before the apply, and the apply gets the built file',
    ({ provider, rendered }) => {
      const patches = renderedCsiPatches(rendered);
      const run = runCsiDriverInstall(rendered, csiManifestOf(provider), 'relaxed');
      expect(run.stderr).toBe('');
      expect(run.stdout).toBe('returned 0\ncontinued\n');
      expect(run.calls).toEqual(patches.length > 0 ? ['kustomize', 'apply'] : ['apply']);
      if (patches.length === 0) return;
      // What csi_patch hands kustomize: the fetched manifest and these patches.
      const kustomization = load(run.kustomization ?? '') as {
        resources: string[];
        patches: { patch: string }[];
      };
      expect(kustomization.resources).toEqual(['in.yaml']);
      expect(kustomization.patches.map(({ patch }) => load(patch))).toEqual(patches);
      // The fake build's mark is in what was applied: the built file, not the fetched one.
      expect(run.applied).not.toMatch(/requiredDuringScheduling/);
      expect(csiDriverInstallSteps(rendered)).toContain(
        'csi_patch /root/csi-driver.yaml "$CSI_PATCHES"',
      );
    },
  );

  it.each(patching)(
    '$provider: a build that fails stops the boot with nothing applied',
    ({ provider, rendered }) => {
      const run = runCsiDriverInstall(rendered, csiManifestOf(provider), 'fails');
      expect(run.status).toBe(1);
      // Neither "returned" nor "continued": the script stopped, no retry, no apply.
      expect(run.stdout).toBe('');
      expect(run.stderr).toMatch(/^FATAL: could not build \S+csi-driver\.yaml with its patches/);
      expect(run.calls).toEqual(['kustomize']);
      expect(run.applied).toBeNull();
    },
  );

  // A strategic merge patch that names a container the release lacks ADDS
  // one, with no image. Kustomize refuses a missing workload on the node;
  // this refuses both at a version bump, where someone is watching.
  it.each(patching)(
    '$provider: every patch names a workload, and a container, its release has',
    ({ provider, rendered }) => {
      const shipped = (loadAll(csiManifestOf(provider)) as Workload[]).filter(Boolean);
      for (const patch of renderedCsiPatches(rendered)) {
        const target = shipped.find(
          (d) => d.kind === patch.kind && d.metadata?.name === patch.metadata.name,
        );
        expect(target, `${patch.kind}/${patch.metadata.name}`).toBeDefined();
        expect(patch.metadata.namespace).toBe('kube-system');
        const has = (target?.spec?.template?.spec?.containers ?? []).map((c) => c.name);
        for (const { name } of (patch.spec.template.spec.containers ?? []) as { name: string }[]) {
          expect(has, `${patch.metadata.name} container`).toContain(name);
        }
      }
    },
  );
});
