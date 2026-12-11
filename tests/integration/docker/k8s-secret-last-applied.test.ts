/**
 * The deploy's Secrets on a real k3s apiserver: they keep no plain-text copy
 * of their values, and they hold the keys the last deploy sent, no more.
 *
 * Client-side apply copies values into the last-applied annotation, so the
 * deploy applies its Secrets server-side.
 * Why: docs/decisions/2026-12-02-a-secret-the-cli-applies-holds-the-keys-of-the-last-apply.md
 *
 *   - every Secret the deploy writes has no annotation, one field manager
 *     (the CLI's) and no value as text;
 *   - a repeat deploy keeps every resourceVersion, so pods do not roll;
 *   - a `data` key the deploy stops sending leaves (secretManifest writes
 *     `data`, since `stringData` keys are never removed), moving the app's
 *     Secret versions;
 *   - a key another writer patched in (the restore marker) survives.
 *
 * Unit side: tests/unit/deploy/apply-secrets.test.ts, secret-manifest.test.ts
 * and secret-writer-census.test.ts. Every container is named vctest-* and
 * removed in afterAll.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { carbonAutoscalerSecretYaml } from '../../../src/lib/deploy/k8s/autoscaler-secret.js';
import {
  applyCarbon8Secrets,
  applyObservabilitySecrets,
  applySecrets,
  readAppSecretVersions,
} from '../../../src/lib/deploy/k8s/k3s.js';
import { SECRET_APPLY_ARGV, secretManifest } from '../../../src/lib/deploy/k8s/secret-apply.js';
import { k3sVersion } from '../../../src/lib/images.js';
import { restoreMarkerStringData } from '../../../src/lib/walg/restore-layout.js';
import { dockerRunner, dockerTierSkip, sleepSync } from '../../_shared/docker-sync.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';

const SKIPPED = dockerTierSkip('k8s-secret-last-applied', 'Docker and kubectl');

const VERSION = process.env.VC_K3S_VERSION || k3sVersion();
const IMAGE = `rancher/k3s:${VERSION.replace('+', '-')}`;
const NODE = `vctest-k3s-last-applied-${process.pid}`;
const LONG = 180_000;
const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

const NEW = 'vctest-new-value-5e8b2a6d4c1f';
const DOMAIN = 'app.example.test';

const REDIS = 'vctest-redis-password-3c9d';

// Every key a deploy asks of a project's .env (findMissingRequiredEnv): the
// deploy refuses a map without them before it gets here (loadShippedEnv).
const ENV_LOCAL: Record<string, string> = {
  BETTER_AUTH_SECRET: NEW,
  ADMIN_EMAIL: 'admin@example.test',
  ADMIN_PASSWORD: NEW,
  APP_DB_PASSWORD: NEW,
  DB_PASSWORD: NEW,
  REDIS_PASSWORD: REDIS,
  REPL_PASSWORD: NEW,
};

const APP = ['carbon8', 'carbon8-app-secrets'] as const;
const INFRA = ['carbon8', 'carbon8-infra-secrets'] as const;
const AUTOSCALER = ['kube-system', 'carbon-autoscaler-config'] as const;

/** A restore point as resolveDeployRestorePoint hands it to the deploy. */
const RESTORE = {
  backup: 'base_000000010000000000000003',
  target: 'latest',
  recoveryConf: "restore_command = 'vctest'\nrecovery_target_timeline = 'latest'\n",
  attempt: 'vctest-attempt-0001',
  lineage: '7300000000000000001',
};

/** Every Secret the deploy writes, where it lives. */
const SECRETS = [
  ['carbon8', 'carbon8-app-secrets'],
  ['carbon8', 'carbon8-infra-secrets'],
  ['carbon8-observability', 'grafana-secrets'],
  ['kube-system', 'carbon-autoscaler-config'],
] as const;

const { run, must } = dockerRunner({ timeoutMs: LONG });

describe.skipIf(SKIPPED)(`the deploy's Secrets on a real apiserver (k3s ${VERSION})`, () => {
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

  /**
   * The deploy's four Secret writes, as deployK3s and applyK3sManifests make
   * them: from this `.env.local`, with this autoscaler env
   * (k8sAutoscalerEnv) and, for `deploy -restore`, this restore point.
   */
  const deploy = async ({
    envLocal = ENV_LOCAL,
    caEnv = {},
    restore = null,
  }: {
    envLocal?: Record<string, string>;
    caEnv?: Record<string, string>;
    restore?: typeof RESTORE | null;
  } = {}) => {
    const env = { ...process.env, KUBECONFIG: kubeconfig };
    await applyCarbon8Secrets({
      kubeconfig,
      envLocal,
      walgRole: 'primary',
      environment: 'production',
      domain: DOMAIN,
      restore,
    });
    await applyObservabilitySecrets({ kubeconfig, envLocal, domain: DOMAIN });
    await applySecrets({
      env,
      secrets: [
        {
          namespace: 'kube-system',
          name: 'carbon-autoscaler-config',
          manifest: carbonAutoscalerSecretYaml({
            token: NEW,
            configJson: '{"nodeGroups":[]}',
            env: caEnv,
          }),
        },
      ],
      description: 'applyK3sManifests: Secret/carbon-autoscaler-config',
    });
  };

  /** One Secret applied as every writer in src/ applies it: the CLI's argv, the manifest on stdin. */
  const applyAsCli = (manifest: string) => kube([...SECRET_APPLY_ARGV], manifest);
  /** The marker's own writer: the merge patch setRestoreMarker, clearRestoreMarker and finishDeployRestore send. */
  const patchMarker = (stringData: Record<string, string>) =>
    kube([
      '-n',
      'carbon8',
      'patch',
      'secret',
      'carbon8-infra-secrets',
      '--type=merge',
      '-p',
      JSON.stringify({ stringData }),
    ]);
  const keysOf = (secret: readonly [string, string]) => Object.keys(read(...secret).data).sort();
  const versions = () => readAppSecretVersions({ env: { ...process.env, KUBECONFIG: kubeconfig } });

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
    "a first deploy's Secrets carry no last-applied annotation and hold no value as text",
    async () => {
      for (const ns of ['carbon8', 'carbon8-observability']) {
        kube(['create', 'namespace', ns]);
      }

      await deploy();

      for (const [namespace, name] of SECRETS) {
        const secret = read(namespace, name);
        expect(secret.annotations, `${namespace}/${name}`).not.toHaveProperty(LAST_APPLIED);
        expect(secret.text, `${namespace}/${name}`).not.toContain(NEW);
        expect(secret.managers, `${namespace}/${name}`).toEqual(['carbon8-cli:Apply']);
      }
      expect(read('carbon8', 'carbon8-app-secrets').data.BETTER_AUTH_SECRET).toBe(NEW);
      expect(read('carbon8', 'carbon8-infra-secrets').data.DB_PASSWORD).toBe(NEW);
      expect(read('carbon8-observability', 'grafana-secrets').data.ADMIN_PASSWORD).toBe(NEW);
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

  it(
    'the apiserver removes a data key the CLI stops applying, and never a stringData one',
    () => {
      applyAsCli(secretManifest('vctest-as-data', { A: 'a', B: 'b' }));
      expect(read('carbon8', 'vctest-as-data').data).toEqual({ A: 'a', B: 'b' });
      applyAsCli(secretManifest('vctest-as-data', { A: 'a' }));
      expect(read('carbon8', 'vctest-as-data').data).toEqual({ A: 'a' });

      // The same two applies with the values under stringData, as the CLI
      // wrote them before: the apiserver folds them into data and keeps no
      // owner for the keys they became, so B is there for good.
      const asStringData = (values: Record<string, string>) =>
        [
          'apiVersion: v1',
          'kind: Secret',
          'metadata: {name: vctest-as-string-data, namespace: carbon8}',
          `stringData: ${JSON.stringify(values)}`,
        ].join('\n');
      applyAsCli(asStringData({ A: 'a', B: 'b' }));
      applyAsCli(asStringData({ A: 'a' }));
      expect(read('carbon8', 'vctest-as-string-data').data).toEqual({ A: 'a', B: 'b' });
    },
    LONG,
  );

  it(
    'a value comes back from the apiserver byte for byte: unicode, empty, multi-line',
    () => {
      const values = {
        UNICODE: 'pässwörd ✓ 日本語 🔑',
        EMPTY: '',
        MULTI_LINE: '[default]\naws_access_key_id=AK\naws_secret_access_key=SK\n',
        HOSTILE: `x: "dq" 'sq' #hash \\bs {x} $HOME`,
        // Its base64 is "0400", a number to YAML unless quoted.
        NUMBER_LOOKING: '\u04cd4',
      };
      applyAsCli(secretManifest('vctest-values', values));
      expect(read('carbon8', 'vctest-values').data).toEqual(values);
    },
    LONG,
  );

  it(
    'a key a deploy stops sending leaves the Secret, and the app rolls for it',
    async () => {
      const withRedis = {
        ...ENV_LOCAL,
        REDIS_ENABLED: 'true',
        REDIS_PASSWORD: REDIS,
        PLAUSIBLE_DOMAIN: 'example.test',
      };
      await deploy({ envLocal: withRedis, caEnv: { VCTEST_PROJECT_ID: 'p-1' } });
      expect(read(...APP).data.REDIS_URL).toBe(`redis://:${REDIS}@redis:6379`);
      expect(read(...APP).data.PLAUSIBLE_DOMAIN).toBe('example.test');
      expect(read(...INFRA).data.REDIS_PASSWORD).toBe(REDIS);
      expect(read(...AUTOSCALER).data.VCTEST_PROJECT_ID).toBe('p-1');
      const withIt = await versions();

      // What `carbon8 remove redis` leaves in .env: the flag false, the
      // password still there. And a provider that reads no extra env. Redis
      // is part of k8s/base, so the app keeps REDIS_URL; only the flag moves.
      const removed = { ...withRedis, REDIS_ENABLED: 'false' };
      await deploy({ envLocal: removed });
      expect(read(...APP).data.REDIS_URL).toBe(`redis://:${REDIS}@redis:6379`);
      expect(read(...APP).data.REDIS_ENABLED).toBe('false');
      expect(read(...INFRA).data.REDIS_PASSWORD).toBe(REDIS);
      expect(keysOf(AUTOSCALER)).toEqual(['config.json', 'token']);
      const withoutIt = await versions();
      expect(withoutIt).not.toBe(withIt);
      // Only the app's Secret moved: nothing left the infra one.
      expect(withoutIt.split(',')[1]).toBe(withIt.split(',')[1]);

      // A key that only leaves, nothing else changed (`configure` cleared
      // the analytics domain): gone, not written empty, and the app Secret's
      // version alone moves, which is what rolls the app.
      const { PLAUSIBLE_DOMAIN: _cleared, ...cleared } = removed;
      await deploy({ envLocal: cleared });
      expect(keysOf(APP)).not.toContain('PLAUSIBLE_DOMAIN');
      const [appBefore, infraBefore] = withoutIt.split(',');
      const [appAfter, infraAfter] = (await versions()).split(',');
      expect(appAfter).not.toBe(appBefore);
      expect(infraAfter).toBe(infraBefore);

      // The same deploy again rolls nothing.
      await deploy({ envLocal: cleared });
      expect(await versions()).toBe(`${appAfter},${infraAfter}`);
      for (const secret of [APP, INFRA, AUTOSCALER]) {
        expect(read(...secret).managers, secret[1]).toEqual(['carbon8-cli:Apply']);
      }
    },
    LONG,
  );

  it(
    "a key another writer patched in survives the deploy's apply, set and cleared",
    async () => {
      // `carbon8 restore` sets the marker with a patch of its own.
      const marker = restoreMarkerStringData({ ...RESTORE, origin: 'restore' });
      patchMarker(marker);
      await deploy();
      const set = read(...INFRA);
      expect(set.data).toMatchObject(marker);
      expect(set.data.DB_PASSWORD).toBe(NEW);
      // Both writers own fields; the apiserver lists them by last write, which is no part of this.
      expect([...set.managers].sort()).toEqual(['carbon8-cli:Apply', 'kubectl-patch:Update']);

      // Its clear writes every key empty; a deploy after that changes nothing.
      const empty = restoreMarkerStringData(null);
      patchMarker(empty);
      const cleared = read(...INFRA);
      expect(cleared.data).toMatchObject(empty);
      await deploy();
      const after = read(...INFRA);
      expect(after.data).toMatchObject(empty);
      expect(after.resourceVersion).toBe(cleared.resourceVersion);
    },
    LONG,
  );

  it(
    "the marker deploy -restore applies itself is the patch's again once cleared, and stays",
    async () => {
      // The CLI takes the marker keys over from the patch (--force-conflicts).
      await deploy({ restore: RESTORE });
      const marker = restoreMarkerStringData({ ...RESTORE, origin: 'deploy' });
      expect(read(...INFRA).data).toMatchObject(marker);

      // finishDeployRestore's clear changes every value, so the keys leave
      // the CLI's fields: the next deploy, which sends no marker, does not
      // remove them, and the db pod's optional secretKeyRefs read them empty.
      const empty = restoreMarkerStringData(null);
      patchMarker(empty);
      const cleared = read(...INFRA);
      await deploy();
      const after = read(...INFRA);
      expect(after.data).toMatchObject(empty);
      expect(after.data.DB_PASSWORD).toBe(NEW);
      expect(after.resourceVersion).toBe(cleared.resourceVersion);
    },
    LONG,
  );
});
