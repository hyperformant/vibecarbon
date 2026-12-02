/**
 * The CLI hands the provider API token to the cluster after boot.
 *
 * A k8s cluster's cloud controller and CSI driver read the provider API token
 * from kube-system Secrets. The master's boot script used to be their only
 * source, which put the token in the master's user data: the provider keeps
 * that for the server's life, and Pulumi kept it in its state in plaintext (it
 * seals it now, lib/iac/state-seal.js). deployK3s now applies the same Secrets
 * itself (applyCloudSecrets), on every deploy, once the apiserver serves, so
 * the boot script can stop carrying the token.
 *
 * What this file proves:
 *   - census: each k8s provider's k8sCloudSecrets names exactly the Secrets
 *     and keys the upstream manifests its master boot script applies
 *     require (a record of their secretKeyRefs,
 *     tests/_shared/cloud-secret-readers.ts, held to the URLs the script
 *     applies), each holding the token, and every reference reads one of
 *     them; the boot script itself creates no Secret; the cluster autoscaler
 *     reads only its own Secret; a provider without a k8s tier hands over
 *     nothing;
 *   - applyCloudSecrets: one `kubectl apply --server-side --force-conflicts
 *     --field-manager=vibecarbon-cli -f -`, with every Secret on stdin; the
 *     token never on argv, never in a log line or the error; no token
 *     refuses before kubectl runs, saying what to do next; a first deploy
 *     is one read per Secret and that apply, nothing else;
 *   - the token check: a token the Secrets don't hold yet (a rotation, or a
 *     first deploy) is read against the cluster's master with each k8s
 *     provider's own getServer, once, before anything is listed or applied;
 *     a 401, 403 or 404, another server, a failed read or no master id
 *     refuses with every Secret as it was, naming the variable and where it
 *     came from; Secrets that already hold the token make no call;
 *   - restarts: each Secret is read before the apply, its values kept as
 *     keyed digests and never printed; a Secret this deploy changes restarts
 *     exactly the workloads that read it (found from their pod templates,
 *     secretReaders); an unchanged one, or one it creates, restarts nothing
 *     and lists nothing (the kubelet starts a reader waiting for a new one,
 *     tests/integration/docker/k8s-secret-readers-restart.test.ts); a failed
 *     restart fails the deploy with the command to run;
 *   - deployK3s: the call has its own perf span, runs after the control-plane
 *     gate and the restore-marker read, before the k3s-apply skip gate, in a
 *     block no condition guards, so a first deploy, a warm redeploy, `deploy
 *     -restore` and the k8s-ha standby all run it. Source-level, as the other
 *     deployK3s ordering guards (k3s-deploy-markers.test.ts): deployK3s needs
 *     Pulumi, ssh and a cluster to run. Biome's formatter is part of `pnpm
 *     lint`, so indentation is nesting here.
 *
 * What the server-side apply does on a real apiserver:
 * tests/integration/docker/k8s-cloud-secrets-takeover.test.ts.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAll } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_SECRET_READERS,
  CLOUD_SECRETS_ZONE,
  type CloudSecretReaders,
  COMPANION_VALUES,
  cloudSecretsOf,
  manifestUrls,
  OPERATOR_COMPANIONS,
  stubOperatorCompanions,
} from '../../_shared/cloud-secret-readers.js';
import { k8sCensusProviders } from '../../_shared/k8s-built-ahead.js';
import { masterInitSecrets } from '../../_shared/master-init-secrets.js';
import { readRepoFile } from '../../_shared/source-files.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';

type Call = { argv: string[]; input?: string; env?: NodeJS.ProcessEnv };
const calls: Call[] = [];
/** A kubectl call whose argv (after `kubectl`) this matches fails with kubectlFails. */
let failWhen: RegExp | null = null;
let kubectlFails: Error | null = null;

/** The Secrets the fake apiserver holds, `namespace/name` to decoded data. */
const cluster = new Map<string, Record<string, string>>();
/** A workload as `get deployments,statefulsets,daemonsets,cronjobs -o json` lists it. */
type Workload = {
  kind: string;
  metadata: { name: string };
  spec: {
    strategy?: Record<string, unknown>;
    template?: { spec: Record<string, unknown> };
    jobTemplate?: { spec: { template: { spec: Record<string, unknown> } } };
  };
};
/** The pod templates `get deployments,statefulsets,daemonsets,cronjobs -o json` lists, per namespace. */
let workloads: Record<string, Workload[]> = {};
/** What `get secret -o json` prints instead of the Secret, when set. */
let secretOutput: string | null = null;
/** A Secret as `kubectl get -o json` prints it. */
function secretJson(namespace: string, name: string, data: Record<string, string>) {
  const encoded = Object.fromEntries(
    Object.entries(data).map(([k, v]) => [k, Buffer.from(v).toString('base64')]),
  );
  return JSON.stringify({
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name, namespace, resourceVersion: '4242' },
    data: encoded,
    type: 'Opaque',
  });
}

/**
 * kubectl against `cluster`: reads, the server-side apply, the workload list,
 * strategy patches, restarts and rollout waits.
 */
function fakeKubectl(args: string[], input?: string): string {
  if (failWhen?.test(args.join(' ')) && kubectlFails) throw kubectlFails;
  if (args[0] === '-n' && args[2] === 'get' && args[3] === 'secret') {
    const data = cluster.get(`${args[1]}/${args[4]}`);
    if (secretOutput !== null) return secretOutput;
    return data ? secretJson(args[1], args[4], data) : '';
  }
  if (args[0] === 'apply') {
    for (const doc of loadAll(String(input)) as {
      metadata: { namespace: string; name: string };
      data: Record<string, string>;
    }[]) {
      const key = `${doc.metadata.namespace}/${doc.metadata.name}`;
      cluster.set(key, {
        ...cluster.get(key),
        ...Object.fromEntries(
          Object.entries(doc.data).map(([k, v]) => [k, Buffer.from(v, 'base64').toString('utf8')]),
        ),
      });
    }
    return '';
  }
  if (
    args[0] === '-n' &&
    args[2] === 'get' &&
    args[3] === 'deployments,statefulsets,daemonsets,cronjobs'
  ) {
    return JSON.stringify({ apiVersion: 'v1', kind: 'List', items: workloads[args[1]] ?? [] });
  }
  if (args[0] === '-n' && args[2] === 'rollout' && args[3] === 'restart') {
    return args
      .slice(4)
      .map((r) => `${r} restarted\n`)
      .join('');
  }
  if (args[0] === '-n' && args[2] === 'rollout' && args[3] === 'status') {
    return `${args[4]} successfully rolled out\n`;
  }
  if (
    args[0] === '-n' &&
    args[2] === 'patch' &&
    args[3].startsWith('deployment/') &&
    args[4] === '--type=merge'
  ) {
    const item = (workloads[args[1]] ?? []).find(
      (w) => w.kind === 'Deployment' && `deployment/${w.metadata.name}` === args[3],
    );
    if (!item) throw new Error(`Error from server (NotFound): ${args[3]} not found`);
    const { strategy } = (JSON.parse(args[6]) as { spec: { strategy: Record<string, unknown> } })
      .spec;
    item.spec.strategy = Object.fromEntries(Object.entries(strategy).filter(([, v]) => v !== null));
    return `${args[3].replace('deployment/', 'deployment.apps/')} patched\n`;
  }
  throw new Error(`the fake kubectl has no answer for: kubectl ${args.join(' ')}`);
}

vi.mock('../../../src/lib/command.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../../src/lib/command.js');
  return {
    ...actual,
    runCommandAsync: vi.fn(async (argv: string[], opts: { input?: string; env?: never }) => {
      calls.push({ argv, input: opts?.input, env: opts?.env });
      return fakeKubectl(argv.slice(1), opts?.input);
    }),
  };
});

const { SECRET_APPLY_ARGV } = await import('../../../src/lib/deploy/k8s/secret-apply.js');
const {
  applyCloudSecrets,
  readSecretFingerprints,
  restartSecretReaders,
  secretDataChanged,
  secretReaders,
  takesHostPorts,
} = await import('../../../src/lib/deploy/k8s/k3s.js');
const { PROVIDERS } = await import('../../../src/lib/providers/index.js');
const { runCommandAsync } = await import('../../../src/lib/command.js');
const { formatDotenvLine } = await import('../../../src/lib/dotenv.js');
const { BaseProvider } = await import('../../../src/lib/providers/base.js');

/** Marks every place the token could leak; the rest makes it YAML-hostile. */
const MARK = 'vc-sentinel-token-7f3a';
const TOKEN = `${MARK}: "dq" 'sq' #hash \\bs {x}`;
const KUBECONFIG = '/tmp/vc-test-kubeconfig';
/** The cluster's master server, as the provisioning recorded it. */
const MASTER_ID = '4242';

/**
 * The provider's API as the token check reaches it (each provider's own
 * getServer, through fetch): `apiStatus` for every read, a body with
 * `apiServerId` as the server on a 200 (each provider's shape at once), its
 * error otherwise. `apiThrows` makes fetch itself fail. Each read is kept,
 * with whether it carried the token this deploy hands over.
 */
let apiStatus = 200;
let apiServerId = MASTER_ID;
let apiThrows: Error | null = null;
const apiReads: { url: string; bearer: string | null; xAuthToken: string | null }[] = [];
async function fakeFetch(input: unknown, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  apiReads.push({
    url: String(input),
    bearer: headers.get('authorization'),
    xAuthToken: headers.get('x-auth-token'),
  });
  if (apiThrows) throw apiThrows;
  const id = Number(apiServerId);
  // Vultr's error is a string where Hetzner's is an object, so it gets its own.
  const vultr = String(input).startsWith(`${PROVIDERS.vultr.API_BASE}/`);
  const body =
    apiStatus === 200
      ? { server: { id }, droplet: { id }, instance: { id }, id }
      : vultr
        ? { error: 'Invalid instance-id.', status: apiStatus }
        : {
            error: { message: 'server not found' },
            message: 'The resource you were accessing could not be found.',
            errors: [{ reason: 'Not found' }],
          };
  return new Response(JSON.stringify(body), {
    status: apiStatus,
    headers: { 'content-type': 'application/json' },
  });
}

// Scaleway's Secret carries the operator's access key and project id beside
// the token, and its k8sCloudSecrets refuses without them. Stubbed here, as
// the tests are collected, and again before each test, since the token
// checks' afterEach unstubs every env.
stubOperatorCompanions();
beforeEach(() => {
  stubOperatorCompanions();
});

const K8S_PROVIDERS = k8sCensusProviders('csi');
const OTHER_PROVIDERS = Object.entries(PROVIDERS).filter(
  ([id]) => !K8S_PROVIDERS.some(([k8sId]) => k8sId === id),
);

/** A Secret key as one string, for set comparisons. */
const keyAt = (namespace: string, secret: string, key: string) => `${namespace}/${secret}:${key}`;

/**
 * The keys a provider's readers require, `namespace/secret:key`: each
 * non-optional ref's key, and for an `(envFrom)` ref, which takes the whole
 * Secret, the keys its record's `envFromKeys` names. An `(envFrom)` ref with
 * no entry, or an entry no `(envFrom)` ref names, throws: the record would
 * say nothing of what the reader needs, or of whom.
 */
function requiredKeys({ refs, envFromKeys = {} }: CloudSecretReaders): string[] {
  const named = new Set<string>();
  const keys = refs
    .filter(({ optional }) => !optional)
    .flatMap(({ namespace, secret, key }) => {
      if (key !== '(envFrom)') return [keyAt(namespace, secret, key)];
      const at = `${namespace}/${secret}`;
      named.add(at);
      if (!envFromKeys[at])
        throw new Error(`${at} is read through envFrom, and envFromKeys names none of its keys`);
      return envFromKeys[at].map((k) => keyAt(namespace, secret, k));
    });
  for (const at of Object.keys(envFromKeys)) {
    if (!named.has(at)) throw new Error(`envFromKeys names ${at}, which no (envFrom) ref reads`);
  }
  return [...new Set(keys)].sort();
}

describe('k8sCloudSecrets is exactly what the upstream manifests read', () => {
  it('there are k8s providers to check, each with a record of its readers', () => {
    expect(K8S_PROVIDERS.length).toBeGreaterThan(0);
    expect(Object.keys(CLOUD_SECRET_READERS).sort()).toEqual(
      K8S_PROVIDERS.map(([id]) => id).sort(),
    );
  });

  it.each(K8S_PROVIDERS)(
    '%s: the record is of the manifests its master boot script applies',
    async (id, Provider) => {
      const script = await Provider.getK8sMasterUserData({});
      expect(manifestUrls(script)).toEqual(CLOUD_SECRET_READERS[id].manifests);
    },
  );

  it.each(K8S_PROVIDERS)(
    '%s: every key a reader requires and no other, each holding the token or its companion',
    (id, Provider) => {
      const secrets = cloudSecretsOf(Provider, TOKEN);
      const written = secrets.flatMap(({ namespace, name, stringData }) =>
        Object.keys(stringData).map((key) => keyAt(namespace, name, key)),
      );
      expect(written.sort()).toEqual(requiredKeys(CLOUD_SECRET_READERS[id]));
      for (const { stringData } of secrets) {
        for (const [key, value] of Object.entries(stringData)) {
          expect(value, key).toBe(COMPANION_VALUES[id]?.[key] ?? TOKEN);
        }
      }
      // An optional key reads one of these Secrets too, so nothing reads a
      // Secret the CLI does not write.
      const names = new Set(secrets.map(({ namespace, name }) => `${namespace}/${name}`));
      for (const { namespace, secret } of CLOUD_SECRET_READERS[id].refs) {
        expect(names).toContain(`${namespace}/${secret}`);
      }
    },
  );

  it('Scaleway: SCW_SECRET_KEY holds the token, the other three its companions and the zone', () => {
    expect(cloudSecretsOf(PROVIDERS.scaleway, TOKEN)).toEqual([
      {
        namespace: 'kube-system',
        name: 'scaleway-csi-secret',
        stringData: {
          SCW_ACCESS_KEY: OPERATOR_COMPANIONS.SCALEWAY_ACCESS_KEY,
          SCW_SECRET_KEY: TOKEN,
          SCW_DEFAULT_PROJECT_ID: OPERATOR_COMPANIONS.SCALEWAY_DEFAULT_PROJECT_ID,
          SCW_DEFAULT_ZONE: CLOUD_SECRETS_ZONE,
        },
      },
    ]);
    expect(COMPANION_VALUES.scaleway).toEqual({
      SCW_ACCESS_KEY: OPERATOR_COMPANIONS.SCALEWAY_ACCESS_KEY,
      SCW_DEFAULT_PROJECT_ID: OPERATOR_COMPANIONS.SCALEWAY_DEFAULT_PROJECT_ID,
      SCW_DEFAULT_ZONE: CLOUD_SECRETS_ZONE,
    });
  });

  it('Scaleway refuses with no zone or no companions', () => {
    // An empty SCW_DEFAULT_ZONE leaves the CSI controller without a zone, and
    // a missing companion without a credential it can use.
    for (const region of ['', undefined]) {
      expect(() =>
        PROVIDERS.scaleway.k8sCloudSecrets({ token: TOKEN, region: region as string }),
      ).toThrow(/zone/);
    }
    // Empty, not undefined: in this file `vi.stubEnv(key, undefined)` left the
    // stubbed value in place (the cause was not found), and readOperatorVar
    // reads '' as unset.
    vi.stubEnv('SCALEWAY_DEFAULT_PROJECT_ID', '');
    expect(() => cloudSecretsOf(PROVIDERS.scaleway, TOKEN)).toThrow(
      /^Scaleway needs SCALEWAY_DEFAULT_PROJECT_ID set alongside SCALEWAY_SECRET_KEY/,
    );
    vi.stubEnv('SCALEWAY_ACCESS_KEY', '');
    expect(() => cloudSecretsOf(PROVIDERS.scaleway, TOKEN)).toThrow(
      /^Scaleway needs SCALEWAY_ACCESS_KEY and SCALEWAY_DEFAULT_PROJECT_ID set/,
    );
  });

  it('an envFrom ref expands to its envFromKeys', () => {
    const ref = { workload: 'deployment/d', namespace: 'ns', secret: 's', key: '(envFrom)' };
    expect(
      requiredKeys({
        manifests: [],
        refs: [ref, { ...ref, key: 'other', optional: true }, { ...ref, secret: 't', key: 'k' }],
        envFromKeys: { 'ns/s': ['B', 'A'] },
      }),
    ).toEqual(['ns/s:A', 'ns/s:B', 'ns/t:k']);
  });

  it('an (envFrom) ref without envFromKeys fails the census, and so does an entry no ref names', () => {
    const ref = { workload: 'deployment/d', namespace: 'ns', secret: 's', key: '(envFrom)' };
    expect(() => requiredKeys({ manifests: [], refs: [ref] })).toThrow(
      'ns/s is read through envFrom, and envFromKeys names none of its keys',
    );
    expect(() =>
      requiredKeys({ manifests: [], refs: [{ ...ref, key: 'k' }], envFromKeys: { 'ns/s': ['A'] } }),
    ).toThrow('envFromKeys names ns/s, which no (envFrom) ref reads');
  });

  it.each(OTHER_PROVIDERS)('%s has no k8s tier, so no cloud Secrets', (_id, Provider) => {
    expect(cloudSecretsOf(Provider, TOKEN)).toEqual([]);
  });

  it('the base class has none', () => {
    expect(cloudSecretsOf(BaseProvider, TOKEN)).toEqual([]);
  });

  it('the cluster autoscaler reads only its own Secret, none of these', () => {
    const docs = loadAll(readRepoFile('carbon/k8s/base/cluster-autoscaler/deployment.yaml')) as {
      spec?: { template?: { spec?: Record<string, never> } };
    }[];
    const read = new Set<string>();
    for (const doc of docs) {
      const pod = (doc?.spec?.template?.spec ?? {}) as {
        containers?: { env?: { valueFrom?: { secretKeyRef?: { name: string } } }[] }[];
        volumes?: { secret?: { secretName: string } }[];
      };
      for (const c of pod.containers ?? []) {
        for (const e of c.env ?? []) {
          if (e.valueFrom?.secretKeyRef) read.add(e.valueFrom.secretKeyRef.name);
        }
      }
      for (const v of pod.volumes ?? []) if (v.secret) read.add(v.secret.secretName);
    }
    expect([...read]).toEqual(['carbon-autoscaler-config']);
  });
});

describe('docs/deploy-hetzner.md says where the token lives, in each mode', () => {
  const doc = readRepoFile('docs/deploy-hetzner.md');
  const prerequisite = doc.slice(
    doc.indexOf('2. **A Hetzner Cloud API token**'),
    doc.indexOf('3. **S3 credentials'),
  );

  it('k8s: every Secret the CLI writes it into, by name, the autoscaler’s too', () => {
    const names = [
      ...cloudSecretsOf(PROVIDERS.hetzner, TOKEN).map(({ name }) => name),
      'carbon-autoscaler-config',
    ];
    const flat = prerequisite.replace(/\s+/g, ' ');
    expect(flat).toContain(
      `each deploy writes it into ${names.length === 2 ? 'two' : names.length} \`kube-system\` Secrets`,
    );
    for (const name of names) expect(flat).toContain(`\`${name}\``);
    expect(flat).toContain('On compose it stays on your machine, and the servers never hold it.');
    expect(flat).toContain('except a master an earlier vibecarbon made');
  });

  it('never says the servers never hold it without saying which mode', () => {
    expect(doc).not.toMatch(
      /on your machine: the servers never hold it|Your DNS token stays on your machine; the servers never hold it/,
    );
  });
});

describe('the token reaches the cluster only through applyCloudSecrets', () => {
  // The boot script makes no Secret by any means, a command or a manifest.
  it.each(K8S_PROVIDERS)('%s: the boot script creates no Secret', async (_id, Provider) => {
    const script = await Provider.getK8sMasterUserData({});
    expect(masterInitSecrets(script)).toEqual([]);
    expect(script).not.toMatch(/^\s*kind:\s*["']?Secret["']?\s*$/m);
  });
});

describe('applyCloudSecrets', () => {
  let logged: string[];

  beforeEach(() => {
    calls.length = 0;
    cluster.clear();
    workloads = {};
    secretOutput = null;
    failWhen = null;
    kubectlFails = null;
    apiStatus = 200;
    apiServerId = MASTER_ID;
    apiThrows = null;
    apiReads.length = 0;
    vi.stubGlobal('fetch', fakeFetch);
    logged = [];
    const record = (...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    };
    vi.spyOn(console, 'error').mockImplementation(record);
    vi.spyOn(console, 'log').mockImplementation(record);
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      logged.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      logged.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** applyCloudSecrets with TOKEN, or with the token given, undefined included, on prod's cluster. */
  const apply = (Provider: typeof BaseProvider, ...token: [string?]) =>
    applyCloudSecrets({
      kubeconfig: KUBECONFIG,
      ProviderClass: Provider,
      token: token.length > 0 ? token[0] : TOKEN,
      region: CLOUD_SECRETS_ZONE,
      masterId: MASTER_ID,
      environment: 'prod',
      operatorEnv: 'prod',
    });
  const kubectl = (verb: string) =>
    calls.filter(({ argv }) => argv.includes(verb)).map(({ argv }) => argv);
  const applies = () => calls.filter(({ argv }) => argv[1] === 'apply');
  const rollout = (verb: string) =>
    calls.filter(({ argv }) => argv[3] === 'rollout' && argv[4] === verb).map(({ argv }) => argv);
  const restarts = () => rollout('restart');
  const waits = () => rollout('status');
  const strategyPatches = () =>
    calls
      .filter(({ argv }) => argv[3] === 'patch' && argv[4].startsWith('deployment/'))
      .map(({ argv }) => argv);
  /** Every Secret this provider hands over, as the cluster holds them with `token`. */
  const holdAll = (Provider: typeof BaseProvider, token: string) => {
    for (const { namespace, name, stringData } of cloudSecretsOf(Provider, token)) {
      cluster.set(`${namespace}/${name}`, { ...stringData });
    }
  };
  /** A Deployment whose container reads `secret`'s `key` into its env, as the upstream CCM/CSI do. */
  const envReader = (name: string, secret: string, key = 'token'): Workload => ({
    kind: 'Deployment',
    metadata: { name },
    spec: {
      template: {
        spec: {
          containers: [
            {
              name: 'c',
              env: [{ name: 'TOKEN', valueFrom: { secretKeyRef: { name: secret, key } } }],
            },
          ],
        },
      },
    },
  });
  /** envReader with `kind`, its pod spec, its container and its spec added to. */
  const readerLike = (
    name: string,
    secret: string,
    {
      kind = 'Deployment',
      pod = {},
      container = {},
      spec = {},
    }: {
      kind?: string;
      pod?: Record<string, unknown>;
      container?: Record<string, unknown>;
      spec?: Record<string, unknown>;
    },
  ): Workload => {
    const base = envReader(name, secret);
    const [c] = base.spec.template.spec.containers as Record<string, unknown>[];
    return {
      kind,
      metadata: base.metadata,
      spec: {
        ...spec,
        template: { spec: { ...pod, containers: [{ ...c, ...container }] } },
      },
    };
  };
  const nonReaders: Workload[] = [
    envReader('reads-another-secret', 'carbon-autoscaler-config'),
    {
      kind: 'DaemonSet',
      metadata: { name: 'reads-nothing' },
      spec: { template: { spec: { containers: [{ name: 'c' }] } } },
    },
  ];
  /** One reader per Secret of this provider, beside two workloads that read none of them. */
  const readerPerSecret = (Provider: typeof BaseProvider) => {
    for (const { namespace, name } of cloudSecretsOf(Provider, TOKEN)) {
      workloads[namespace] = [...(workloads[namespace] ?? []), envReader(`reads-${name}`, name)];
    }
    for (const ns of Object.keys(workloads)) workloads[ns].push(...nonReaders);
  };
  /** A provider whose token goes into two Secrets in one namespace. */
  class TwoSecrets extends BaseProvider {
    static NAME = 'Two Secrets Cloud';
    static TOKEN_ENV = 'TWO_SECRETS_TOKEN';
    static k8sCloudSecrets({ token }: { token: string }) {
      return [
        { namespace: 'kube-system', name: 'one', stringData: { token } },
        { namespace: 'kube-system', name: 'two', stringData: { token } },
      ];
    }
    async getServer(id: string) {
      return { id };
    }
  }

  it.each(K8S_PROVIDERS)(
    '%s: one server-side apply, owned by the CLI, every Secret on stdin',
    async (_id, Provider) => {
      await apply(Provider);
      expect(applies()).toHaveLength(1);
      const [{ argv, input, env }] = applies();
      expect(argv).toEqual(['kubectl', ...SECRET_APPLY_ARGV]);
      expect(SECRET_APPLY_ARGV).toEqual([
        'apply',
        '--server-side',
        '--force-conflicts',
        '--field-manager=vibecarbon-cli',
        '-f',
        '-',
      ]);
      expect(env?.KUBECONFIG).toBe(KUBECONFIG);
      const docs = loadAll(String(input));
      expect(docs).toEqual(
        cloudSecretsOf(Provider, TOKEN).map(({ namespace, name, stringData }) => ({
          apiVersion: 'v1',
          kind: 'Secret',
          metadata: { name, namespace },
          type: 'Opaque',
          data: Object.fromEntries(
            Object.entries(stringData).map(([k, v]) => [k, Buffer.from(v).toString('base64')]),
          ),
        })),
      );
    },
  );

  it.each(K8S_PROVIDERS)(
    '%s: a first deploy is one read per Secret, then the apply, and no other kubectl call',
    async (_id, Provider) => {
      await apply(Provider);
      expect(calls.map(({ argv }) => argv)).toEqual([
        ...cloudSecretsOf(Provider, TOKEN).map(({ namespace, name }) => [
          'kubectl',
          '-n',
          namespace,
          'get',
          'secret',
          name,
          '--ignore-not-found',
          '-o',
          'json',
        ]),
        ['kubectl', ...SECRET_APPLY_ARGV],
      ]);
    },
  );

  it.each(K8S_PROVIDERS)(
    "%s: applyCloudSecrets passes the cluster's region",
    async (_id, Provider) => {
      const spy = vi.spyOn(Provider, 'k8sCloudSecrets');
      await apply(Provider);
      expect(spy).toHaveBeenCalledWith({ token: TOKEN, region: 'fr-par-1' });
      expect(spy.mock.calls.every(([values]) => values.region === CLOUD_SECRETS_ZONE)).toBe(true);
    },
  );

  it.each(K8S_PROVIDERS)(
    '%s: the token rides stdin only, never argv or a log line',
    async (_id, Provider) => {
      // The Secrets on an old token, so the restart's calls are checked too.
      holdAll(Provider, 'vc-sentinel-token-old');
      readerPerSecret(Provider);
      await apply(Provider);
      expect(restarts()).toHaveLength(1);
      // Plain, or as the manifest carries it.
      const encoded = Buffer.from(TOKEN).toString('base64');
      expect(String(applies()[0].input)).toContain(encoded);
      for (const mark of [MARK, encoded]) {
        for (const { argv } of calls) expect(argv.join(' ')).not.toContain(mark);
        expect(logged.join('\n')).not.toContain(mark);
      }
    },
  );

  it('says whose token goes where, naming every Secret', async () => {
    const lines: Record<string, string> = {};
    for (const [id, Provider] of K8S_PROVIDERS) {
      // Each provider's own cluster: none holds another's Secrets.
      cluster.clear();
      logged = [];
      await apply(Provider);
      lines[id] = logged.join('');
    }
    expect(lines).toEqual({
      hetzner: 'Handing your Hetzner Cloud API token to the cluster (kube-system/hcloud).',
      digitalocean:
        'Handing your DigitalOcean API token to the cluster (kube-system/digitalocean).',
      linode: 'Handing your Linode API token to the cluster (kube-system/linode).',
      vultr: 'Handing your Vultr API token to the cluster (kube-system/vultr-csi).',
      scaleway: 'Handing your Scaleway API token to the cluster (kube-system/scaleway-csi-secret).',
    });
  });

  it('a failed apply names the Secrets, never the token', async () => {
    failWhen = /^apply /;
    kubectlFails = Object.assign(new Error('Command failed: kubectl apply'), {
      status: 1,
      stderr: 'error: the server could not find the requested resource\n',
    });
    const err = await apply(PROVIDERS.hetzner).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('kube-system/hcloud');
    expect(err.message).not.toContain(MARK);
    expect(logged.join('\n')).not.toContain(MARK);
  });

  it.each(K8S_PROVIDERS)(
    '%s: no token, no kubectl, and where to set one',
    async (_id, Provider) => {
      for (const token of ['', undefined]) {
        await expect(apply(Provider, token)).rejects.toThrow(
          `Can't hand your ${Provider.NAME} API token to the cluster: this deploy has none. ` +
            `Set ${Provider.TOKEN_ENV} (in .env.local or your shell), then deploy again.`,
        );
      }
      expect(calls).toHaveLength(0);
      expect(logged).toEqual([]);
    },
  );

  it.each(OTHER_PROVIDERS)('%s: nothing to hand over, nothing runs', async (_id, Provider) => {
    await apply(Provider);
    expect(calls).toHaveLength(0);
    expect(logged).toEqual([]);
  });

  describe('refuses a token that cannot see this cluster, before it reaches the cluster', () => {
    const OLD = 'vc-sentinel-token-old';
    /** What each provider's API says for a server the token cannot see, as its getServer words it. */
    const NOT_FOUND: Record<string, string> = {
      hetzner: 'Failed to get server: server not found',
      digitalocean: 'Failed to get server: The resource you were accessing could not be found.',
      linode: 'Failed to get server: Not found',
      vultr: 'Failed to get server: Invalid instance-id.',
      scaleway: `Failed to get server: server ${MASTER_ID} not found in any zone`,
    };
    /** The Secrets a refusal says it left as they were, as the provider names them. */
    const secretsOf = (Provider: typeof BaseProvider) =>
      cloudSecretsOf(Provider, TOKEN)
        .map(({ namespace, name }) => `${namespace}/${name}`)
        .join(' and ');
    /** Each Secret's data as the cluster holds it now. */
    const held = (Provider: typeof BaseProvider) =>
      cloudSecretsOf(Provider, TOKEN).map(({ namespace, name }) =>
        cluster.get(`${namespace}/${name}`),
      );
    /** The cluster as an earlier deploy left it, with OLD, and one reader per Secret. */
    const rotation = (Provider: typeof BaseProvider) => {
      holdAll(Provider, OLD);
      readerPerSecret(Provider);
    };
    /**
     * How many reads the check makes when the API answers `status`: one, the
     * master's, except on Scaleway, whose getServer finds the master's zone
     * first, one probe per zone until one answers (_probeServerZone). So two
     * when it answers, one on a 401 (the probe throws), and every zone on a
     * 403 or 404.
     */
    const READS: Record<string, (status: number) => number> = {
      scaleway: (status) =>
        status === 200 ? 2 : status === 401 ? 1 : Object.keys(PROVIDERS.scaleway.REGIONS).length,
    };
    /** The reads the check made: each of the master's URL, under the provider's own header and the token it checks. */
    const expectMasterReads = (id: string, Provider: typeof BaseProvider) => {
      expect(apiReads).toHaveLength(READS[id]?.(apiStatus) ?? 1);
      const [[header, value]] = Object.entries(new Provider(TOKEN).authHeaders());
      expect(value).toContain(TOKEN);
      for (const read of apiReads) {
        expect(read.url.startsWith(`${Provider.API_BASE}/`)).toBe(true);
        expect(read.url.endsWith(`/${MASTER_ID}`)).toBe(true);
        const sent = header.toLowerCase() === 'authorization' ? read.bearer : read.xAuthToken;
        expect(sent, header).toBe(value);
      }
    };
    const tokenEnv = (Provider: typeof BaseProvider) => Provider.TOKEN_ENV;

    beforeEach(() => {
      for (const [, P] of K8S_PROVIDERS) vi.stubEnv(tokenEnv(P), TOKEN);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('every k8s provider reads a server with its own API, not the base class', () => {
      for (const [, Provider] of K8S_PROVIDERS) {
        expect(Provider.prototype.getServer).not.toBe(BaseProvider.prototype.getServer);
      }
    });

    it.each(K8S_PROVIDERS)(
      '%s: a token from another project or account refuses, and every Secret stays as it was',
      async (id, Provider) => {
        rotation(Provider);
        const before = structuredClone(held(Provider));
        apiStatus = 404;
        const err = await apply(Provider).catch((e: Error) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe(
          `Your ${Provider.NAME} API token can't see prod's cluster: ${Provider.NAME} answered ` +
            `HTTP 404 when this deploy read its master server (${MASTER_ID}) with it, so this ` +
            `deploy stopped before writing it into ${secretsOf(Provider)}, and left that Secret ` +
            `as it was. It came from ${Provider.TOKEN_ENV} in your shell environment, which wins over ` +
            ".env.local; it may be another project's or account's token. Set " +
            `${Provider.TOKEN_ENV} to a token that can see prod's cluster's servers, with read ` +
            'and write access (the cluster uses it to add nodes and attach volumes), then ' +
            `deploy prod again.\n${NOT_FOUND[id]}`,
        );
        expectMasterReads(id, Provider);
        expect(held(Provider)).toEqual(before);
        expect(applies()).toEqual([]);
        expect(kubectl('deployments,statefulsets,daemonsets,cronjobs')).toEqual([]);
        expect(restarts()).toEqual([]);
        expect((err as Error).message).not.toContain(MARK);
        expect(logged.join('\n')).not.toContain(MARK);
      },
    );

    it.each(K8S_PROVIDERS)(
      '%s: a first deploy is checked too: a new Secret is a hand-over',
      async (id, Provider) => {
        apiStatus = 404;
        await expect(apply(Provider)).rejects.toThrow("API token can't see prod's cluster");
        expectMasterReads(id, Provider);
        expect(applies()).toEqual([]);
        expect(cluster.size).toBe(0);
      },
    );

    it.each(K8S_PROVIDERS)(
      '%s: a token that sees the master is handed over, after one read',
      async (id, Provider) => {
        rotation(Provider);
        await apply(Provider);
        expectMasterReads(id, Provider);
        for (const data of held(Provider)) {
          for (const [key, value] of Object.entries(data ?? {})) {
            expect(value, key).toBe(COMPANION_VALUES[id]?.[key] ?? TOKEN);
          }
        }
        expect(restarts()).toHaveLength(1);
      },
    );

    it.each(K8S_PROVIDERS)(
      '%s: Secrets that already hold the token make no call',
      async (_id, Provider) => {
        holdAll(Provider, TOKEN);
        apiStatus = 404;
        await apply(Provider);
        expect(apiReads).toEqual([]);
        expect(applies()).toHaveLength(1);
      },
    );

    it.each([401, 403])(
      'Scaleway: HTTP %i from a zone probe refuses the same way',
      async (status) => {
        rotation(PROVIDERS.scaleway);
        apiStatus = status;
        const err = await apply(PROVIDERS.scaleway).catch((e: Error) => e);
        expect((err as Error).message).toMatch(
          new RegExp(
            `^Your Scaleway API token can't see prod's cluster: Scaleway answered HTTP ${status} `,
          ),
        );
        // The line under it is getServer's own: a 403 in every zone is a
        // refusal, a 401 the probe's answer.
        const tail = (err as Error).message.split('\n').at(-1);
        expect(tail).toEqual(
          status === 403
            ? `Failed to get server: every zone refused the read of server ${MASTER_ID} (HTTP 403)`
            : expect.stringMatching(
                new RegExp(`^Scaleway API error resolving server ${MASTER_ID} \\(401\\): `),
              ),
        );
        expectMasterReads('scaleway', PROVIDERS.scaleway);
        expect(applies()).toEqual([]);
      },
    );

    it.each([401, 403])('HTTP %i refuses the same way', async (status) => {
      rotation(PROVIDERS.hetzner);
      apiStatus = status;
      await expect(apply(PROVIDERS.hetzner)).rejects.toThrow(
        `Your Hetzner Cloud API token can't see prod's cluster: Hetzner Cloud answered HTTP ${status} `,
      );
      expect(applies()).toEqual([]);
    });

    it('an answer that is not the master refuses', async () => {
      rotation(PROVIDERS.linode);
      apiServerId = '9999';
      await expect(apply(PROVIDERS.linode)).rejects.toThrow(
        "Your Linode API token can't see prod's cluster: Linode didn't answer with that server " +
          `when this deploy read its master server (${MASTER_ID}) with it, so this deploy stopped`,
      );
      expect(applies()).toEqual([]);
    });

    it('any other failure refuses too, and says the check could not run', async () => {
      for (const fail of [
        () => {
          apiStatus = 400;
        },
        () => {
          apiThrows = new TypeError('Invalid URL');
        },
      ]) {
        cluster.clear();
        calls.length = 0;
        apiReads.length = 0;
        apiStatus = 200;
        apiThrows = null;
        rotation(PROVIDERS.digitalocean);
        fail();
        const err = await apply(PROVIDERS.digitalocean).catch((e: Error) => e);
        expect((err as Error).message).toMatch(
          new RegExp(
            "^Couldn't check that your DigitalOcean API token can see prod's cluster: reading " +
              `its master server \\(${MASTER_ID}\\) with it failed, so this deploy stopped ` +
              'before writing it into kube-system/digitalocean, and left that Secret as it was. ' +
              'Deploy prod again to check once more.\n',
          ),
        );
        expect(applies()).toEqual([]);
        expect(held(PROVIDERS.digitalocean)).toEqual([{ 'access-token': OLD }]);
      }
    });

    it('names where the token came from: the shell, .env.local, or neither', async () => {
      const source = async (token = TOKEN) => {
        cluster.clear();
        apiStatus = 404;
        const err = await apply(PROVIDERS.hetzner, token).catch((e: Error) => e);
        return (err as Error).message.match(/as it was\. (.*?); it may be/)?.[1];
      };
      expect(await source()).toBe(
        'It came from HETZNER_API_TOKEN in your shell environment, which wins over .env.local',
      );
      vi.stubEnv('HETZNER_API_TOKEN', 'vc-sentinel-another-token');
      expect(await source()).toBe('It is the token you entered for this deploy');
      vi.stubEnv('HETZNER_API_TOKEN', undefined);
      expect(await source()).toBe('It is the token you entered for this deploy');

      const { bootstrapOperatorEnv } = await import('../../../src/lib/project.js');
      const dir = createTempDir('vc-token-source-');
      const plain = 'vc-sentinel-plain-token';
      try {
        writeFileSync(join(dir, '.env.local'), `${formatDotenvLine('HETZNER_API_TOKEN', plain)}\n`);
        delete process.env.HETZNER_API_TOKEN;
        bootstrapOperatorEnv(dir);
        expect(await source(plain)).toBe(
          "It came from HETZNER_API_TOKEN in your project's .env.local",
        );
      } finally {
        bootstrapOperatorEnv(join(dir, 'none'));
        cleanupTempDir(dir);
      }
    });

    it('a passed check is kept for the deploy by digest, never the token, and only for that token and master', async () => {
      const { newTokenChecks } = await import('../../../src/lib/deploy/k8s/token-sees-cluster.js');
      const tokenChecks = newTokenChecks();
      const hand = (token: string, masterId = MASTER_ID) =>
        applyCloudSecrets({
          kubeconfig: KUBECONFIG,
          ProviderClass: PROVIDERS.hetzner,
          token,
          region: CLOUD_SECRETS_ZONE,
          masterId,
          environment: 'prod',
          operatorEnv: 'prod',
          tokenChecks,
        });
      // A failed check keeps nothing: the next one reads again.
      apiStatus = 404;
      await expect(hand(TOKEN)).rejects.toThrow("can't see prod's cluster");
      expect(tokenChecks.size).toBe(0);
      apiStatus = 200;
      await hand(TOKEN);
      expect(apiReads).toHaveLength(2);
      expect(tokenChecks.size).toBe(1);
      const kept = [...tokenChecks].join('\n');
      expect(kept).not.toContain(MARK);
      expect(kept).not.toContain(Buffer.from(TOKEN).toString('base64'));
      // The same token and master again (the autoscaler's Secret): no read.
      cluster.clear();
      await hand(TOKEN);
      expect(apiReads).toHaveLength(2);
      // Another token, or another master (a k8s-ha pair's other cluster): a read each.
      cluster.clear();
      await hand(`${TOKEN}-rotated`);
      expect(apiReads).toHaveLength(3);
      cluster.clear();
      apiServerId = '4343';
      await hand(TOKEN, '4343');
      expect(apiReads).toHaveLength(4);
      // A deploy without the record reads every time, as before.
      cluster.clear();
      apiServerId = MASTER_ID;
      await apply(PROVIDERS.hetzner);
      expect(apiReads).toHaveLength(5);
    });

    it('a k8s-ha cluster is named by its stack', async () => {
      apiStatus = 404;
      const err = await applyCloudSecrets({
        kubeconfig: KUBECONFIG,
        ProviderClass: PROVIDERS.hetzner,
        token: TOKEN,
        region: CLOUD_SECRETS_ZONE,
        masterId: MASTER_ID,
        environment: 'prod-standby',
        operatorEnv: 'prod',
      }).catch((e: Error) => e);
      expect((err as Error).message).toMatch(
        /^Your Hetzner Cloud API token can't see prod's prod-standby cluster: /,
      );
      expect((err as Error).message).toContain('then deploy prod again.');
    });

    describe("without a recorded id, the master node's", () => {
      let nodeIds: string;
      beforeEach(() => {
        nodeIds = '';
        const fake = vi.mocked(runCommandAsync).getMockImplementation();
        vi.mocked(runCommandAsync).mockImplementation(async (argv, opts) => {
          if (argv[1] === 'get' && argv[2] === 'nodes') {
            calls.push({ argv, env: opts?.env });
            if (failWhen?.test(argv.slice(1).join(' ')) && kubectlFails) throw kubectlFails;
            return nodeIds;
          }
          return fake?.(argv, opts as never) as never;
        });
      });
      const applyUnrecorded = (Provider: typeof BaseProvider) =>
        applyCloudSecrets({
          kubeconfig: KUBECONFIG,
          ProviderClass: Provider,
          token: TOKEN,
          region: CLOUD_SECRETS_ZONE,
          environment: 'prod',
          operatorEnv: 'prod',
        });

      it.each(K8S_PROVIDERS)(
        '%s: reads it from the control-plane node, by its provider prefix',
        async (id, Provider) => {
          nodeIds = `${Provider.PROVIDER_ID_PREFIX}${MASTER_ID}`;
          rotation(Provider);
          await applyUnrecorded(Provider);
          expect(kubectl('nodes')).toEqual([
            [
              'kubectl',
              'get',
              'nodes',
              '-l',
              'node-role.kubernetes.io/control-plane',
              '-o',
              'jsonpath={.items[*].spec.providerID}',
            ],
          ]);
          expectMasterReads(id, Provider);
        },
      );

      it('none there refuses, before any read, and says how to have provisioning record it', async () => {
        for (const ids of ['', 'hcloud://1 hcloud://2', 'digitalocean://4242']) {
          nodeIds = ids;
          cluster.clear();
          rotation(PROVIDERS.hetzner);
          await expect(applyUnrecorded(PROVIDERS.hetzner)).rejects.toThrow(
            "Couldn't check that your Hetzner Cloud API token can see prod's cluster: this " +
              "deploy's record of the cluster names no master server, and the master node names " +
              'none either (the cloud controller sets that only once it has the token), so this ' +
              'deploy stopped before writing it into kube-system/hcloud, and left that Secret as ' +
              'it was. Run `vibecarbon deploy prod -full`: it redoes every step, provisioning ' +
              'included, and provisioning records the id.',
          );
        }
        expect(apiReads).toEqual([]);
        expect(applies()).toEqual([]);
      });

      it("a k8s-ha cluster's record is its own: -full doesn't clear it, so the line names its file", async () => {
        nodeIds = '';
        rotation(PROVIDERS.hetzner);
        const err = await applyCloudSecrets({
          kubeconfig: KUBECONFIG,
          ProviderClass: PROVIDERS.hetzner,
          token: TOKEN,
          region: CLOUD_SECRETS_ZONE,
          environment: 'prod-standby',
          operatorEnv: 'prod',
        }).catch((e: Error) => e);
        expect((err as Error).message).toContain(
          'the master node names none either (the cloud controller sets that only once it has ' +
            'the token), so this deploy stopped before writing it into kube-system/hcloud, and ' +
            'left that Secret as it was. Delete `.vibecarbon/deploy-state-prod-standby.json` in ' +
            "your project (`-full` clears only prod's own record), then deploy prod again: it " +
            'redoes every step for prod-standby, provisioning included, and provisioning ' +
            'records the id.',
        );
        expect(apiReads).toEqual([]);
        expect(applies()).toEqual([]);
      });

      it('a node read that fails refuses', async () => {
        failWhen = /^get nodes/;
        kubectlFails = new Error('Unable to connect to the server');
        rotation(PROVIDERS.hetzner);
        await expect(applyUnrecorded(PROVIDERS.hetzner)).rejects.toThrow(
          "Couldn't check that your Hetzner Cloud API token can see prod's cluster: reading " +
            'which server its master is from the cluster failed, so this deploy stopped before ' +
            'writing it into kube-system/hcloud, and left that Secret as it was.',
        );
        expect(apiReads).toEqual([]);
        expect(applies()).toEqual([]);
      });
    });
  });

  describe('restarts what reads a changed Secret, and nothing else', () => {
    it.each(K8S_PROVIDERS)('%s: unchanged Secrets restart nothing', async (_id, Provider) => {
      holdAll(Provider, TOKEN);
      readerPerSecret(Provider);
      await apply(Provider);
      expect(applies()).toHaveLength(1);
      expect(kubectl('deployments,statefulsets,daemonsets,cronjobs')).toEqual([]);
      expect(restarts()).toEqual([]);
    });

    it.each(K8S_PROVIDERS)(
      '%s: a replaced token restarts exactly the workloads that read it',
      async (_id, Provider) => {
        holdAll(Provider, 'vc-sentinel-token-old');
        readerPerSecret(Provider);
        await apply(Provider);
        const secrets = cloudSecretsOf(Provider, TOKEN);
        const namespaces = [...new Set(secrets.map(({ namespace }) => namespace))];
        expect(restarts()).toEqual(
          namespaces.map((ns) => [
            'kubectl',
            '-n',
            ns,
            'rollout',
            'restart',
            ...secrets
              .filter(({ namespace }) => namespace === ns)
              .map(({ name }) => `deployment/reads-${name}`)
              .sort(),
          ]),
        );
        // After the apply: a pod that starts sooner would read the old token.
        const applyAt = calls.findIndex(({ argv }) => argv[1] === 'apply');
        const restartAt = calls.findIndex(({ argv }) => argv[3] === 'rollout');
        expect(restartAt).toBeGreaterThan(applyAt);
        // Found before it: a list that fails must leave the old value in place.
        const listAt = calls.findIndex(({ argv }) =>
          argv.includes('deployments,statefulsets,daemonsets,cronjobs'),
        );
        expect(listAt).toBeGreaterThan(-1);
        expect(listAt).toBeLessThan(applyAt);
      },
    );

    it('a list of what reads it that fails changes nothing, and says to deploy again', async () => {
      holdAll(PROVIDERS.linode, 'vc-sentinel-token-old');
      readerPerSecret(PROVIDERS.linode);
      failWhen = /^-n kube-system get deployments,statefulsets,daemonsets,cronjobs /;
      kubectlFails = Object.assign(new Error('Command failed: kubectl get'), {
        status: 1,
        stderr: 'error: deployments.apps is forbidden\n',
      });
      const err = await apply(PROVIDERS.linode).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe(
        "Couldn't list the workloads in kube-system to find what reads kube-system/linode, so " +
          'this deploy left it as it was. Deploy again to hand the new value over.\n' +
          'list the workloads in kube-system failed with exit 1: error: deployments.apps is forbidden',
      );
      // The next deploy finds the Secret still changed and does it all again.
      expect(applies()).toEqual([]);
      expect(cluster.get('kube-system/linode')).toEqual({ token: 'vc-sentinel-token-old' });
      expect(logged.join('\n')).not.toContain(MARK);
    });

    it.each(K8S_PROVIDERS)(
      '%s: Secrets this deploy creates restart nothing and list nothing',
      async (_id, Provider) => {
        // Waiting since the master booted: the kubelet starts each on its own
        // retry, and a restart would start a StatefulSet's pod twice.
        readerPerSecret(Provider);
        await apply(Provider);
        expect(applies()).toHaveLength(1);
        expect(kubectl('deployments,statefulsets,daemonsets,cronjobs')).toEqual([]);
        expect(restarts()).toEqual([]);
        expect(logged).toEqual([
          `Handing your ${Provider.NAME} API token to the cluster (${cloudSecretsOf(Provider, TOKEN)
            .map(({ namespace, name }) => `${namespace}/${name}`)
            .join(', ')}).`,
        ]);
      },
    );

    it('a workload list that would fail cannot fail a first deploy: none is asked for', async () => {
      readerPerSecret(PROVIDERS.linode);
      failWhen = /^-n kube-system get deployments,statefulsets,daemonsets,cronjobs /;
      kubectlFails = Object.assign(new Error('Command failed: kubectl get'), {
        status: 1,
        stderr: 'error: deployments.apps is forbidden\n',
      });
      await apply(PROVIDERS.linode);
      expect(cluster.get('kube-system/linode')).toEqual({ token: TOKEN });
      expect(restarts()).toEqual([]);
    });

    it('one Secret new and one changed in a namespace: only the changed one’s readers restart', async () => {
      cluster.set('kube-system/one', { token: 'vc-sentinel-token-old' });
      workloads['kube-system'] = [envReader('reads-one', 'one'), envReader('reads-two', 'two')];
      await apply(TwoSecrets);
      expect(restarts()).toEqual([
        ['kubectl', '-n', 'kube-system', 'rollout', 'restart', 'deployment/reads-one'],
      ]);
      expect(logged.at(-1)).toBe(
        'Restarting deployment/reads-one so it picks up the new kube-system/one: it reads it ' +
          'only when it starts.',
      );
    });

    it('only the Secret that changed: its readers restart, the other one’s do not', async () => {
      cluster.set('kube-system/one', { token: TOKEN });
      cluster.set('kube-system/two', { token: 'vc-sentinel-token-old' });
      workloads['kube-system'] = [envReader('reads-one', 'one'), envReader('reads-two', 'two')];
      await apply(TwoSecrets);
      expect(restarts()).toEqual([
        ['kubectl', '-n', 'kube-system', 'rollout', 'restart', 'deployment/reads-two'],
      ]);
    });

    it('a changed Secret nothing reads restarts nothing', async () => {
      holdAll(PROVIDERS.linode, 'vc-sentinel-token-old');
      workloads['kube-system'] = [...nonReaders];
      await apply(PROVIDERS.linode);
      expect(kubectl('deployments,statefulsets,daemonsets,cronjobs')).toHaveLength(1);
      expect(restarts()).toEqual([]);
    });

    /** A CronJob whose Jobs' pods read `secret`'s `key` into their env. */
    const cronReader = (name: string, secret: string, key = 'token'): Workload => ({
      kind: 'CronJob',
      metadata: { name },
      spec: {
        jobTemplate: {
          spec: {
            template: {
              spec: {
                containers: [
                  {
                    name: 'c',
                    env: [{ name: 'T', valueFrom: { secretKeyRef: { name: secret, key } } }],
                  },
                ],
              },
            },
          },
        },
      },
    });

    it('a CronJob that reads a changed Secret is not restarted: its next Job reads the new value', async () => {
      holdAll(PROVIDERS.linode, 'vc-sentinel-token-old');
      workloads['kube-system'] = [
        cronReader('reads-linode-nightly', 'linode'),
        envReader('reads-linode', 'linode'),
        ...nonReaders,
      ];
      await apply(PROVIDERS.linode);
      expect(restarts()).toEqual([
        ['kubectl', '-n', 'kube-system', 'rollout', 'restart', 'deployment/reads-linode'],
      ]);
      expect(waits().map((argv) => argv[5])).toEqual(['deployment/reads-linode']);
      expect(logged.join('\n')).not.toContain('cronjob/');

      // Read by a CronJob alone: nothing restarts, and nothing says so.
      calls.length = 0;
      logged = [];
      holdAll(PROVIDERS.linode, 'vc-sentinel-token-older');
      workloads['kube-system'] = [cronReader('reads-linode-nightly', 'linode'), ...nonReaders];
      await apply(PROVIDERS.linode);
      expect(restarts()).toEqual([]);
      expect(waits()).toEqual([]);
      expect(logged).toEqual([
        'Handing your Linode API token to the cluster (kube-system/linode).',
      ]);
    });

    it('says what restarts and why, in one line', async () => {
      holdAll(PROVIDERS.hetzner, 'vc-sentinel-token-old');
      workloads['kube-system'] = [
        envReader('hcloud-cloud-controller-manager', 'hcloud'),
        envReader('hcloud-csi-controller', 'hcloud'),
        ...nonReaders,
      ];
      await apply(PROVIDERS.hetzner);
      expect(logged).toEqual([
        'Handing your Hetzner Cloud API token to the cluster (kube-system/hcloud).',
        'Restarting deployment/hcloud-cloud-controller-manager and deployment/hcloud-csi-controller ' +
          'so they pick up the new kube-system/hcloud: they read it only when they start.',
      ]);
      logged = [];
      cluster.set('kube-system/linode', { token: 'vc-sentinel-token-old' });
      workloads['kube-system'] = [envReader('csi-linode-controller', 'linode'), ...nonReaders];
      await apply(PROVIDERS.linode);
      expect(logged.at(-1)).toBe(
        'Restarting deployment/csi-linode-controller so it picks up the new kube-system/linode: ' +
          'it reads it only when it starts.',
      );
      logged = [];
      holdAll(TwoSecrets, 'vc-sentinel-token-old');
      workloads['kube-system'] = [envReader('reads-one', 'one'), envReader('reads-two', 'two')];
      await apply(TwoSecrets);
      expect(logged.at(-1)).toBe(
        'Restarting deployment/reads-one and deployment/reads-two so they pick up the ' +
          'new kube-system/one and kube-system/two: they read them only when they start.',
      );
    });

    it('a restart that fails says how to restart by hand, then to deploy again before revoking', async () => {
      holdAll(PROVIDERS.linode, 'vc-sentinel-token-old');
      readerPerSecret(PROVIDERS.linode);
      failWhen = /^-n kube-system rollout restart /;
      kubectlFails = Object.assign(new Error('Command failed: kubectl rollout restart'), {
        status: 1,
        stderr: 'error: deployments.apps "reads-linode" is forbidden\n',
      });
      const err = await apply(PROVIDERS.linode).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe(
        "kube-system/linode changed, but restarting deployment/reads-linode didn't go through, " +
          'so it still runs with the old value. A deploy restarts only what reads a Secret it ' +
          'changes, and kube-system/linode already holds the new value, so restart it by hand: ' +
          `run \`KUBECONFIG='${KUBECONFIG}' kubectl -n kube-system rollout restart ` +
          'deployment/reads-linode`. Then deploy again and let it finish before you revoke the ' +
          'old token: this deploy stopped partway, so the cluster autoscaler may still hold the ' +
          'old one.\nrestart deployment/reads-linode failed with exit 1: ' +
          'error: deployments.apps "reads-linode" is forbidden',
      );
      expect(logged.join('\n')).not.toContain(MARK);
    });

    it.each(K8S_PROVIDERS)(
      '%s: waits for each restarted reader, so a deploy that succeeds left none on the old token',
      async (_id, Provider) => {
        holdAll(Provider, 'vc-sentinel-token-old');
        readerPerSecret(Provider);
        await apply(Provider);
        const restarted = restarts().flatMap((argv) => argv.slice(5).map((w) => [argv[2], w]));
        expect(restarted.length).toBeGreaterThan(0);
        expect(waits()).toEqual(
          restarted.map(([ns, w]) => [
            'kubectl',
            '-n',
            ns,
            'rollout',
            'status',
            w,
            '--timeout=300s',
          ]),
        );
        // After the restart it waits for.
        const restartAt = calls.findIndex(({ argv }) => argv[4] === 'restart');
        const firstWaitAt = calls.findIndex(({ argv }) => argv[4] === 'status');
        expect(firstWaitAt).toBeGreaterThan(restartAt);
      },
    );

    it('moves a reader whose pods take a port on their node to Recreate first, and only such a one', async () => {
      holdAll(PROVIDERS.digitalocean, 'vc-sentinel-token-old');
      const s = 'digitalocean';
      workloads['kube-system'] = [
        // hostNetwork on upstream's default strategy, as the DigitalOcean CCM.
        readerLike('host-net', s, { pod: { hostNetwork: true } }),
        readerLike('host-port', s, {
          container: { ports: [{ containerPort: 10258, hostPort: 10258 }] },
        }),
        readerLike('init-host-port', s, {
          pod: { initContainers: [{ name: 'i', ports: [{ containerPort: 9, hostPort: 9 }] }] },
        }),
        readerLike('host-net-rolling', s, {
          pod: { hostNetwork: true },
          spec: { strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: 1 } } },
        }),
        // Already Recreate, as the cluster autoscaler: nothing to move.
        readerLike('host-net-recreate', s, {
          pod: { hostNetwork: true },
          spec: { strategy: { type: 'Recreate' } },
        }),
        // A StatefulSet deletes before it creates, a DaemonSet replaces one
        // node's pod at a time.
        readerLike('host-net-sts', s, { kind: 'StatefulSet', pod: { hostNetwork: true } }),
        readerLike('host-net-ds', s, { kind: 'DaemonSet', pod: { hostNetwork: true } }),
        readerLike('container-port', s, { container: { ports: [{ containerPort: 8080 }] } }),
        readerLike('host-network-false', s, { pod: { hostNetwork: false } }),
        // A StatefulSet that takes a port and a Deployment that doesn't, one name.
        readerLike('twin', s, { kind: 'StatefulSet', pod: { hostNetwork: true } }),
        readerLike('twin', s, {}),
        // Takes a port, reads none of these Secrets: not restarted, not moved.
        readerLike('reads-another', 'carbon-autoscaler-config', { pod: { hostNetwork: true } }),
      ];
      await apply(PROVIDERS.digitalocean);
      const PATCH = '{"spec":{"strategy":{"type":"Recreate","rollingUpdate":null}}}';
      expect(strategyPatches()).toEqual(
        ['host-net', 'host-net-rolling', 'host-port', 'init-host-port'].map((w) => [
          'kubectl',
          '-n',
          'kube-system',
          'patch',
          `deployment/${w}`,
          '--type=merge',
          '-p',
          PATCH,
        ]),
      );
      // Before the restart: on a rolling update its rollout would never finish.
      const lastPatchAt = calls.findLastIndex(({ argv }) => argv[3] === 'patch');
      const restartAt = calls.findIndex(({ argv }) => argv[4] === 'restart');
      expect(lastPatchAt).toBeLessThan(restartAt);
      const strategy = (name: string) =>
        workloads['kube-system'].find((w) => w.metadata.name === name)?.spec.strategy;
      expect(strategy('host-net')).toEqual({ type: 'Recreate' });
      expect(strategy('host-net-rolling')).toEqual({ type: 'Recreate' });
      // Every reader restarts and is waited for, moved or not.
      expect(restarts()).toEqual([
        [
          'kubectl',
          '-n',
          'kube-system',
          'rollout',
          'restart',
          'daemonset/host-net-ds',
          'deployment/container-port',
          'deployment/host-net',
          'deployment/host-net-recreate',
          'deployment/host-net-rolling',
          'deployment/host-network-false',
          'deployment/host-port',
          'deployment/init-host-port',
          'deployment/twin',
          'statefulset/host-net-sts',
          'statefulset/twin',
        ],
      ]);
      expect(waits()).toHaveLength(11);
    });

    it('says why it moves one to Recreate, in the line after the restart line', async () => {
      holdAll(PROVIDERS.digitalocean, 'vc-sentinel-token-old');
      workloads['kube-system'] = [
        readerLike('digitalocean-cloud-controller-manager', 'digitalocean', {
          pod: { hostNetwork: true },
        }),
        readerLike('csi-do-controller', 'digitalocean', { kind: 'StatefulSet' }),
      ];
      await apply(PROVIDERS.digitalocean);
      expect(logged).toEqual([
        'Handing your DigitalOcean API token to the cluster (kube-system/digitalocean).',
        'Restarting deployment/digitalocean-cloud-controller-manager and statefulset/csi-do-controller ' +
          'so they pick up the new kube-system/digitalocean: they read it only when they start.',
        'Moving deployment/digitalocean-cloud-controller-manager to the Recreate strategy first: ' +
          "its pod takes a port on its node, so a new pod can't start beside the old one, and a " +
          'rolling update would keep the old one running with the old value.',
      ]);
      // The next rotation finds it on Recreate: no second move.
      logged = [];
      calls.length = 0;
      cluster.set('kube-system/digitalocean', { 'access-token': 'vc-sentinel-token-older' });
      await apply(PROVIDERS.digitalocean);
      expect(strategyPatches()).toEqual([]);
      expect(restarts()).toHaveLength(1);
    });

    it('a strategy patch that fails restarts nothing, says what to run, then to deploy again before revoking', async () => {
      holdAll(PROVIDERS.digitalocean, 'vc-sentinel-token-old');
      workloads['kube-system'] = [
        readerLike('digitalocean-cloud-controller-manager', 'digitalocean', {
          pod: { hostNetwork: true },
        }),
        readerLike('csi-do-controller', 'digitalocean', { kind: 'StatefulSet' }),
      ];
      failWhen = /^-n kube-system patch deployment\//;
      kubectlFails = Object.assign(new Error('Command failed: kubectl patch'), {
        status: 1,
        stderr: 'error: deployments.apps "digitalocean-cloud-controller-manager" is forbidden\n',
      });
      const err = await apply(PROVIDERS.digitalocean).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      const kc = `KUBECONFIG='${KUBECONFIG}' kubectl -n kube-system`;
      expect(err.message).toBe(
        'kube-system/digitalocean changed, but moving deployment/digitalocean-cloud-controller-manager ' +
          "to the Recreate strategy didn't go through, so this deploy restarted nothing and " +
          'deployment/digitalocean-cloud-controller-manager and statefulset/csi-do-controller still ' +
          'run with the old value. A deploy restarts only what reads a Secret it changes, and ' +
          'kube-system/digitalocean already holds the new value, so restart them by hand: run ' +
          `\`${kc} patch deployment/digitalocean-cloud-controller-manager --type=merge -p ` +
          `'{"spec":{"strategy":{"type":"Recreate","rollingUpdate":null}}}'\`, then \`${kc} rollout ` +
          'restart deployment/digitalocean-cloud-controller-manager statefulset/csi-do-controller`. ' +
          'Then deploy again and let it finish before you revoke the old token: this deploy ' +
          'stopped partway, so the cluster autoscaler may still hold the old one.\n' +
          'move deployment/digitalocean-cloud-controller-manager to the Recreate strategy failed ' +
          'with exit 1: error: deployments.apps "digitalocean-cloud-controller-manager" is forbidden',
      );
      expect(restarts()).toEqual([]);
      expect(waits()).toEqual([]);
      expect(logged.join('\n')).not.toContain(MARK);
    });

    it('a reader that does not finish restarting fails the deploy, by name, and says to deploy again before revoking', async () => {
      holdAll(PROVIDERS.hetzner, 'vc-sentinel-token-old');
      workloads['kube-system'] = [
        envReader('hcloud-cloud-controller-manager', 'hcloud'),
        envReader('hcloud-csi-controller', 'hcloud'),
      ];
      failWhen = /^-n kube-system rollout status deployment\/hcloud-csi-controller /;
      kubectlFails = Object.assign(new Error('Command failed: kubectl rollout status'), {
        status: 1,
        stderr: 'error: timed out waiting for the condition\n',
      });
      const err = await apply(PROVIDERS.hetzner).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe(
        "deployment/hcloud-csi-controller in kube-system didn't finish restarting within 300 s, " +
          'so it may still run with the old kube-system/hcloud. See where it stands with ' +
          `\`KUBECONFIG='${KUBECONFIG}' kubectl -n kube-system rollout status ` +
          'deployment/hcloud-csi-controller`; once it has restarted, deploy again and let it ' +
          'finish before you revoke the old token: this deploy stopped partway, so the cluster ' +
          'autoscaler may still hold the old one.\nwait for deployment/hcloud-csi-controller to ' +
          'restart failed with exit 1: error: timed out waiting for the condition',
      );
      // Each was waited for, the one that finished too: one stuck reader
      // never hides another.
      expect(waits().map((argv) => argv[5])).toEqual([
        'deployment/hcloud-cloud-controller-manager',
        'deployment/hcloud-csi-controller',
      ]);
      // Not a retry: a rollout that did not finish in 300 s is not a blip.
      expect(
        calls.filter(
          ({ argv }) => argv.includes('deployment/hcloud-csi-controller') && argv[4] === 'status',
        ),
      ).toHaveLength(1);
    });

    it('two readers that do not finish: both named, in one error', async () => {
      holdAll(PROVIDERS.hetzner, 'vc-sentinel-token-old');
      workloads['kube-system'] = [
        envReader('hcloud-cloud-controller-manager', 'hcloud'),
        envReader('hcloud-csi-controller', 'hcloud'),
      ];
      failWhen = /^-n kube-system rollout status /;
      kubectlFails = Object.assign(new Error('Command failed: kubectl rollout status'), {
        status: 1,
        stderr: 'error: timed out waiting for the condition\n',
      });
      const err = await apply(PROVIDERS.hetzner).catch((e: Error) => e);
      expect(err.message.split('\n')[0]).toBe(
        'deployment/hcloud-cloud-controller-manager and deployment/hcloud-csi-controller in ' +
          "kube-system didn't finish restarting within 300 s, so they may still run with the old " +
          'kube-system/hcloud. See where they stand with ' +
          `\`KUBECONFIG='${KUBECONFIG}' kubectl -n kube-system rollout status ` +
          'deployment/hcloud-cloud-controller-manager deployment/hcloud-csi-controller`; once ' +
          'they have restarted, deploy again and let it finish before you revoke the old token: ' +
          'this deploy stopped partway, so the cluster autoscaler may still hold the old one.',
      );
    });

    it('docs/security.md says the same: deploy again and let it finish before revoking', () => {
      const doc = readRepoFile('docs/security.md');
      const step = doc
        .split('\n')
        .find((line) => line.startsWith('5. Once that deploy has succeeded'));
      expect(step).toContain(
        'then deploy again and let it finish before you revoke the old token: a deploy that ' +
          'stopped partway may have left the cluster autoscaler on the old one.',
      );
      expect(doc).not.toMatch(/deploying again won't|the next deploy won't restart/i);
    });

    it('wait: false restarts and leaves the wait to its caller', async () => {
      const found = {
        namespace: 'kube-system',
        readers: ['deployment/cluster-autoscaler'],
        read: ['carbon-autoscaler-config'],
        recreate: [],
      };
      await restartSecretReaders({ kubeconfig: KUBECONFIG, ...found, wait: false });
      expect(restarts()).toHaveLength(1);
      expect(waits()).toEqual([]);
      await restartSecretReaders({ kubeconfig: KUBECONFIG, ...found });
      expect(waits()).toHaveLength(1);
    });

    it("a by-hand line names the cluster's kubeconfig and no other value of this process's environment", async () => {
      // The operator's own KUBECONFIG and an unrelated variable, both marked:
      // neither belongs in a message, while kubectl still runs with all of it.
      const ENV_MARK = 'vc-sentinel-env-value';
      vi.stubEnv('KUBECONFIG', `/home/op/.kube/${ENV_MARK}`);
      vi.stubEnv('VC_TEST_ENV_VALUE', ENV_MARK);
      try {
        failWhen = /^-n kube-system rollout restart /;
        kubectlFails = Object.assign(new Error('Command failed: kubectl rollout restart'), {
          status: 1,
          stderr: 'error: forbidden\n',
        });
        const err = await restartSecretReaders({
          kubeconfig: KUBECONFIG,
          namespace: 'kube-system',
          readers: ['deployment/cluster-autoscaler'],
          read: ['carbon-autoscaler-config'],
          recreate: [],
        }).catch((e: Error) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toContain(
          `\`KUBECONFIG='${KUBECONFIG}' kubectl -n kube-system rollout restart deployment/cluster-autoscaler\``,
        );
        expect((err as Error).message).not.toContain(ENV_MARK);
        const [{ env }] = calls.filter(({ argv }) => argv.includes('restart'));
        expect(env?.KUBECONFIG).toBe(KUBECONFIG);
        expect(env?.VC_TEST_ENV_VALUE).toBe(ENV_MARK);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe('the read before the apply never shows a value', () => {
    it.each(K8S_PROVIDERS)(
      '%s: nothing it read reaches stdout, stderr, a log line or an error',
      async (_id, Provider) => {
        // The Secret the cluster holds carries the token in data (base64).
        holdAll(Provider, TOKEN);
        readerPerSecret(Provider);
        await apply(Provider, 'vc-sentinel-token-new');
        const gets = kubectl('secret').filter((argv) => argv[3] === 'get');
        expect(gets.map((argv) => argv.at(-1))).toEqual(
          cloudSecretsOf(Provider, TOKEN).map(() => 'json'),
        );
        const out = logged.join('\n');
        expect(out).not.toContain(MARK);
        expect(out).not.toContain(Buffer.from(TOKEN).toString('base64').slice(0, 16));
      },
    );

    it('output that is not JSON fails without quoting it', async () => {
      holdAll(PROVIDERS.digitalocean, TOKEN);
      secretOutput = `{"data": {"access-token": "${MARK}"`;
      const err = await apply(PROVIDERS.digitalocean).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe(
        "kubectl's output for Secret kube-system/digitalocean was not the JSON it asks for.",
      );
      expect(logged.join('\n')).not.toContain(MARK);
      expect(applies()).toHaveLength(0);
    });

    it('keeps keyed digests, never a value', async () => {
      const env = { ...process.env, KUBECONFIG };
      cluster.set('kube-system/hcloud', { token: TOKEN });
      const live = await readSecretFingerprints({
        env,
        namespace: 'kube-system',
        name: 'hcloud',
        keys: ['token', 'network'],
      });
      expect(live).not.toBeNull();
      expect(Object.keys(live ?? {})).toEqual(['fingerprints']);
      expect(JSON.stringify(live)).not.toContain(MARK);
      expect(JSON.stringify(live)).not.toContain(
        Buffer.from(TOKEN).toString('base64').slice(0, 16),
      );
      expect(live?.fingerprints.network).toBe('');
      expect(secretDataChanged(live, { token: TOKEN })).toBe(false);
      expect(secretDataChanged(live, { token: `${TOKEN}x` })).toBe(true);
      expect(secretDataChanged(live, { token: TOKEN, network: '4210337' })).toBe(true);
      const absent = await readSecretFingerprints({
        env,
        namespace: 'kube-system',
        name: 'hcloud-csi',
        keys: ['token'],
      });
      expect(absent).toBeNull();
      expect(secretDataChanged(absent, { token: TOKEN })).toBe(false);
    });
  });
});

describe('takesHostPorts', () => {
  const of = (spec: Record<string, unknown>) => ({ spec: { template: { spec } } });

  it('hostNetwork, or a hostPort on any container, init ones too', () => {
    expect(takesHostPorts(of({ hostNetwork: true }))).toBe(true);
    expect(
      takesHostPorts(of({ containers: [{ ports: [{ containerPort: 80, hostPort: 80 }] }] })),
    ).toBe(true);
    expect(
      takesHostPorts(of({ containers: [{}], initContainers: [{ ports: [{ hostPort: 9 }] }] })),
    ).toBe(true);
  });

  it('nothing else: a container port alone, hostPort 0, no ports, no template', () => {
    for (const spec of [
      {},
      { hostNetwork: false },
      { containers: [{ ports: [{ containerPort: 80 }] }] },
      { containers: [{ ports: [{ containerPort: 80, hostPort: 0 }] }] },
      { containers: [{}] },
    ]) {
      expect(takesHostPorts(of(spec)), JSON.stringify(spec)).toBe(false);
    }
    expect(takesHostPorts({})).toBe(false);
    expect(takesHostPorts(undefined as never)).toBe(false);
  });
});

describe('secretReaders', () => {
  const workload = (kind: string, name: string, pod: Record<string, unknown>) => ({
    kind,
    metadata: { name },
    spec: { template: { spec: pod } },
  });
  const ref = (secret: string) => ({ secretKeyRef: { name: secret, key: 'token' } });

  it('finds every way a pod reads a Secret, in every workload kind', () => {
    const list = {
      items: [
        workload('Deployment', 'env', {
          containers: [{ name: 'c', env: [{ name: 'T', valueFrom: ref('s') }] }],
        }),
        workload('StatefulSet', 'init-env', {
          containers: [{ name: 'c' }],
          initContainers: [{ name: 'i', env: [{ name: 'T', valueFrom: ref('s') }] }],
        }),
        workload('DaemonSet', 'env-from', {
          containers: [{ name: 'c', envFrom: [{ secretRef: { name: 's' } }] }],
        }),
        workload('Deployment', 'volume', {
          containers: [{ name: 'c' }],
          volumes: [{ name: 'v', secret: { secretName: 's' } }],
        }),
        workload('Deployment', 'projected', {
          containers: [{ name: 'c' }],
          volumes: [{ name: 'v', projected: { sources: [{ secret: { name: 's' } }] } }],
        }),
        workload('Deployment', 'ephemeral', {
          containers: [{ name: 'c' }],
          ephemeralContainers: [{ name: 'e', envFrom: [{ secretRef: { name: 's' } }] }],
        }),
      ],
    };
    expect(secretReaders(list, ['s'])).toEqual([
      'daemonset/env-from',
      'deployment/env',
      'deployment/ephemeral',
      'deployment/projected',
      'deployment/volume',
      'statefulset/init-env',
    ]);
  });

  it('leaves out what reads another Secret, a ConfigMap or nothing', () => {
    const list = {
      items: [
        workload('Deployment', 'other-secret', {
          containers: [{ name: 'c', env: [{ name: 'T', valueFrom: ref('other') }] }],
          volumes: [{ name: 'v', secret: { secretName: 'other' } }],
        }),
        workload('Deployment', 'configmap', {
          containers: [
            {
              name: 'c',
              env: [{ name: 'T', valueFrom: { configMapKeyRef: { name: 's', key: 'k' } } }],
              envFrom: [{ configMapRef: { name: 's' } }],
            },
          ],
          volumes: [{ name: 'v', configMap: { name: 's' } }],
        }),
        workload('DaemonSet', 'nothing', { containers: [{ name: 'c' }] }),
      ],
    };
    expect(secretReaders(list, ['s'])).toEqual([]);
  });

  it('names a reader of two of the Secrets once, and reads an empty list as none', () => {
    const both = workload('Deployment', 'both', {
      containers: [
        {
          name: 'c',
          env: [
            { name: 'A', valueFrom: ref('a') },
            { name: 'B', valueFrom: ref('b') },
          ],
        },
      ],
    });
    expect(secretReaders({ items: [both] }, ['a', 'b'])).toEqual(['deployment/both']);
    expect(secretReaders({ items: [] }, ['a'])).toEqual([]);
    expect(secretReaders({}, ['a'])).toEqual([]);
  });
});

describe("restartSecretReaders' doc is its own", () => {
  it('its JSDoc sits right above it, and FINISH_BEFORE_REVOKE above that', () => {
    const src = readRepoFile('src/lib/deploy/k8s/k3s.js');
    const fnAt = src.indexOf('export async function restartSecretReaders(');
    const docAt = src.lastIndexOf('/**', fnAt);
    const doc = src.slice(docAt, fnAt);
    expect(doc).toMatch(/^\/\*\*\n \* Restart the workloads that read Secrets/);
    expect(doc).toMatch(
      /@returns \{Promise<string\[\]>\} what it restarted, as `kind\/name`\n \*\/\n$/,
    );
    expect(src.indexOf('export const FINISH_BEFORE_REVOKE =')).toBeLessThan(docAt);
  });
});

describe('deployK3s hands the token over on every deploy', () => {
  const K3S = readRepoFile('src/lib/deploy/k8s/k3s.js');
  const BODY = K3S.slice(K3S.indexOf('async function deployK3sSteps('));
  const LINES = BODY.split('\n');
  const tpl = (s: string) => s.replaceAll('#{', '$' + '{');

  /** The text of the span `perfAsync(\`deploy.${perfPrefix}.<name>\`, ...)`, to its closing paren. */
  function span(name: string): { at: number; end: number; text: string } {
    const at = BODY.indexOf(tpl(`perfAsync(\`deploy.#{perfPrefix}.${name}\``));
    expect(at, `span ${name}`).toBeGreaterThan(-1);
    let depth = 0;
    for (let i = at + 'perfAsync'.length; i < BODY.length; i++) {
      if (BODY[i] === '(') depth++;
      else if (BODY[i] === ')' && --depth === 0) {
        return { at, end: i + 1, text: BODY.slice(at, i + 1) };
      }
    }
    throw new Error(`unbalanced span ${name}`);
  }

  /** The line an offset into BODY sits on. */
  const lineOf = (at: number) => BODY.slice(0, at).split('\n').length - 1;
  const indent = (line: string) => line.length - line.trimStart().length;

  /** The opening line of every block around a line, innermost first. */
  function enclosingBlocks(lineNo: number): string[] {
    const blocks: string[] = [];
    let depth = indent(LINES[lineNo]);
    for (let i = lineNo - 1; i >= 0 && depth > 0; i--) {
      const line = LINES[i];
      if (line.trim() === '' || indent(line) >= depth) continue;
      blocks.push(line.trim());
      depth = indent(line);
    }
    return blocks;
  }

  it('applyCloudSecrets runs in its own span with the deploy token and this cluster', () => {
    const { text } = span('cloudSecrets');
    expect(text.replace(/\s+/g, ' ')).toContain(
      'applyCloudSecrets({ kubeconfig, ProviderClass: Provider, token: options.apiToken, ' +
        'region: options.region, masterId: infraOutputs.masterId, environment: options.environment, ' +
        'operatorEnv: options.operatorEnv ?? options.environment, tokenChecks, })',
    );
  });

  it("applyK3sManifests gets this cluster's master id too, for the autoscaler's Secret", () => {
    const at = BODY.indexOf('applyK3sManifests({');
    const call = BODY.slice(at, BODY.indexOf('\n      }),\n', at));
    expect(call).toContain('masterId: infraOutputs.masterId,');
    // The same record of passed checks as applyCloudSecrets', made once for
    // this cluster's deploy, outside any block either call sits in.
    expect(call).toContain('tokenChecks,');
    expect(BODY.match(/const tokenChecks = newTokenChecks\(\);/g)).toHaveLength(1);
    expect(BODY).toMatch(/\n {2}const tokenChecks = newTokenChecks\(\);\n/);
  });

  it('after the control-plane gate and the marker read, before the k3s-apply gate', () => {
    const order = [
      span('controlPlane.gate').at,
      span('restoreMarker').at,
      span('cloudSecrets').at,
      BODY.indexOf('await shouldSkipK3sApply('),
      BODY.indexOf('if (!skipApply) {'),
      BODY.indexOf('applyK3sManifests({'),
    ];
    expect(order.every((at) => at > -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('no condition guards it: a warm redeploy, deploy -restore and the k8s-ha standby run it', () => {
    const cloud = span('cloudSecrets');
    const line = LINES[lineOf(cloud.at)];
    // The statement is the span itself, not `if (...) await ...` or `x && ...`.
    expect(line.trim()).toBe(tpl('await perfAsync(`deploy.#{perfPrefix}.cloudSecrets`, () =>'));
    // In the bare block that holds the control-plane gate, at the top level of
    // deployK3sSteps: no if/else, loop, try or callback around it.
    const blocks = enclosingBlocks(lineOf(cloud.at));
    expect(blocks).toEqual(['{', 'async function deployK3sSteps(options, inFlight) {']);
    expect(enclosingBlocks(lineOf(span('controlPlane.gate').at))).toEqual(blocks);
    // The marker read ends; the next statement is this one.
    const between = BODY.slice(span('restoreMarker').end, cloud.at).replace(/\/\/.*$/gm, '');
    expect(between.replace(/\s+/g, '')).toBe(';await');
  });
});
