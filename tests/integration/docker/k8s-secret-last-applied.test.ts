/**
 * The deploy's Secrets keep no plain-text copy of their values, on a real
 * k3s apiserver.
 *
 * A client-side `kubectl apply` records everything it applied, values
 * included, in the object's last-applied annotation. Every earlier CLI
 * applied the app, infra, Grafana and cluster autoscaler Secrets that way,
 * so a cluster it deployed holds those values twice: base64 in `data`, and
 * in plain text in the annotation. Proven here against the apiserver the
 * CLI pins:
 *
 *   - Secrets an earlier CLI applied client-side lose the annotation on the
 *     next deploy (applyVibecarbonSecrets, applyObservabilitySecrets, and
 *     applySecrets as applyK3sManifests calls it for the autoscaler's), take
 *     the new values, and are owned by the CLI's server-side field manager
 *     alone; no old or new value appears anywhere in the object as text;
 *   - a Secret written for the first time never gets the annotation;
 *   - a second deploy with the same values changes nothing: every
 *     resourceVersion stays, so the app's pods are not rolled for nothing
 *     (readAppSecretVersions stamps them on the pod template).
 *
 * The unit side (argv, the per-namespace removal, the warning) is
 * tests/unit/deploy/apply-secrets.test.ts; the census over every Secret
 * write is tests/unit/deploy/secret-writer-census.test.ts.
 *
 * Every container here is named vctest-* and removed in afterAll.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { carbonAutoscalerSecretYaml } from '../../../src/lib/deploy/k8s/autoscaler-secret.js';
import {
  applyObservabilitySecrets,
  applySecrets,
  applyVibecarbonSecrets,
} from '../../../src/lib/deploy/k8s/k3s.js';
import { k3sVersion } from '../../../src/lib/images.js';
import { dockerRunner, dockerTierSkip, sleepSync } from '../../_shared/docker-sync.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';

const SKIPPED = dockerTierSkip('k8s-secret-last-applied', 'Docker and kubectl');

const VERSION = process.env.VC_K3S_VERSION || k3sVersion();
const IMAGE = `rancher/k3s:${VERSION.replace('+', '-')}`;
const NODE = `vctest-k3s-last-applied-${process.pid}`;
const LONG = 180_000;
const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

const OLD = 'vctest-old-value-0f3a9c1e7b2d';
const NEW = 'vctest-new-value-5e8b2a6d4c1f';
const DOMAIN = 'app.example.test';

const ENV_LOCAL = {
  BETTER_AUTH_SECRET: NEW,
  ADMIN_EMAIL: 'admin@example.test',
  ADMIN_PASSWORD: NEW,
  DB_PASSWORD: NEW,
};

/** Every Secret the deploy writes, where it lives. */
const SECRETS = [
  ['vibecarbon', 'vibecarbon-app-secrets'],
  ['vibecarbon', 'vibecarbon-infra-secrets'],
  ['vibecarbon-observability', 'grafana-secrets'],
  ['kube-system', 'carbon-autoscaler-config'],
] as const;

const { run, must } = dockerRunner({ timeoutMs: LONG });

describe.skipIf(SKIPPED)(`the deploy's Secrets keep no last-applied copy (k3s ${VERSION})`, () => {
  let dir: string;
  let kubeconfig: string;
  const kube = (args: string[], input?: string) =>
    must('kubectl', args, { input, env: { ...process.env, KUBECONFIG: kubeconfig } });

  /** A Secret as the apiserver holds it, whole, with its managers. */
  const read = (namespace: string, name: string) => {
    const text = kube([
      '-n',
      namespace,
      'get',
      'secret',
      name,
      '-o',
      'json',
      '--show-managed-fields',
    ]);
    const secret = JSON.parse(text);
    return {
      text,
      data: Object.fromEntries(
        Object.entries(secret.data as Record<string, string>).map(([k, v]) => [
          k,
          Buffer.from(v, 'base64').toString('utf8'),
        ]),
      ),
      managers: (secret.metadata.managedFields as { manager: string; operation: string }[])
        .map(({ manager, operation }) => `${manager}:${operation}`)
        .sort(),
      annotations: (secret.metadata.annotations ?? {}) as Record<string, string>,
      resourceVersion: secret.metadata.resourceVersion as string,
    };
  };

  /** The deploy's four Secret writes, as deployK3s and applyK3sManifests make them. */
  const deploy = async () => {
    const env = { ...process.env, KUBECONFIG: kubeconfig };
    await applyVibecarbonSecrets({
      kubeconfig,
      envLocal: ENV_LOCAL,
      walgRole: 'primary',
      environment: 'production',
      domain: DOMAIN,
    });
    await applyObservabilitySecrets({ kubeconfig, envLocal: ENV_LOCAL, domain: DOMAIN });
    await applySecrets({
      env,
      kubeconfig,
      secrets: [
        {
          namespace: 'kube-system',
          name: 'carbon-autoscaler-config',
          manifest: carbonAutoscalerSecretYaml({ token: NEW, configJson: '{"nodeGroups":[]}' }),
        },
      ],
      description: 'applyK3sManifests: Secret/carbon-autoscaler-config',
    });
  };

  beforeAll(() => {
    expect(run('kubectl', ['version', '--client']).status, 'kubectl on PATH').toBe(0);
    dir = createTempDir('vctest-k3s-last-applied-');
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

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it(
    "an earlier CLI's client-side Secrets lose the annotation and hold no value as text",
    async () => {
      // What every earlier CLI left: three of the four applied client-side
      // (the infra Secret is left to be written for the first time).
      for (const ns of ['vibecarbon', 'vibecarbon-observability']) {
        kube(['create', 'namespace', ns]);
      }
      const old = (namespace: string, name: string, key: string) =>
        [
          'apiVersion: v1',
          'kind: Secret',
          'metadata:',
          `  name: ${name}`,
          `  namespace: ${namespace}`,
          'type: Opaque',
          'stringData:',
          `  ${key}: ${JSON.stringify(OLD)}`,
        ].join('\n');
      kube(['apply', '-f', '-'], old('vibecarbon', 'vibecarbon-app-secrets', 'BETTER_AUTH_SECRET'));
      kube(
        ['apply', '-f', '-'],
        old('vibecarbon-observability', 'grafana-secrets', 'ADMIN_PASSWORD'),
      );
      kube(['apply', '-f', '-'], old('kube-system', 'carbon-autoscaler-config', 'token'));
      // The leak this fixes, as the apiserver holds it.
      expect(read('vibecarbon', 'vibecarbon-app-secrets').annotations[LAST_APPLIED]).toContain(OLD);

      await deploy();

      for (const [namespace, name] of SECRETS) {
        const secret = read(namespace, name);
        expect(secret.annotations, `${namespace}/${name}`).not.toHaveProperty(LAST_APPLIED);
        expect(secret.text, `${namespace}/${name}`).not.toContain(OLD);
        expect(secret.text, `${namespace}/${name}`).not.toContain(NEW);
        expect(secret.managers, `${namespace}/${name}`).toEqual(['vibecarbon-cli:Apply']);
      }
      expect(read('vibecarbon', 'vibecarbon-app-secrets').data.BETTER_AUTH_SECRET).toBe(NEW);
      expect(read('vibecarbon', 'vibecarbon-infra-secrets').data.DB_PASSWORD).toBe(NEW);
      expect(read('vibecarbon-observability', 'grafana-secrets').data.ADMIN_PASSWORD).toBe(NEW);
      expect(read('kube-system', 'carbon-autoscaler-config').data.token).toBe(NEW);
    },
    LONG,
  );

  it(
    'a second deploy with the same values changes no Secret',
    async () => {
      const before = Object.fromEntries(
        SECRETS.map(([ns, name]) => [`${ns}/${name}`, read(ns, name).resourceVersion]),
      );
      await deploy();
      const after = Object.fromEntries(
        SECRETS.map(([ns, name]) => [`${ns}/${name}`, read(ns, name).resourceVersion]),
      );
      expect(after).toEqual(before);
    },
    LONG,
  );
});
