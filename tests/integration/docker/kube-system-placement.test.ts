/**
 * Every kube-system workload a master installs lands on a cluster with ONE
 * schedulable node: a pilot-light standby (master plus a db node tainted
 * dedicated=db:NoSchedule, no workers), which is also what a primary scaled to
 * 0 workers looks like.
 *
 * Vultr's CSI controller ships 2 replicas with required hostname
 * anti-affinity, so the second replica waited Pending for good and the
 * standby read "kube-system 6/7" (run 46783862586). The unit census
 * (tests/unit/deploy/kube-system-placement-census.test.ts) reads the
 * manifests; this one asks a real kustomize and a real scheduler. Per
 * provider: the release the master installs (tests/fixtures/
 * kube-system-manifests/, Scaleway's committed render) goes through the
 * rendered master's own CSI install steps (the image rewrite and csi_patch,
 * built by the kubectl on PATH), and the workloads of the file those steps
 * hand to `kubectl apply` go into a namespace of their own. Nothing is
 * patched afterwards, as nothing is on a master, and every pod the workloads
 * ask for must be bound to a node, the DaemonSets to both nodes. The k3s
 * add-ons (coredns, metrics-server, local-path-provisioner) are judged in
 * kube-system itself.
 *
 * The last case is the order this replaced (run 47266814350, again "6/7"):
 * upstream's StatefulSet applied, then the same change as a patch. Pod 0
 * keeps the required term, the scheduler holds pod 1 (made from the patched
 * template) to it, and the StatefulSet never rolls pod 0 while pod 1 is not
 * Ready.
 *
 * Needs Docker and kubectl. One k3s server and no agent: the two nodes are
 * Node objects this test writes, because only the scheduler is on trial, not
 * a kubelet. The test reports each bound pod Running and Ready in a kubelet's
 * place, so a StatefulSet walks its replicas in order, as it does on a node.
 * The container is named vctest-* and removed in afterAll.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dump, loadAll } from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { k3sVersion } from '../../../src/lib/images.js';
import { PROVIDERS } from '../../../src/lib/providers/index.js';
import { renderedCsiPatches, runCsiDriverInstall } from '../../_shared/csi-install-rewrite.js';
import { dockerRunner, dockerTierSkip, waitFor } from '../../_shared/docker-sync.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';

const SKIPPED = dockerTierSkip('kube-system-placement', 'Docker and kubectl');

const VERSION = process.env.VC_K3S_VERSION || k3sVersion();
const IMAGE = `rancher/k3s:${VERSION.replace('+', '-')}`;
const SERVER = `vctest-placement-${process.pid}`;
const LONG = 240_000;
const FIXTURES = join(import.meta.dirname, '../../fixtures/kube-system-manifests');
const SCALEWAY = join(import.meta.dirname, '../../../carbon/cloud-init/k3s/_scaleway-csi.yaml');
// Labels as a k3s agent writes them; the master also carries the server's.
const BASE = { 'kubernetes.io/os': 'linux', 'kubernetes.io/arch': 'amd64' };
const NODES = {
  master: { labels: { ...BASE, 'node-role.kubernetes.io/control-plane': 'true' }, taints: [] },
  db: {
    labels: { ...BASE, dedicated: 'db' },
    taints: [{ key: 'dedicated', value: 'db', effect: 'NoSchedule' }],
  },
};
const KINDS = ['Deployment', 'StatefulSet', 'DaemonSet', 'ServiceAccount'];

const { run, must } = dockerRunner({ timeoutMs: LONG });

type Doc = {
  kind: string;
  metadata: { name: string; namespace?: string };
  spec?: { replicas?: number };
};
type Pod = {
  metadata: { name: string };
  spec: {
    nodeName?: string;
    affinity?: { podAntiAffinity?: { requiredDuringSchedulingIgnoredDuringExecution?: unknown } };
  };
  status: { phase?: string; conditions?: { type: string; status: string; message?: string }[] };
};

const renderMaster = (provider: string) =>
  (
    PROVIDERS as unknown as Record<string, { getK8sMasterUserData: (v: object) => Promise<string> }>
  )[provider].getK8sMasterUserData({
    k3s_version: VERSION,
    k3s_token: 'vctest-placement-token',
    floating_ip: '203.0.113.10',
    project_name: 'vctest',
    project_tag: 'project:vctest',
  });

/** The provider's upstream manifests: its CSI release (Scaleway's committed render) and its CCM's. */
function upstreamFiles(provider: string): string[] {
  return provider === 'scaleway'
    ? [SCALEWAY]
    : readdirSync(FIXTURES)
        .filter((f) => f.startsWith(`${provider}-`))
        .map((f) => join(FIXTURES, f));
}

/** The workload docs (and their ServiceAccounts) of `manifest`, moved into `ns`. */
function workloadsIn(manifest: string, ns: string): Doc[] {
  return (loadAll(manifest) as Doc[])
    .filter((d) => d && KINDS.includes(d.kind))
    .map((d) => ({ ...d, metadata: { ...d.metadata, namespace: ns } }));
}

/**
 * What `provider`'s master applies, moved into `ns`: its CSI manifest as its
 * own install steps build it (the patches target kube-system, so the move
 * comes after the build), and its CCM's as upstream ships it.
 */
function manifestsFor(provider: string, rendered: string, ns: string): Doc[] {
  return upstreamFiles(provider).flatMap((file) => {
    const upstream = readFileSync(file, 'utf8');
    if (file.includes('-ccm-')) return workloadsIn(upstream, ns);
    const install = runCsiDriverInstall(rendered, upstream, 'real');
    expect(install.status, install.stderr).toBe(0);
    expect(install.calls.at(-1)).toBe('apply');
    return workloadsIn(install.applied as string, ns);
  });
}

describe.skipIf(SKIPPED)(`kube-system workloads on one schedulable node, k3s ${VERSION}`, () => {
  let dir: string;
  let kubeconfig: string;
  const env = () => ({ ...process.env, KUBECONFIG: kubeconfig });
  const kube = (args: string[], input?: string) => must('kubectl', args, { input, env: env() });
  const pods = (ns: string): Pod[] =>
    JSON.parse(kube(['-n', ns, 'get', 'pods', '-o', 'json'])).items as Pod[];
  /** The kubelet's part: every bound pod is reported Running and Ready. */
  const reportBoundPodsReady = (ns: string) => {
    for (const p of pods(ns)) {
      if (!p.spec.nodeName || p.status.phase === 'Running') continue;
      kube([
        '-n',
        ns,
        'patch',
        'pod',
        p.metadata.name,
        '--subresource=status',
        '-p',
        JSON.stringify({
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        }),
      ]);
    }
  };

  beforeAll(() => {
    expect(run('kubectl', ['version', '--client']).status, 'kubectl on PATH').toBe(0);
    dir = createTempDir('vctest-placement-');
    must('docker', [
      'run',
      '-d',
      '--privileged',
      '--name',
      SERVER,
      '--tmpfs',
      '/run',
      '--tmpfs',
      '/var/run',
      '-p',
      '127.0.0.1::6443',
      IMAGE,
      'server',
      '--disable-agent',
      '--disable',
      'servicelb,traefik',
      // The nodes below have no kubelet to keep them Ready.
      '--kube-controller-manager-arg=node-monitor-grace-period=1h',
      '--tls-san',
      '127.0.0.1',
    ]);
    waitFor(
      'the k3s apiserver',
      () =>
        String(run('docker', ['exec', SERVER, 'kubectl', 'get', '--raw', '/readyz']).stdout) ===
        'ok',
      120_000,
    );
    const port = must('docker', ['port', SERVER, '6443']).trim().split(':').pop();
    kubeconfig = join(dir, 'kubeconfig');
    writeFileSync(
      kubeconfig,
      must('docker', ['exec', SERVER, 'cat', '/etc/rancher/k3s/k3s.yaml']).replace(
        'https://127.0.0.1:6443',
        `https://127.0.0.1:${port}`,
      ),
      { mode: 0o600 },
    );
    for (const [name, { labels, taints }] of Object.entries(NODES)) {
      kube(
        ['apply', '-f', '-'],
        dump({
          apiVersion: 'v1',
          kind: 'Node',
          metadata: { name, labels: { ...labels, 'kubernetes.io/hostname': name } },
          spec: { taints },
        }),
      );
      kube([
        'patch',
        'node',
        name,
        '--subresource=status',
        '--type=merge',
        '-p',
        JSON.stringify({
          status: {
            // A kubelet reports what the node can hold; these have none.
            capacity: { cpu: '64', memory: '256Gi', pods: '110' },
            allocatable: { cpu: '64', memory: '256Gi', pods: '110' },
            conditions: [
              {
                type: 'Ready',
                status: 'True',
                reason: 'KubeletReady',
                lastHeartbeatTime: new Date().toISOString(),
              },
            ],
          },
        }),
      ]);
    }
  }, LONG);

  afterAll(() => {
    run('docker', ['rm', '-f', '-v', SERVER]);
    if (dir) cleanupTempDir(dir);
  });

  it.each(['hetzner', 'digitalocean', 'linode', 'vultr', 'scaleway'])(
    '%s: every pod its kube-system workloads ask for is bound, the node plugins on the db node too',
    async (provider) => {
      const ns = `vctest-${provider}`;
      kube(['create', 'namespace', ns]);
      const docs = manifestsFor(provider, await renderMaster(provider), ns);
      kube(['apply', '-f', '-'], docs.map((d) => dump(d)).join('---\n'));

      const nodePlugins = docs.filter((d) => d.kind === 'DaemonSet').map((d) => d.metadata.name);
      expect(nodePlugins.length, 'the provider ships a node plugin').toBeGreaterThan(0);
      const want = new Map<string, number>(
        docs
          .filter((d) => ['Deployment', 'StatefulSet', 'DaemonSet'].includes(d.kind))
          .map((d) => [
            d.metadata.name,
            d.kind === 'DaemonSet' ? Object.keys(NODES).length : (d.spec?.replicas ?? 1),
          ]),
      );
      const bound = () =>
        [...want].map(([name, n]) => {
          const mine = pods(ns).filter((p) => p.metadata.name.startsWith(`${name}-`));
          return { name, n, bound: mine.filter((p) => p.spec.nodeName).length, seen: mine.length };
        });
      try {
        waitFor(
          `every ${provider} pod to be bound to a node`,
          () => {
            reportBoundPodsReady(ns);
            return bound().every((b) => b.seen === b.n && b.bound === b.n);
          },
          90_000,
          2000,
        );
      } catch (err) {
        const state = kube(['-n', ns, 'get', 'pods', '-o', 'wide']);
        throw new Error(`${(err as Error).message}\n${JSON.stringify(bound())}\n${state}`);
      }
      for (const b of bound())
        expect(b, JSON.stringify(b)).toMatchObject({ seen: b.n, bound: b.n });
      const onDb = pods(ns)
        .filter((p) => p.spec.nodeName === 'db')
        .map((p) => p.metadata.name);
      for (const plugin of nodePlugins) {
        expect(
          onDb.some((n) => n.startsWith(`${plugin}-`)),
          `${plugin} on the db node`,
        ).toBe(true);
      }
    },
    LONG,
  );

  it(
    'the retired order deadlocks: patched after the apply, pod 1 is held to the required rule pod 0 keeps',
    async () => {
      const ns = 'vctest-retired';
      const name = 'csi-vultr-controller';
      kube(['create', 'namespace', ns]);
      const [upstream] = upstreamFiles('vultr');
      const docs = workloadsIn(readFileSync(upstream, 'utf8'), ns);
      kube(['apply', '-f', '-'], docs.map((d) => dump(d)).join('---\n'));
      const replica = (n: number) => pods(ns).find((p) => p.metadata.name === `${name}-${n}`);
      const required = (p?: Pod) =>
        p?.spec.affinity?.podAntiAffinity?.requiredDuringSchedulingIgnoredDuringExecution;
      // The patch landed seconds after the apply: pod 0 was bound and still
      // starting, so pod 1 did not exist yet.
      waitFor('pod 0 to be bound', () => Boolean(replica(0)?.spec.nodeName), 90_000, 2000);
      expect(replica(1)).toBeUndefined();
      // The change the master makes, as the kubectl patch it used to be.
      const patch = renderedCsiPatches(await renderMaster('vultr')).find(
        (p) => p.metadata.name === name,
      );
      kube([
        '-n',
        ns,
        'patch',
        'statefulset',
        name,
        '--type=merge',
        '-p',
        JSON.stringify({ spec: patch?.spec }),
      ]);
      const refusal = () =>
        replica(1)?.status.conditions?.find(
          (c) => c.type === 'PodScheduled' && c.status === 'False',
        )?.message;
      waitFor(
        'pod 1 to be made from the patched template, and refused',
        () => {
          reportBoundPodsReady(ns);
          return Boolean(replica(1)) && !required(replica(1)) && Boolean(refusal());
        },
        90_000,
        2000,
      );
      expect(refusal()).toMatch(/didn't satisfy existing pods anti-affinity rules/);
      expect(replica(1)?.spec.nodeName).toBeUndefined();
      // Pod 0 is never remade while pod 1 is not Ready: it keeps upstream's required term.
      expect(required(replica(0))).toBeDefined();
      // The way out for a cluster built that way: delete pod 0 once. It comes
      // back from the patched template, and both replicas share the node.
      kube(['-n', ns, 'delete', 'pod', `${name}-0`, '--force', '--grace-period=0']);
      waitFor(
        'both replicas to be bound once pod 0 is remade',
        () => {
          reportBoundPodsReady(ns);
          return [0, 1].every((n) => replica(n)?.spec.nodeName && !required(replica(n)));
        },
        90_000,
        2000,
      );
    },
    LONG,
  );

  it(
    "k3s's own add-ons (coredns, metrics-server, local-path-provisioner) are all bound on the master",
    () => {
      waitFor(
        'the k3s add-on pods to exist',
        () =>
          ['coredns', 'metrics-server', 'local-path-provisioner'].every((a) =>
            pods('kube-system').some((p) => p.metadata.name.startsWith(`${a}-`)),
          ),
        120_000,
        2000,
      );
      waitFor(
        'every kube-system pod to be bound',
        () => pods('kube-system').every((p) => p.spec.nodeName),
        60_000,
        2000,
      );
      for (const p of pods('kube-system')) expect(p.spec.nodeName, p.metadata.name).toBe('master');
    },
    LONG,
  );
});
