/**
 * The CSI driver manifests a master's cloud-init installs, as far as their
 * images go, and a way to run that master's own install rewrite
 * (csi_fetch_mirrored, carbon/cloud-init/k3s/_csi-image-mirror.sh) over a
 * manifest without a network or a node.
 *
 * The unit census (tests/unit/deploy/k8s-image-mirrors.test.ts) uses both to
 * prove the rewrite rendered into each master puts exactly the refs
 * csiSidecarSetImagePlan sets on exactly its containers; the Docker tier
 * (tests/integration/docker/csi-repin-noop.test.ts) applies the result to a
 * real k3s and shows the deploy's `kubectl set image` then changes nothing.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load, loadAll } from 'js-yaml';
import { EMBEDDED_CSI_MANIFESTS } from '../../src/lib/iac/cloud-init.js';
import { cleanupTempDir, createTempDir } from './temp-dir.js';

/**
 * The committed CSI renders a master carries (EMBEDDED_CSI_MANIFESTS), repo
 * path to the provider whose master installs it. Each is upstream's YAML, as
 * a fetched manifest is, not a template: it holds no token and is never
 * edited, and its master installs it only through csi_fetch_mirrored. So a
 * census of the images our templates name judges it as the master installs
 * it, or leaves it to the CSI census (k8s-image-mirrors.test.ts), which runs
 * that rewrite over it whole, as it would a fetched manifest.
 */
export const EMBEDDED_CSI_FILES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(EMBEDDED_CSI_MANIFESTS).map(([provider, { file }]) => [
    `carbon/cloud-init/k3s/${file}`,
    provider,
  ]),
);

/**
 * The images each pinned CSI release actually ships, captured from the
 * upstream manifests cloud-init installs:
 *   https://raw.githubusercontent.com/hetznercloud/csi-driver/v2.24.1/deploy/kubernetes/hcloud-csi.yml
 *   https://raw.githubusercontent.com/digitalocean/csi-digitalocean/v4.19.0/deploy/kubernetes/releases/csi-digitalocean-v4.19.0/driver.yaml
 *   https://github.com/linode/linode-blockstorage-csi-driver/releases/download/v1.1.5/linode-blockstorage-csi-driver-v1.1.5.yaml
 *   https://raw.githubusercontent.com/vultr/vultr-csi/v0.19.1/docs/releases/v0.19.1.yml
 *   carbon/cloud-init/k3s/_scaleway-csi.yaml (scaleway-csi v0.3.6, the
 *   committed render of its Helm chart; the master carries it in its user data)
 * (hetzner and digitalocean fetched 2026-11-05, linode 2026-11-07; those three
 * re-checked 2026-11-19; vultr fetched and scaleway rendered 2026-11-26; both
 * cloud controller managers fetched 2026-12-02). Keyed workload ->
 * container -> image, exactly as upstream spells them, because both seams
 * address them that way: the install rewrite matches the `image:` value
 * verbatim, and `kubectl set image` addresses containers BY NAME. A rename or retag upstream turns
 * either into a miss. If you bump a CSI version, re-derive this fixture from
 * the new manifest; do not hand-edit it.
 */
export const UPSTREAM_CSI_MANIFESTS = {
  hetzner: {
    version: 'v2.24.1',
    // The cloud controller manager, a manifest of its own (v1.39.2):
    // https://github.com/hetznercloud/hcloud-cloud-controller-manager/releases/download/v1.39.2/ccm.yaml
    ccm: {
      'deployment/hcloud-cloud-controller-manager': {
        'hcloud-cloud-controller-manager':
          'docker.io/hetznercloud/hcloud-cloud-controller-manager:v1.39.2',
      },
    },
    workloads: {
      'daemonset/hcloud-csi-node': {
        'csi-node-driver-registrar':
          'registry.k8s.io/sig-storage/csi-node-driver-registrar:v2.18.0',
        'liveness-probe': 'registry.k8s.io/sig-storage/livenessprobe:v2.20.0',
        'hcloud-csi-driver': 'docker.io/hetznercloud/hcloud-csi-driver:v2.24.1',
      },
      'deployment/hcloud-csi-controller': {
        'csi-attacher': 'registry.k8s.io/sig-storage/csi-attacher:v4.13.0',
        'csi-resizer': 'registry.k8s.io/sig-storage/csi-resizer:v2.2.1',
        'csi-provisioner': 'registry.k8s.io/sig-storage/csi-provisioner:v6.3.0',
        'liveness-probe': 'registry.k8s.io/sig-storage/livenessprobe:v2.20.0',
        'hcloud-csi-driver': 'docker.io/hetznercloud/hcloud-csi-driver:v2.24.1',
      },
    },
  },
  digitalocean: {
    version: 'v4.19.0',
    // The cloud controller manager, a manifest of its own (v0.1.72):
    // https://raw.githubusercontent.com/digitalocean/digitalocean-cloud-controller-manager/v0.1.72/releases/digitalocean-cloud-controller-manager/v0.1.72.yml
    ccm: {
      'deployment/digitalocean-cloud-controller-manager': {
        'digitalocean-cloud-controller-manager':
          'digitalocean/digitalocean-cloud-controller-manager:v0.1.72',
      },
    },
    workloads: {
      'statefulset/csi-do-controller': {
        'csi-provisioner': 'registry.k8s.io/sig-storage/csi-provisioner:v6.3.0',
        'csi-attacher': 'registry.k8s.io/sig-storage/csi-attacher:v4.13.0',
        'csi-snapshotter': 'registry.k8s.io/sig-storage/csi-snapshotter:v8.6.0',
        'csi-resizer': 'registry.k8s.io/sig-storage/csi-resizer:v2.2.1',
        'csi-do-plugin': 'digitalocean/do-csi-plugin:v4.19.0',
      },
      'daemonset/csi-do-node': {
        'automount-udev-deleter': 'alpine:3',
        'csi-node-driver-registrar':
          'registry.k8s.io/sig-storage/csi-node-driver-registrar:v2.18.0',
        'csi-do-plugin': 'digitalocean/do-csi-plugin:v4.19.0',
      },
    },
  },
  linode: {
    version: 'v1.1.5',
    workloads: {
      'statefulset/csi-linode-controller': {
        'csi-provisioner': 'registry.k8s.io/sig-storage/csi-provisioner:v6.2.0',
        'csi-attacher': 'registry.k8s.io/sig-storage/csi-attacher:v4.11.0',
        'csi-resizer': 'registry.k8s.io/sig-storage/csi-resizer:v2.1.0',
        'csi-linode-plugin': 'linode/linode-blockstorage-csi-driver:v1.1.5',
      },
      'daemonset/csi-linode-node': {
        'csi-node-driver-registrar':
          'registry.k8s.io/sig-storage/csi-node-driver-registrar:v2.16.0',
        'csi-linode-plugin': 'linode/linode-blockstorage-csi-driver:v1.1.5',
      },
    },
  },
  vultr: {
    version: 'v0.19.1',
    workloads: {
      'statefulset/csi-vultr-controller': {
        'csi-provisioner': 'registry.k8s.io/sig-storage/csi-provisioner:v3.4.0',
        'csi-attacher': 'registry.k8s.io/sig-storage/csi-attacher:v4.1.0',
        'csi-resizer': 'registry.k8s.io/sig-storage/csi-resizer:v1.7.0',
        'csi-snapshotter': 'registry.k8s.io/sig-storage/csi-snapshotter:v8.4.0',
        'csi-vultr-plugin': 'vultr/vultr-csi:v0.19.1',
      },
      'daemonset/csi-vultr-node': {
        'driver-registrar': 'registry.k8s.io/sig-storage/csi-node-driver-registrar:v2.7.0',
        'csi-vultr-plugin': 'vultr/vultr-csi:v0.19.1',
      },
    },
  },
  scaleway: {
    version: 'v0.3.6',
    workloads: {
      'daemonset/scaleway-csi-node': {
        'scaleway-csi-plugin': 'scaleway/scaleway-csi:v0.3.6',
        'csi-node-driver-registrar':
          'registry.k8s.io/sig-storage/csi-node-driver-registrar:v2.18.0',
        'liveness-probe': 'registry.k8s.io/sig-storage/livenessprobe:v2.20.0',
      },
      'deployment/scaleway-csi-controller': {
        'scaleway-csi-plugin': 'scaleway/scaleway-csi:v0.3.6',
        'csi-provisioner': 'registry.k8s.io/sig-storage/csi-provisioner:v6.3.0',
        'csi-attacher': 'registry.k8s.io/sig-storage/csi-attacher:v4.13.0',
        'csi-resizer': 'registry.k8s.io/sig-storage/csi-resizer:v2.2.1',
        'liveness-probe': 'registry.k8s.io/sig-storage/livenessprobe:v2.20.0',
      },
    },
  },
} as const;

/** workload (`daemonset/<name>`) -> container -> image */
export type CsiWorkloads = Record<string, Record<string, string>>;

const KINDS: Record<string, string> = {
  daemonset: 'DaemonSet',
  deployment: 'Deployment',
  statefulset: 'StatefulSet',
};

/**
 * A manifest holding `workloads` in `namespace`: one valid apps/v1 object per
 * workload, its containers named and imaged as given and written the way the
 * upstream manifests write theirs (block style, a bare `image:` value),
 * after a ServiceAccount that names no image. Deployments and StatefulSets
 * ask for no replicas: what matters is the pod template, not a pod.
 */
export function csiManifest(workloads: CsiWorkloads, namespace = 'kube-system'): string {
  const docs = [
    `apiVersion: v1\nkind: ServiceAccount\nmetadata:\n  name: csi-images-sa\n  namespace: ${namespace}`,
    ...Object.entries(workloads).map(([workload, containers]) => {
      const [kind, name] = workload.split('/');
      return [
        'apiVersion: apps/v1',
        `kind: ${KINDS[kind]}`,
        'metadata:',
        `  name: ${name}`,
        `  namespace: ${namespace}`,
        'spec:',
        ...(kind === 'statefulset' ? [`  serviceName: ${name}`] : []),
        ...(kind === 'daemonset' ? [] : ['  replicas: 0']),
        '  selector:',
        '    matchLabels:',
        `      app: ${name}`,
        '  template:',
        '    metadata:',
        '      labels:',
        `        app: ${name}`,
        '    spec:',
        '      containers:',
        ...Object.entries(containers).flatMap(([container, image]) => [
          `        - name: ${container}`,
          `          image: ${image}`,
        ]),
      ].join('\n');
    }),
  ];
  return `${docs.join('\n---\n')}\n`;
}

type PodSpec = {
  containers?: { name: string; image: string }[];
  initContainers?: { name: string; image: string }[];
};
type Doc = {
  kind?: string;
  metadata?: { name?: string };
  spec?: { template?: { spec?: PodSpec } };
};

/** `<workload> <container>` -> image, for every container (init ones too) in `manifest`. */
export function imagesByContainer(manifest: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const doc of loadAll(manifest) as Doc[]) {
    const spec = doc?.spec?.template?.spec;
    if (!spec) continue;
    const workload = `${String(doc.kind).toLowerCase()}/${doc.metadata?.name}`;
    for (const { name, image } of [...(spec.initContainers ?? []), ...(spec.containers ?? [])]) {
      out[`${workload} ${name}`] = image;
    }
  }
  return out;
}

/**
 * The CSI install's shared snippet as a rendered master carries it: from the
 * rendered `CSI_IMAGE_REWRITES` through the end of `csi_patch`.
 */
function csiInstallSnippet(rendered: string): string {
  const start = rendered.indexOf('CSI_IMAGE_REWRITES="');
  const fn = rendered.indexOf('csi_patch() {', rendered.indexOf('csi_fetch_mirrored() {', start));
  const end = rendered.indexOf('\n}\n', fn);
  if (start < 0 || fn < 0 || end < 0) {
    throw new Error(
      'the rendered master carries no CSI_IMAGE_REWRITES, csi_fetch_mirrored and csi_patch',
    );
  }
  return rendered.slice(start, end + 3);
}

/** The `CCM_IMAGE_REWRITES="..."` assignment a rendered master carries. */
function ccmRewritesLine(rendered: string): string {
  const start = rendered.indexOf('CCM_IMAGE_REWRITES="');
  const end = rendered.indexOf('"\n', start + 'CCM_IMAGE_REWRITES="'.length);
  if (start < 0 || end < 0) throw new Error('the rendered master carries no CCM_IMAGE_REWRITES');
  return rendered.slice(start, end + 1);
}

/** The cloud controller manager's "<upstream ref> <mirror ref>" pairs, as [from, to]. */
export function renderedCcmRewrites(rendered: string): [string, string][] {
  const line = ccmRewritesLine(rendered);
  return line
    .slice('CCM_IMAGE_REWRITES="'.length, -1)
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split(' ') as [string, string]);
}

/** The "<upstream ref> <mirror ref>" pairs a rendered master carries, as [from, to]. */
export function renderedCsiRewrites(rendered: string): [string, string][] {
  const snippet = csiInstallSnippet(rendered);
  const value = snippet.slice('CSI_IMAGE_REWRITES="'.length, snippet.indexOf('"\n'));
  return value
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ') as [string, string]);
}

/**
 * Run csi_fetch_mirrored from `rendered` (a rendered master script) as the
 * install calls it, inside a condition, with `manifest` as what the URL
 * serves: a fake curl copies it to curl's `-o` target, or fails like a
 * download that never arrived when `downloadFails`. stdout ends with
 * `returned <n>` when the function returned and `continued` when the script
 * went on; an install that stopped (the FATAL exit) prints neither.
 * `installed` is the file the install would apply, null when none was
 * written.
 */
export function runCsiInstallRewrite(
  rendered: string,
  manifest: string,
  { downloadFails = false, ccm = false } = {},
): { status: number | null; stdout: string; stderr: string; installed: string | null } {
  const dir = createTempDir('vc-csi-rewrite-');
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'curl'),
      [
        '#!/bin/sh',
        '[ -n "$FAKE_FAIL" ] && exit 22',
        'out=""; prev=""',
        'for a in "$@"; do [ "$prev" = "-o" ] && out="$a"; prev="$a"; done',
        'cp "$FAKE_MANIFEST" "$out"',
      ].join('\n'),
      { mode: 0o755 },
    );
    const source = join(dir, 'upstream.yaml');
    writeFileSync(source, manifest);
    const out = join(dir, 'csi-driver.yaml');
    const script = [
      'set -euo pipefail',
      csiInstallSnippet(rendered),
      // The cloud controller manager's install passes its own list.
      ...(ccm ? [ccmRewritesLine(rendered)] : []),
      `if csi_fetch_mirrored https://example.invalid/csi.yaml "$OUT"${ccm ? ' "$CCM_IMAGE_REWRITES"' : ''}; then echo "returned 0"; else echo "returned $?"; fi`,
      'echo continued',
    ].join('\n');
    const result = spawnSync('bash', ['-c', script], {
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        FAKE_MANIFEST: source,
        FAKE_FAIL: downloadFails ? '1' : '',
        OUT: out,
      },
      encoding: 'utf8',
      timeout: 20_000,
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      installed: existsSync(out) ? readFileSync(out, 'utf8') : null,
    };
  } finally {
    cleanupTempDir(dir);
  }
}

/** The `CSI_PATCHES='...'` assignment a rendered master carries, '' when it patches nothing. */
function csiPatchesAssignment(rendered: string): string {
  return /^CSI_PATCHES='[^']*'$/m.exec(rendered)?.[0] ?? '';
}

export type CsiPatch = {
  kind: string;
  metadata: { name: string; namespace?: string };
  spec: { template: { spec: Record<string, unknown> } };
};

/**
 * The kustomize patches a rendered master builds into its CSI manifest before
 * the apply (csi_patch with CSI_PATCHES), each parsed; none when the master
 * installs upstream's pod templates as they are.
 */
export function renderedCsiPatches(rendered: string): CsiPatch[] {
  const value = csiPatchesAssignment(rendered).slice("CSI_PATCHES='".length, -1);
  return ((loadAll(value)[0] as { patch: string }[] | undefined) ?? []).map(
    ({ patch }) => load(patch) as CsiPatch,
  );
}

/**
 * The CSI driver install's own condition in a rendered master: from its
 * csi_fetch_mirrored through its `kubectl apply`, every step between them
 * included.
 */
export function csiDriverInstallSteps(rendered: string): string {
  const steps =
    /csi_fetch_mirrored \S+ \/root\/csi-driver\.yaml \\\n(?:[^\n]*\\\n)*?\s*&& kubectl apply [^\n;&]*-f \/root\/csi-driver\.yaml/.exec(
      rendered,
    )?.[0];
  if (!steps) throw new Error('the rendered master has no CSI driver install to run');
  return steps;
}

/**
 * Run a rendered master's CSI driver install, its own steps
 * (csiDriverInstallSteps) with its own snippet and CSI_PATCHES, with
 * `manifest` as what the URL serves and /root moved into a temp directory.
 * kubectl is a fake that records each call: `apply` keeps the file it was
 * handed, and `kustomize` builds as `kustomize` says: 'real' hands the build
 * to the kubectl on PATH (the Docker tier), 'relaxed' answers the manifest
 * with every required term renamed preferred (a build that took), 'identity'
 * answers the manifest untouched (a patch that did not take) and 'fails'
 * exits 1. stdout ends as runCsiInstallRewrite's does.
 */
export function runCsiDriverInstall(
  rendered: string,
  manifest: string,
  kustomize: 'real' | 'relaxed' | 'identity' | 'fails',
): {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Each kubectl call's first argument, in order. */
  calls: string[];
  /** The kustomization csi_patch wrote, null when it never ran. */
  kustomization: string | null;
  /** The manifest handed to `kubectl apply`, null when nothing was applied. */
  applied: string | null;
} {
  const dir = createTempDir('vc-csi-install-');
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    mkdirSync(join(dir, 'root'));
    writeFileSync(
      join(bin, 'curl'),
      [
        '#!/bin/sh',
        'out=""; prev=""',
        'for a in "$@"; do [ "$prev" = "-o" ] && out="$a"; prev="$a"; done',
        'cp "$FAKE_MANIFEST" "$out"',
      ].join('\n'),
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, 'kubectl'),
      [
        '#!/bin/sh',
        'echo "$1" >> "$FAKE_DIR/calls"',
        'case "$1" in',
        '  kustomize)',
        '    cp "$2/kustomization.yaml" "$FAKE_DIR/kustomization.yaml"',
        '    case "$FAKE_KUSTOMIZE" in',
        '      real) exec "$REAL_KUBECTL" kustomize "$2" ;;',
        '      relaxed) sed s/requiredDuringScheduling/preferredDuringScheduling/ "$2/in.yaml" ;;',
        '      identity) cat "$2/in.yaml" ;;',
        '      *) exit 1 ;;',
        '    esac ;;',
        '  apply) for a in "$@"; do f="$a"; done; cp "$f" "$FAKE_DIR/applied.yaml" ;;',
        '  *) exit 1 ;;',
        'esac',
      ].join('\n'),
      { mode: 0o755 },
    );
    const source = join(dir, 'upstream.yaml');
    writeFileSync(source, manifest);
    const script = [
      'set -euo pipefail',
      csiInstallSnippet(rendered),
      csiPatchesAssignment(rendered),
      `if ${csiDriverInstallSteps(rendered).replaceAll('/root/', `${dir}/root/`)}; then echo "returned 0"; else echo "returned $?"; fi`,
      'echo continued',
    ].join('\n');
    const result = spawnSync('bash', ['-c', script], {
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        FAKE_MANIFEST: source,
        FAKE_DIR: dir,
        FAKE_KUSTOMIZE: kustomize,
        REAL_KUBECTL:
          kustomize === 'real'
            ? spawnSync('which', ['kubectl'], { encoding: 'utf8' }).stdout.trim()
            : '',
      },
      encoding: 'utf8',
      timeout: 60_000,
    });
    const read = (name: string) =>
      existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : null;
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls: (read('calls') ?? '').split('\n').filter(Boolean),
      kustomization: read('kustomization.yaml'),
      applied: read('applied.yaml'),
    };
  } finally {
    cleanupTempDir(dir);
  }
}
