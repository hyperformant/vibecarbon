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
 * manifests; this one asks a real scheduler. Per provider: the workloads of
 * the release the master installs (tests/fixtures/kube-system-manifests/,
 * Scaleway's committed render) go into a namespace of their own, then the
 * `kubectl patch` steps the provider's rendered master runs after the install
 * run as the master runs them, and every pod the workloads ask for must be
 * bound to a node, the DaemonSets to both nodes. The k3s add-ons (coredns,
 * metrics-server, local-path-provisioner) are judged in kube-system itself.
 *
 * Needs Docker and kubectl. One k3s server and no agent: the two nodes are
 * Node objects this test writes, because only the scheduler is on trial, not
 * a kubelet. The container is named vctest-* and removed in afterAll.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dump, loadAll } from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { k3sVersion } from '../../../src/lib/images.js';
import { PROVIDERS } from '../../../src/lib/providers/index.js';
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
  metadata: { name: string; deletionTimestamp?: string };
  spec: { nodeName?: string };
  status: { phase?: string };
};

/** The provider's upstream workload docs (and their ServiceAccounts), moved into `ns`. */
function manifestsFor(provider: string, ns: string): Doc[] {
  const files =
    provider === 'scaleway'
      ? [SCALEWAY]
      : readdirSync(FIXTURES)
          .filter((f) => f.startsWith(`${provider}-`))
          .map((f) => join(FIXTURES, f));
  return files
    .flatMap((f) => loadAll(readFileSync(f, 'utf8')) as Doc[])
    .filter((d) => d && KINDS.includes(d.kind))
    .map((d) => ({
      ...d,
      metadata: { ...d.metadata, namespace: ns },
      // A StatefulSet starts pod N+1 once pod N is Ready, and nothing here
      // runs a pod: start them together, so every replica meets the scheduler.
      ...(d.kind === 'StatefulSet' ? { spec: { ...d.spec, podManagementPolicy: 'Parallel' } } : {}),
    }));
}

describe.skipIf(SKIPPED)(`kube-system workloads on one schedulable node, k3s ${VERSION}`, () => {
  let dir: string;
  let kubeconfig: string;
  const env = () => ({ ...process.env, KUBECONFIG: kubeconfig });
  const kube = (args: string[], input?: string) => must('kubectl', args, { input, env: env() });
  const pods = (ns: string): Pod[] =>
    // A pod the patch replaced is Terminating for good: no kubelet finishes it.
    (JSON.parse(kube(['-n', ns, 'get', 'pods', '-o', 'json'])).items as Pod[]).filter(
      (p) => !p.metadata.deletionTimestamp,
    );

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
      const docs = manifestsFor(provider, ns);
      kube(['apply', '-f', '-'], docs.map((d) => dump(d)).join('---\n'));

      // The steps the master runs after the install: its own kubectl patch
      // lines, aimed at this namespace.
      const rendered = await (
        PROVIDERS as unknown as Record<
          string,
          { getK8sMasterUserData: (v: object) => Promise<string> }
        >
      )[provider].getK8sMasterUserData({
        k3s_version: VERSION,
        k3s_token: 'vctest-placement-token',
        floating_ip: '203.0.113.10',
        project_name: 'vctest',
        project_tag: 'project:vctest',
      });
      for (const [patch] of rendered.matchAll(/kubectl patch (?:[^\n']|\\\n)*'\{[^\n]*\}'/g)) {
        const r = run('bash', ['-c', patch.replace('-n kube-system', `-n ${ns}`)], { env: env() });
        expect(r.status, `${patch}\n${r.stderr}`).toBe(0);
      }

      // The patch rolled the pods it touched; no kubelet ends a Terminating
      // pod, so end them all and let the controllers place the new template's.
      kube(['-n', ns, 'delete', 'pods', '--all', '--force', '--grace-period=0']);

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
          () => bound().every((b) => b.seen === b.n && b.bound === b.n),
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
