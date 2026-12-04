/**
 * The CLI's server-side apply of the cloud Secrets, on a real apiserver:
 * what it writes, what it leaves alone, and what it restarts.
 *
 * On the k3s release the CLI installs (or VC_K3S_VERSION), control plane
 * only, with this machine's kubectl. Per k8sCensusProviders entry, the
 * upstream CCM and CSI manifests the boot script applies are applied from
 * the same URLs, and what they read is held to
 * tests/_shared/cloud-secret-readers.ts.
 *
 * From a new master's state, applyCloudSecrets must: create the Secrets with
 * exactly its keys, owned by its field manager alone, with no last-applied
 * annotation; leave an unchanged Secret alone (resourceVersion included);
 * replace a rotated token and restart exactly its readers (zero replicas
 * here, so the wait ends at once). A new Secret restarts nothing
 * (k8s-secret-readers-restart.test.ts).
 *
 * Needs Docker, kubectl and GitHub; version-channel.yml runs it too. Every
 * container is named vctest-* and removed in afterAll.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyCloudSecrets } from '../../../src/lib/deploy/k8s/k3s.js';
import { secretManifest } from '../../../src/lib/deploy/k8s/secret-apply.js';
import { k3sVersion } from '../../../src/lib/images.js';
import {
  CLOUD_SECRET_READERS,
  CLOUD_SECRETS_ZONE,
  cloudSecretsOf,
  manifestUrls,
  type SecretRef,
  stubOperatorCompanions,
} from '../../_shared/cloud-secret-readers.js';
import { dockerRunner, dockerTierSkip, sleepSync } from '../../_shared/docker-sync.js';
import { k8sCensusProviders } from '../../_shared/k8s-built-ahead.js';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';

const SKIPPED = dockerTierSkip('k8s-cloud-secrets-takeover', 'Docker, kubectl and GitHub');

const VERSION = process.env.VC_K3S_VERSION || k3sVersion();
const IMAGE = `rancher/k3s:${VERSION.replace('+', '-')}`;
const NODE = `vctest-k3s-secrets-${process.pid}`;
const LONG = 180_000;

/** The token a first deploy hands over. */
const BOOT_TOKEN = 'vc-sentinel-token-boot-1d2c';
/** A rotated token, YAML-hostile, so the stdin manifest's quoting is proven too. */
const ROTATED_TOKEN = `vc-sentinel-token-rotated: "dq" 'sq' #hash \\bs {x}`;
const RESTARTED_AT = 'kubectl.kubernetes.io/restartedAt';
const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

/**
 * The workloads that read each provider's token, as the census records them
 * from upstream's manifests (each test below checks the record against the
 * manifests it applies). Not read from the code under test: this is what its
 * discovery must find.
 */
const READERS: Record<string, string[]> = Object.fromEntries(
  Object.entries(CLOUD_SECRET_READERS).map(([id, { refs }]) => [
    id,
    [...new Set(refs.filter(({ optional }) => !optional).map(({ workload }) => workload))].sort(),
  ]),
);

const K8S_PROVIDERS = k8sCensusProviders('csi');

const { run, must } = dockerRunner({ timeoutMs: LONG });

describe.skipIf(SKIPPED)(
  `the CLI's server-side apply of the cloud Secrets (k3s ${VERSION})`,
  () => {
    let dir: string;
    let kubeconfig: string;
    const kube = (args: string[], input?: string) =>
      must('kubectl', args, { input, env: { ...process.env, KUBECONFIG: kubeconfig } });

    /** A Secret as the apiserver holds it: data decoded, its managers, annotations, version. */
    const read = (namespace: string, name: string) => {
      const secret = JSON.parse(
        kube(['-n', namespace, 'get', 'secret', name, '-o', 'json', '--show-managed-fields']),
      );
      return {
        data: Object.fromEntries(
          Object.entries(secret.data as Record<string, string>).map(([k, v]) => [
            k,
            Buffer.from(v, 'base64').toString('utf8'),
          ]),
        ),
        managers: (secret.metadata.managedFields as { manager: string; operation: string }[]).map(
          ({ manager, operation }) => `${manager}:${operation}`,
        ),
        annotations: (secret.metadata.annotations ?? {}) as Record<string, string>,
        resourceVersion: secret.metadata.resourceVersion as string,
      };
    };

    type Workload = {
      kind: string;
      metadata: { name: string; namespace: string };
      spec: {
        template: {
          metadata?: { annotations?: Record<string, string> };
          spec: {
            containers?: {
              env?: {
                valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } };
              }[];
              envFrom?: { secretRef?: { name: string } }[];
            }[];
            initContainers?: Workload['spec']['template']['spec']['containers'];
            volumes?: { secret?: { secretName: string }; projected?: unknown }[];
          };
        };
      };
    };
    const workloads = (): Workload[] =>
      JSON.parse(
        kube(['-n', 'kube-system', 'get', 'deployments,statefulsets,daemonsets', '-o', 'json']),
      ).items;
    const id = (w: Workload) => `${w.kind.toLowerCase()}/${w.metadata.name}`;
    /** The workloads `kubectl rollout restart` has stamped, sorted. */
    const restarted = () =>
      workloads()
        .filter((w) => w.spec.template.metadata?.annotations?.[RESTARTED_AT])
        .map(id)
        .sort();

    beforeAll(() => {
      expect(run('kubectl', ['version', '--client']).status, 'kubectl on PATH').toBe(0);
      dir = createTempDir('vctest-k3s-secrets-');
      must('docker', [
        'run',
        '-d',
        '--privileged',
        '--name',
        NODE,
        '--tmpfs',
        '/run',
        '--tmpfs',
        '/var/run',
        '-p',
        '127.0.0.1::6443',
        IMAGE,
        'server',
        // The apiserver is the subject; no node, no system pods, nothing pulled.
        // The CCM and CSI workloads are created and never scheduled.
        '--disable-agent',
        '--disable',
        'coredns,servicelb,traefik,local-storage,metrics-server,gateway-api-crd',
        '--tls-san',
        '127.0.0.1',
      ]);
      const deadline = Date.now() + 120_000;
      while (run('docker', ['exec', NODE, 'kubectl', 'get', '--raw', '/readyz']).stdout !== 'ok') {
        if (Date.now() > deadline) throw new Error('timed out waiting for the k3s apiserver');
        sleepSync(1000);
      }
      const port = must('docker', ['port', NODE, '6443']).trim().split(':').pop();
      kubeconfig = join(dir, 'kubeconfig');
      writeFileSync(
        kubeconfig,
        must('docker', ['exec', NODE, 'cat', '/etc/rancher/k3s/k3s.yaml']).replace(
          'https://127.0.0.1:6443',
          `https://127.0.0.1:${port}`,
        ),
        { mode: 0o600 },
      );
    }, LONG);

    afterAll(() => {
      run('docker', ['rm', '-f', '-v', NODE]);
      if (dir) cleanupTempDir(dir);
    });

    // applyCloudSecrets says what it hands over and restarts. Scaleway's
    // Secret carries the operator's access key and project id beside the
    // token (k8sCloudSecrets refuses without them).
    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      stubOperatorCompanions();
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    /**
     * kubectl's -f for a manifest the boot script applies: a URL as it is, a
     * committed render (EMBEDDED_CSI_MANIFESTS) from the repo, in kube-system
     * as the master applies it (Helm names no namespace on its objects).
     */
    const manifestArgs = (url: string) =>
      url.startsWith('https://') ? ['-f', url] : ['-n', 'kube-system', '-f', join(REPO_ROOT, url)];

    /**
     * Every Secret reference in these workloads' pod templates, as the
     * census records them. A reference it has no field for (envFrom, a
     * volume) is recorded as such, so a new kind of reader fails the match.
     */
    const secretRefs = (items: Workload[]): SecretRef[] =>
      items
        .flatMap((w) => {
          const pod = w.spec.template.spec;
          const workload = id(w);
          const namespace = w.metadata.namespace;
          return [
            ...[...(pod.containers ?? []), ...(pod.initContainers ?? [])].flatMap((c) => [
              ...(c.env ?? []).flatMap(({ valueFrom }) => {
                const ref = valueFrom?.secretKeyRef;
                if (!ref) return [];
                return [
                  {
                    workload,
                    namespace,
                    secret: ref.name,
                    key: ref.key,
                    ...(ref.optional && { optional: true }),
                  },
                ];
              }),
              ...(c.envFrom ?? [])
                .filter(({ secretRef }) => secretRef)
                .map(({ secretRef }) => ({
                  workload,
                  namespace,
                  secret: secretRef?.name ?? '',
                  key: '(envFrom)',
                })),
            ]),
            ...(pod.volumes ?? [])
              .filter((v) => v.secret || v.projected)
              .map((v) => ({
                workload,
                namespace,
                secret: v.secret?.secretName ?? '(projected)',
                key: '(volume)',
              })),
          ];
        })
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const byJson = (refs: SecretRef[]) =>
      [...refs].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

    describe.each(K8S_PROVIDERS)('%s', (providerId, Provider) => {
      let script: string;
      let installed: Workload[];
      /** The manifest URLs applied so far, in order. */
      const applied: string[] = [];
      // What the boot script installs besides the Secrets: upstream's cloud
      // controller and CSI driver, from the URLs it applies them from.
      beforeAll(async () => {
        script = await Provider.getK8sMasterUserData({});
        const urls = manifestUrls(script);
        expect(urls.length, 'the boot script applies upstream manifests').toBeGreaterThan(0);
        const before = new Set(workloads().map(id));
        for (const url of urls) {
          kube(['apply', ...manifestArgs(url)]);
          applied.push(url);
          // A later manifest may hold objects of a CRD this one created. By
          // name: `crd --all` fails outright while k3s has registered none
          // of its own yet.
          const crds = kube(['get', 'crd', '-o', 'name']).split('\n').filter(Boolean);
          if (crds.length > 0) {
            kube(['wait', '--for=condition=established', ...crds, '--timeout=60s']);
          }
        }
        installed = workloads().filter((w) => !before.has(id(w)));
        // No node runs their pods, and a rotation waits for each restarted
        // reader's rollout: at zero replicas one finishes at once. What this
        // file checks is the Secrets and which workloads were restarted;
        // pods on a node are k8s-secret-readers-restart.test.ts's.
        const scalable = installed.filter((w) => w.kind !== 'DaemonSet').map(id);
        if (scalable.length > 0) {
          kube(['-n', 'kube-system', 'scale', ...scalable, '--replicas=0']);
        }
      }, LONG);

      // Each provider's cluster holds only its own manifests' objects, as a
      // real one does, so everything they made goes, last applied first (a
      // CRD's objects before the CRD). Its controllers, and its
      // cluster-scoped objects: two drivers can name one alike with an
      // immutable field that differs (Linode's and Vultr's
      // csi-controller-attacher-binding, each bound to its own ClusterRole).
      afterAll(() => {
        for (const url of [...applied].reverse()) {
          kube(['delete', ...manifestArgs(url), '--ignore-not-found', '--timeout=120s']);
        }
      }, LONG);

      // Its API answered here: every token sees the master. The check that a
      // token sees the cluster is the unit tests' (k8s-cloud-secrets.test.ts);
      // this file reaches no provider.
      const Seeing = class extends Provider {
        async getServer(id: string) {
          return { id };
        }
      };
      const hand = (token: string) =>
        applyCloudSecrets({
          kubeconfig,
          ProviderClass: Seeing,
          token,
          region: CLOUD_SECRETS_ZONE,
          masterId: '4242',
          environment: 'test',
        });
      const expected = (token: string) => cloudSecretsOf(Provider, token);
      /**
       * A new master: no cloud Secret, and no restart stamped on any
       * workload, whatever the test before left.
       */
      const newMaster = () => {
        for (const { namespace, name } of expected(BOOT_TOKEN)) {
          kube(['-n', namespace, 'delete', 'secret', name, '--ignore-not-found']);
        }
        for (const w of workloads()) {
          if (!w.spec.template.metadata?.annotations?.[RESTARTED_AT]) continue;
          kube([
            '-n',
            'kube-system',
            'patch',
            id(w),
            '--type=json',
            '-p',
            JSON.stringify([
              {
                op: 'remove',
                path: '/spec/template/metadata/annotations/kubectl.kubernetes.io~1restartedAt',
              },
            ]),
          ]);
        }
        expect(restarted()).toEqual([]);
      };

      it('what upstream reads is what the census records', () => {
        expect(manifestUrls(script)).toEqual(CLOUD_SECRET_READERS[providerId].manifests);
        expect(secretRefs(installed)).toEqual(byJson(CLOUD_SECRET_READERS[providerId].refs));
      });

      it(
        'creates the Secrets a new master lacks, owned by the CLI alone, with no last-applied record, and restarts nothing',
        async () => {
          newMaster();
          await hand(ROTATED_TOKEN);
          for (const { namespace, name, stringData } of expected(ROTATED_TOKEN)) {
            const secret = read(namespace, name);
            expect(secret.data).toEqual(stringData);
            expect(secret.managers).toEqual(['vibecarbon-cli:Apply']);
            expect(secret.annotations).not.toHaveProperty([LAST_APPLIED]);
          }
          expect(restarted()).toEqual([]);
        },
        LONG,
      );

      it(
        'leaves an unchanged Secret alone, resourceVersion included, and restarts nothing',
        async () => {
          newMaster();
          await hand(BOOT_TOKEN);
          const before = expected(BOOT_TOKEN).map(({ namespace, name }) => read(namespace, name));
          await hand(BOOT_TOKEN);
          const after = expected(BOOT_TOKEN).map(({ namespace, name }) => read(namespace, name));
          expect(after.map((s) => s.resourceVersion)).toEqual(before.map((s) => s.resourceVersion));
          expect(restarted()).toEqual([]);
        },
        LONG,
      );

      it(
        'replaces a rotated token, and restarts exactly what reads it',
        async () => {
          newMaster();
          // A new Secret restarts nothing.
          await hand(BOOT_TOKEN);
          expect(restarted()).toEqual([]);
          await hand(ROTATED_TOKEN);
          for (const { namespace, name, stringData } of expected(ROTATED_TOKEN)) {
            expect(read(namespace, name).data).toEqual(stringData);
            // The replaced token is nowhere in the Secret, metadata included.
            const whole = kube(['-n', namespace, 'get', 'secret', name, '-o', 'json']);
            expect(whole).not.toContain(BOOT_TOKEN);
            expect(whole).not.toContain(Buffer.from(BOOT_TOKEN).toString('base64'));
          }
          expect(restarted()).toEqual(READERS[providerId]);
        },
        LONG,
      );

      it(
        'wins over another server-side owner of the same keys (--force-conflicts)',
        async () => {
          newMaster();
          // Someone else's server-side apply, say an operator's own tooling,
          // took the keys over with another value. Without --force-conflicts
          // the deploy's apply would stop on the conflict. Its keys are
          // under `data`, where the CLI's are (secretManifest): the same
          // fields, so the conflict is a real one.
          const other = expected('vc-sentinel-token-other').map(({ namespace, name, stringData }) =>
            secretManifest(name, stringData, namespace),
          );
          kube(
            [
              'apply',
              '--server-side',
              '--force-conflicts',
              '--field-manager=vctest-other',
              '-f',
              '-',
            ],
            other.join('\n---\n'),
          );
          await hand(BOOT_TOKEN);
          for (const { namespace, name, stringData } of expected(BOOT_TOKEN)) {
            const secret = read(namespace, name);
            expect(secret.data).toEqual(stringData);
            // Both applied every key; the values are the CLI's.
            expect(secret.managers.sort()).toEqual(['vctest-other:Apply', 'vibecarbon-cli:Apply']);
          }
          // The other owner's value was the one in effect.
          expect(restarted()).toEqual(READERS[providerId]);
        },
        LONG,
      );
    });
  },
);
