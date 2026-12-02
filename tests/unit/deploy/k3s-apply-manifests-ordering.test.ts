import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEPLOY_OWNED_CERTIFICATES } from '../../../src/lib/deploy/k8s/acme-order-recovery.js';
import { replicasPatchArgv } from '../../../src/lib/deploy/k8s/replicas.js';
import {
  DB_LABELS,
  type FakeNode,
  getNodesOutput,
  MASTER_LABELS,
} from '../../_shared/fake-nodes.js';
import { namesHost } from '../../_shared/hosts.js';
import { readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';
import { certManagerLeaderStdout } from '../helpers/cert-manager-leader-fixture.js';

/**
 * Integration-style unit tests for applyK3sManifests deploy-time behavior:
 *
 *   #1 — the one image delivery (deliverImage: a layer delta into the
 *        master, then `ctr images push` into its registry) starts after the
 *        registry pod is Ready and runs CONCURRENTLY with the CA apply, the
 *        observability apply and the CA rollout, and is AWAITED before the
 *        deployment/app patch, the first reference to the tag, so a failed
 *        delivery fails the deploy before any pod asks for the image.
 *
 *   #2 — the carbon-autoscaler config Secret is applied via stdin as PLAIN
 *        JSON (Task 8: retired the old base64-encoded legacy CA config
 *        Secret + the `--nodes`/HCLOUD_* argv-and-env patch entirely), the
 *        autoscaler image is re-pinned via `set image` AFTER
 *        `apply of cluster-autoscaler`, and exactly one rollout status wait
 *        gates the roll (no `--nodes=` patch, no HCLOUD_* env upsert).
 *
 * Every shell-out in applyK3sManifests ultimately reaches node's `spawn` —
 * either directly (cert-manager wait, rollout status,
 * kubectl exec, port-forward) or via command.js `runCommandAsync`
 * (kubectl/helm/docker-tag/pkill). So mocking ONLY `spawn` drives the whole
 * function: the fake child succeeds everywhere and captures every stdin
 * write (so tests can inspect the Secret YAML piped via `apply -f -`).
 * retry.js / perf.js / command.js / fs stay real; the temp projectDir carries
 * the real db StatefulSet that renderK8sBase reads. The image delivery is the
 * one exception: deliverImage (layer-delta.js) is mocked, so its own ssh and
 * `docker save` children never reach the spawn mock; its call is logged into
 * cmdCalls as ['deliverImage'] so it orders against the kubectl calls.
 *
 * Admin: applyK3sManifests no longer provisions an account. It waits for
 * the app to report its super admin ready (`kubectl exec deploy/app … node
 * -e`, see awaitAppAdminReady), which the spawn mock answers with exit 0.
 */

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return { ...actual, spawn: vi.fn() };
});

// The one app image delivery. Its transport is layer-delta.test.ts's subject;
// here only where it starts and where it is awaited matter.
const deliverImage = vi.hoisted(() => vi.fn());
vi.mock('../../../src/lib/deploy/layer-delta.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  deliverImage,
}));

// The TLS restore before `apply of base` reads the env's snapshot from S3;
// here there is never one, so no test opens a socket.
vi.mock('../../../src/lib/deploy/tls-snapshot.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    readTlsSnapshot: vi.fn(async () => ({ text: null, reason: 'no snapshot' })),
  };
});

// The Traefik restart's wait for live ACME challenges (acme-challenges.js)
// polls every 2 s for up to a minute; here it polls every millisecond, for a
// bound a test can shorten, so a test that keeps a challenge live stays fast.
const challengeWait = vi.hoisted(() => ({ budgetMs: 60_000 }));
vi.mock('../../../src/lib/deploy/k8s/acme-challenges.js', async (orig) => {
  const actual = (await orig()) as typeof import('../../../src/lib/deploy/k8s/acme-challenges.js');
  return {
    ...actual,
    awaitAcmeChallengesSettled: (args: Parameters<typeof actual.awaitAcmeChallengesSettled>[0]) =>
      actual.awaitAcmeChallengesSettled({
        ...args,
        intervalMs: 1,
        budgetMs: challengeWait.budgetMs,
      }),
  };
});

// Every perf span applyK3sManifests opens, in order: the markers test reads it.
const perfNames = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/lib/perf.js', async (orig) => {
  const actual = (await orig()) as typeof import('../../../src/lib/perf.js');
  return {
    ...actual,
    perfAsync: (name: string, fn: () => Promise<unknown>) => {
      perfNames.push(name);
      return actual.perfAsync(name, fn);
    },
  };
});

const k3sPromise = import('../../../src/lib/deploy/k8s/k3s.js');

// Ordered log of every spawn argv ([executable, ...args]).
let cmdCalls: string[][] = [];
// Ordered log of every stdin write, paired with the argv of the call it
// belongs to — lets tests inspect Secret YAML piped via `apply -f -`
// (kubectl argv never carries the secret payload itself). `seq` is the
// cmdCalls index of the owning spawn, so a piped call can be ordered against
// argv-only calls; runCommandAsync writes stdin synchronously after spawn
// returns, so no other spawn can slip in between.
let stdinCalls: { argv: string[]; data: string; seq: number }[] = [];
// Per-Secret resourceVersion stdout; unset = "1", an empty string is unreadable.
let secretVersionOut: Record<string, string> = {};
// A manual gate the image delivery waits on (concurrency test).
let deliverGate: { promise: Promise<void>; release: () => void } | null = null;
// What the image delivery rejects with, or null for success.
let deliverError: Error | null = null;
// Exit code of `kubectl rollout status deployment/local-registry`, and the
// cluster events read when it fails (the mirror-pull diagnosis).
let registryRolloutExit = 0;
let eventsOut = '';
// Exit code of the in-container /api/health probe (`kubectl exec deploy/app
// … node -e`), and whether `kubectl rollout status deployment/app` hangs
// (never exits, as when readiness stays 503) — drive the migration-failure
// short-circuit test.
let appProbeExit = 0;
let rolloutHangs = false;
// Gates on the cert-manager core readiness wait and on the cluster-autoscaler
// rollout status, and the latter's exit code: drive the CA-overlap tests.
let certManagerWaitGate: Promise<void> | null = null;
let caRolloutGate: Promise<void> | null = null;
let caRolloutExit = 0;
// Children killed through their abort signal (argv), in order.
let killed: string[][] = [];
// Exit code of `kubectl wait deploy/cert-manager` (drives a main-chain failure).
let certManagerWaitExit = 0;
// The rendered registry manifest as `kubectl kustomize <rendered base>` saw it
// (the rendered copy is removed right after the apply).
let registryAtBaseApply: string | null = null;
// The rendered db/ (kustomization + any patch file) as `apply of base` saw it.
let dbAtBaseApply: { kustomization: string; hostPortPatch: string | null } | null = null;
// The rendered vibecarbon-tls Certificate as `kubectl kustomize <rendered
// base>` saw it, parsed.
// biome-ignore lint/suspicious/noExplicitAny: parsed YAML
let certificateAtBaseApply: any = null;
// What `kubectl kustomize <rendered base>` prints, or null for nothing (the
// GitOps cases give it a build to split).
let baseBuildOut: string | null = null;
// What the replica-count read prints (`name=count` lines, raiseReplicasTo).
let deploymentCountsOut = '';

function makeGate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}

/**
 * Universal fake child compatible with both command.js runCommandAsync
 * (settles on 'close', reads stdout/stderr when silent, writes stdin) and the
 * hand-rolled spawns in k3s.js (settle on 'exit', read stderr). Emits `stdout`
 * / `stderr` data to any registered listener; fires 'exit' AND 'close' with
 * `exitCode` on a microtask — unless `gate` is supplied, in which case it waits
 * for the gate first.
 */
function fakeChild({
  exitCode = 0,
  stdout = '',
  stderr = '',
  gate = null,
  argv = [],
  signal = null,
}: {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  gate?: Promise<void> | null;
  argv?: string[];
  signal?: AbortSignal | null;
} = {}) {
  const child: Record<string, unknown> = {
    stdout: {
      on(ev: string, cb: (chunk: unknown) => void) {
        if (ev === 'data' && stdout) Promise.resolve().then(() => cb(Buffer.from(stdout)));
      },
    },
    stderr: {
      on(ev: string, cb: (chunk: unknown) => void) {
        if (ev === 'data' && stderr) Promise.resolve().then(() => cb(Buffer.from(stderr)));
      },
    },
    stdin: {
      write(data: unknown) {
        // cmdCalls already holds this call's own argv, so its index is
        // length-1 (see the stdinCalls declaration).
        stdinCalls.push({ argv, data: String(data), seq: cmdCalls.length - 1 });
      },
      end() {},
    },
    kill() {},
    unref() {},
    on(ev: string, cb: (...a: unknown[]) => void) {
      // Like node's spawn: an aborted signal kills the child and emits
      // 'error' (AbortError).
      if (ev === 'error' && signal) {
        const fire = () => {
          killed.push(argv);
          cb(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        };
        if (signal.aborted) Promise.resolve().then(fire);
        else signal.addEventListener('abort', fire, { once: true });
      }
      if (ev === 'exit' || ev === 'close') {
        if (gate) gate.then(() => cb(exitCode));
        else Promise.resolve().then(() => cb(exitCode));
      }
      return child;
    },
  };
  return child;
}

// What `kubectl -n kube-system get secret carbon-autoscaler-config
// --ignore-not-found -o json` prints before the CA Secret apply, and what
// `get deployments,statefulsets,daemonsets,cronjobs -o json` lists there. Default: no
// Secret yet, as on a first deploy, so nothing restarts.
let caSecretOut = '';
let kubeSystemWorkloadsOut = '{"items":[]}';

// The cluster's nodes, which `kubectl get nodes -l <selector> -o name` (the
// stale-worker reap, pilot standby) lists after applying the selector the
// way the API server does. Default: none, so every unrelated test sees an
// empty cluster and the reap stays a no-op.
let clusterNodes: FakeNode[] = [];
// `kubectl get statefulset <retired chart db>` answer. Default: absent, so
// every test deploys onto a cluster with no chart-era database.
let retiredChartStsOut = '';
// The chart's Helm release record (a Secret), which outlives a deleted StatefulSet.
let retiredChartReleaseOut = '';
// Whether the cluster still carries the observability stack (its namespace)
// from a life as primary — the demoted-standby reconverge case.
// Default: absent, as on every freshly deployed cluster.
let leftoverObservability = false;
// Set by the observability `apply of`: the namespace exists from then on.
let observabilityApplied = false;
// What `get ingressroute -o json` answers in the observability namespace.
let observabilityRoutesOut = '{"items":[]}';

const APP_POD = 'app-6f7d9c-abcde';
const APP_RS_JSON = JSON.stringify({
  items: [
    {
      metadata: {
        annotations: { 'deployment.kubernetes.io/revision': '1' },
        labels: { 'pod-template-hash': '6f7d9c' },
      },
    },
  ],
});
const APP_PODS_JSON = JSON.stringify({
  items: [{ metadata: { name: APP_POD, creationTimestamp: '2026-10-16T05:00:00Z' } }],
});

// `kubectl get pod db-0 -o json`: the db container mounts the wal-g role dir.
const DB_POD_WITH_ROLE_MOUNT = JSON.stringify({
  spec: {
    containers: [
      {
        name: 'db',
        volumeMounts: [{ name: 'data', mountPath: '/var/lib/vibecarbon/role' }],
      },
    ],
  },
});

// The cert-manager kustomization as `kubectl kustomize <dir>` saw it (the
// rendered dir is removed right after the apply).
let certManagerKustomizationAtApply: string | null = null;

// Answers to `kubectl get challenges.acme.cert-manager.io -A -o json`, one per
// read; the last one repeats. Default: no Challenge at all (a warm deploy, or
// issuance that finished while the app rolled).
let challengeReads: string[] = [];
const NO_CHALLENGES = '{"items":[]}';

function installSpawnMock() {
  vi.mocked(spawn).mockImplementation(((
    cmd: string,
    args: string[] = [],
    opts: { signal?: AbortSignal } = {},
  ) => {
    cmdCalls.push([cmd, ...(args ?? [])]);
    const argv = args ?? [];
    const full = [cmd, ...argv];
    if (cmd === 'kubectl' && argv.includes('secret') && argv.includes('carbon-autoscaler-config')) {
      return fakeChild({ stdout: caSecretOut, argv: full }) as unknown as ReturnType<typeof spawn>;
    }
    if (cmd === 'kubectl' && argv.includes('deployments,statefulsets,daemonsets,cronjobs')) {
      return fakeChild({ stdout: kubeSystemWorkloadsOut, argv: full }) as unknown as ReturnType<
        typeof spawn
      >;
    }
    if (cmd === 'kubectl' && argv[0] === 'kustomize') {
      const target = String(argv[1]);
      if (target.endsWith('/cluster-autoscaler')) {
        return fakeChild({
          stdout:
            "image: ghcr.io/hyperformant/cluster-autoscaler:v1\nimage: '{{CARBON_AUTOSCALER_IMAGE}}'\n",
          argv: full,
        }) as unknown as ReturnType<typeof spawn>;
      }
      if (target.includes('observability')) observabilityApplied = true;
      const registry = join(target, 'registry', 'local-registry.yaml');
      if (/k8s-base/.test(target) && existsSync(registry)) {
        registryAtBaseApply = readFileSync(registry, 'utf-8');
      }
      const dbKustomization = join(target, 'db', 'kustomization.yaml');
      if (/k8s-base/.test(target) && existsSync(dbKustomization)) {
        const patch = join(target, 'db', 'replication-hostport.patch.json');
        dbAtBaseApply = {
          kustomization: readFileSync(dbKustomization, 'utf-8'),
          hostPortPatch: existsSync(patch) ? readFileSync(patch, 'utf-8') : null,
        };
      }
      if (/vibecarbon-cert-manager-/.test(target)) {
        certManagerKustomizationAtApply = readFileSync(join(target, 'kustomization.yaml'), 'utf-8');
      }
      const certificate = join(target, 'traefik', 'certificate.yaml');
      if (/k8s-base/.test(target) && existsSync(certificate)) {
        certificateAtBaseApply = load(readFileSync(certificate, 'utf-8'));
      }
      if (/k8s-base/.test(target) && baseBuildOut !== null) {
        return fakeChild({ stdout: baseBuildOut, argv: full }) as unknown as ReturnType<
          typeof spawn
        >;
      }
    }
    if (
      cmd === 'kubectl' &&
      argv.includes('deployments') &&
      argv.some((a) => a.startsWith('jsonpath={range .items[*]}{.metadata.name}='))
    ) {
      return fakeChild({ stdout: deploymentCountsOut, argv: full }) as unknown as ReturnType<
        typeof spawn
      >;
    }
    if (
      cmd === 'kubectl' &&
      argv.includes('get') &&
      argv.includes('nodes') &&
      argv.includes('-o')
    ) {
      return fakeChild({
        exitCode: 0,
        stdout: getNodesOutput(clusterNodes, argv),
        argv: full,
      }) as unknown as ReturnType<typeof spawn>;
    }
    if (
      cmd === 'kubectl' &&
      argv.includes('get') &&
      argv.includes('statefulset') &&
      argv.at(-1) === 'name'
    ) {
      return fakeChild({
        exitCode: 0,
        stdout: retiredChartStsOut,
        argv: full,
      }) as unknown as ReturnType<typeof spawn>;
    }
    if (cmd === 'kubectl' && argv.includes('secret') && argv.includes('owner=helm')) {
      return fakeChild({
        exitCode: 0,
        stdout: retiredChartReleaseOut,
        argv: full,
      }) as unknown as ReturnType<typeof spawn>;
    }
    if (
      cmd === 'kubectl' &&
      argv.includes('get') &&
      argv.includes('ingressroute') &&
      argv.includes('vibecarbon-observability')
    ) {
      return fakeChild({ stdout: observabilityRoutesOut, argv: full }) as unknown as ReturnType<
        typeof spawn
      >;
    }
    if (
      (leftoverObservability || (observabilityApplied && argv.includes('namespace'))) &&
      cmd === 'kubectl' &&
      argv.includes('get') &&
      argv.includes('--ignore-not-found') &&
      argv.includes('vibecarbon-observability')
    ) {
      const stdout = 'namespace/vibecarbon-observability\n';
      return fakeChild({ stdout, argv: full }) as unknown as ReturnType<typeof spawn>;
    }
    if (
      cmd === 'kubectl' &&
      argv.includes('rollout') &&
      argv.includes('deployment/local-registry')
    ) {
      return fakeChild({ exitCode: registryRolloutExit, argv: full }) as unknown as ReturnType<
        typeof spawn
      >;
    }
    if (
      (certManagerWaitGate || certManagerWaitExit) &&
      cmd === 'kubectl' &&
      argv.includes('wait') &&
      argv.includes('deploy/cert-manager')
    ) {
      return fakeChild({
        gate: certManagerWaitGate,
        exitCode: certManagerWaitExit,
        argv: full,
      }) as unknown as ReturnType<typeof spawn>;
    }
    if (
      cmd === 'kubectl' &&
      argv.includes('rollout') &&
      argv.includes('status') &&
      argv.includes('deploy/cluster-autoscaler')
    ) {
      return fakeChild({
        gate: caRolloutGate,
        signal: opts?.signal ?? null,
        exitCode: caRolloutExit,
        stderr: caRolloutExit
          ? 'error: deployment "cluster-autoscaler" exceeded its progress deadline'
          : '',
        argv: full,
      }) as unknown as ReturnType<typeof spawn>;
    }
    if (cmd === 'kubectl' && argv.includes('get') && argv.includes('events')) {
      return fakeChild({ stdout: eventsOut, argv: full }) as unknown as ReturnType<typeof spawn>;
    }
    // The migration watch resolves the rollout's newest pod first
    // (readiness.js newestAppPod): one current ReplicaSet, one pod.
    if (
      cmd === 'kubectl' &&
      argv.includes('get') &&
      argv.includes('secret') &&
      argv.includes('jsonpath={.metadata.resourceVersion}')
    ) {
      const name = String(argv[argv.indexOf('secret') + 1]);
      return fakeChild({
        stdout: secretVersionOut[name] ?? '1',
        argv: full,
      }) as unknown as ReturnType<typeof spawn>;
    }
    // An exact argv element (a resource name, not a URL): CodeQL reads
    // includes() of a dotted name as a host substring test.
    if (cmd === 'kubectl' && argv.some((a) => a === 'challenges.acme.cert-manager.io')) {
      const stdout =
        challengeReads.length > 1
          ? (challengeReads.shift() as string)
          : (challengeReads[0] ?? NO_CHALLENGES);
      return fakeChild({ stdout, argv: full }) as unknown as ReturnType<typeof spawn>;
    }
    const leaderStdout = certManagerLeaderStdout(cmd, argv);
    if (leaderStdout !== null) {
      return fakeChild({ stdout: leaderStdout, argv: full }) as unknown as ReturnType<typeof spawn>;
    }
    if (cmd === 'kubectl' && argv.includes('get') && argv.includes('replicasets')) {
      return fakeChild({ stdout: APP_RS_JSON, argv: full }) as unknown as ReturnType<typeof spawn>;
    }
    if (cmd === 'kubectl' && argv.includes('get') && argv.includes('pods')) {
      return fakeChild({ stdout: APP_PODS_JSON, argv: full }) as unknown as ReturnType<
        typeof spawn
      >;
    }
    if (
      cmd === 'kubectl' &&
      argv.includes('exec') &&
      (argv.includes('deploy/app') || argv.includes(`pod/${APP_POD}`)) &&
      argv.includes('node')
    ) {
      return fakeChild({ exitCode: appProbeExit, argv: full }) as unknown as ReturnType<
        typeof spawn
      >;
    }
    if (
      rolloutHangs &&
      cmd === 'kubectl' &&
      argv.includes('rollout') &&
      argv.includes('status') &&
      argv.includes('deployment/app')
    ) {
      return fakeChild({
        gate: new Promise<void>(() => {}),
        signal: opts?.signal ?? null,
        argv: full,
      }) as unknown as ReturnType<typeof spawn>;
    }
    // The deploy's live wal-g role write (writeDeployWalgRole): the db pod
    // mounts the role dir, and the write reads back the role it wrote.
    if (
      cmd === 'kubectl' &&
      argv.includes('get') &&
      argv.includes('pod') &&
      argv.includes('db-0')
    ) {
      return fakeChild({ stdout: DB_POD_WITH_ROLE_MOUNT, argv: full }) as unknown as ReturnType<
        typeof spawn
      >;
    }
    if (cmd === 'kubectl' && argv.includes('exec') && argv.includes('db-0')) {
      const role = /printf '%s\\n' (primary|standby) > walg-role\.tmp/.exec(argv.join(' '))?.[1];
      if (role) {
        return fakeChild({
          stdout: `WALG_ROLE_FILE=${role}\n`,
          argv: full,
        }) as unknown as ReturnType<typeof spawn>;
      }
    }
    // RLS audit after the app migrated (auditRls, -tAc). Empty stdout = clean
    // schema (no public tables without RLS) so the audit passes — a non-empty
    // result would be read as a list of unprotected tables and abort the deploy.
    if (cmd === 'kubectl' && argv.includes('exec') && argv.includes('-tAc')) {
      return fakeChild({ stdout: '', argv: full }) as unknown as ReturnType<typeof spawn>;
    }
    // Other kubectl exec probes (psql) read '1' as the ready signal.
    const isExec = cmd === 'kubectl' && argv.includes('exec');
    return fakeChild({ stdout: isExec ? '1\n' : '', argv: full }) as unknown as ReturnType<
      typeof spawn
    >;
  }) as unknown as typeof spawn);
}

function makeProjectDir({ withObservability = false, withRegistry = false } = {}) {
  const dir = createTempDir('vc-k3s-apply-');
  // renderK8sBase refuses a base without the db StatefulSet, so the project
  // carries the real one, as `create` lays it down.
  mkdirSync(join(dir, 'k8s', 'base', 'db'), { recursive: true });
  writeFileSync(join(dir, 'k8s', 'base', 'kustomization.yaml'), 'resources:\n  - db/\n');
  writeFileSync(
    join(dir, 'k8s', 'base', 'db', 'statefulset.yaml'),
    readRepoFile('carbon/k8s/base/db/statefulset.yaml'),
  );
  // The Traefik CRDs apply from a rendered copy of this directory.
  mkdirSync(join(dir, 'k8s', 'infra', 'traefik-crds'), { recursive: true });
  writeFileSync(
    join(dir, 'k8s', 'infra', 'traefik-crds', 'kustomization.yaml'),
    readRepoFile('carbon/k8s/infra/traefik-crds/kustomization.yaml'),
  );
  // A k8s-ha role renders its replication hostPort into db/ as a kustomize patch.
  writeFileSync(
    join(dir, 'k8s', 'base', 'db', 'kustomization.yaml'),
    readRepoFile('carbon/k8s/base/db/kustomization.yaml'),
  );
  if (withRegistry) {
    mkdirSync(join(dir, 'k8s', 'base', 'registry'), { recursive: true });
    writeFileSync(
      join(dir, 'k8s', 'base', 'registry', 'local-registry.yaml'),
      readRepoFile('carbon/k8s/base/registry/local-registry.yaml'),
    );
  }
  if (withObservability) {
    // The isolated observability stack applies via `kubectl kustomize
    // k8s/base/observability` only when this dir exists (present after
    // `vibecarbon add observability`). Creating it lets the standby test assert
    // the apply is SKIPPED by the role gate (not merely absent for lack of a
    // dir), and the primary test assert it still runs.
    mkdirSync(join(dir, 'k8s', 'base', 'observability'), { recursive: true });
    writeFileSync(
      join(dir, 'k8s', 'base', 'observability', 'kustomization.yaml'),
      'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nnamespace: vibecarbon-observability\n',
    );
  }
  return dir;
}

/**
 * The token check's reads of a server (getServer), with the token it was
 * made with and how many spawn calls came before it; and how the fake
 * provider answers one. Default: the server, as a token that sees it gets.
 */
let serverReads: { id: string; token: string; at: number }[] = [];
let serverAnswer: (id: string) => Promise<object> = async (id) => ({ id });

// Stand-in for a provider class — applyK3sManifests reads the
// PROVIDER_ID_PREFIX/K8S_IMAGE statics off whatever ProviderClass the deploy
// call site resolved (see providerFor() in lib/providers/index.js), and
// (M3 Task 5b) dispatches getK8sWorkerUserData(vars) on it via
// renderCarbonAutoscalerConfig to render the CA worker-pool cloud-init.
// K8S_IMAGE (M3 Task 2) and getK8sWorkerUserData mirror HetznerProvider's
// real statics exactly (wraps worker-init.sh via loadCloudInit/renderScript).
// It is instantiated with the token only for the check that the token sees
// this cluster's master (getServer).
class FakeHetznerProvider {
  static NAME = 'Hetzner Cloud';
  static TOKEN_ENV = 'HETZNER_API_TOKEN';
  static PROVIDER_ID_PREFIX = 'hcloud://';
  static K8S_IMAGE = 'ubuntu-26.04';
  static K8S_STORAGE_CLASS = 'hcloud-volumes';
  static k8sAutoscalerEnv(): Record<string, string> {
    return {};
  }
  static async getK8sWorkerUserData(vars: Record<string, unknown>) {
    const { loadCloudInit, renderScript } = await import('../../../src/lib/iac/cloud-init.js');
    return renderScript(loadCloudInit('worker-init.sh'), vars);
  }
  constructor(readonly token: string) {}
  async getServer(id: string) {
    serverReads.push({ id, token: this.token, at: cmdCalls.length });
    return serverAnswer(id);
  }
}
const MASTER_ID = '4242';

/**
 * The deploy's node-join check (deployK3s: awaitNodesJoined), logged into
 * cmdCalls so it orders against the db wait; `nodesJoinedError` makes it fail
 * as a database node that never joined does.
 */
let nodesJoinedError: Error | null = null;
async function nodesJoined() {
  cmdCalls.push(['nodesJoined']);
  if (nodesJoinedError) throw nodesJoinedError;
}

function baseArgs(projectDir: string) {
  return {
    kubeconfig: join(projectDir, 'kubeconfig'),
    projectDir,
    projectName: 'proj',
    imageTag: '10.0.1.1:5000/proj:abc-20260101000000',
    dbImageTag: 'ghcr.io/org/postgres:15-walg1',
    envLocal: {
      ADMIN_EMAIL: 'admin@example.test',
      ADMIN_PASSWORD: 'test-password',
      BETTER_AUTH_SECRET: 'test-better-auth-secret-0123456789abcdef',
    },
    domain: 'app.example.test',
    // s3Config omitted → no wal-g backup credentials (fewer calls).
    restore: null,
    apiToken: 'hetzner-token',
    providerId: 'hetzner',
    ProviderClass: FakeHetznerProvider,
    masterId: MASTER_ID,
    region: 'nbg1',
    environment: 'e2e',
    minWorkers: 1,
    maxWorkers: 3,
    workerServerType: 'cx23',
    k3sToken: 'k3s-token',
    masterIp: '1.2.3.4',
    sshKeyPath: '/tmp/key',
    perfPrefix: 'k3s',
    nodesJoined,
  };
}

/** Poll `cond` up to `timeoutMs`; resolve true if it ever holds, else false. */
async function waitFor(cond: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return cond();
}

/** A write of a replica count alone (replicasPatchArgv), not an image patch. */
const isReplicasPatch = (a: string[]) =>
  a.some((x) => typeof x === 'string' && /^\{"spec":\{"replicas":\d+\}\}$/.test(x));
const isDbRolloutWait = (a: string[]) =>
  a[0] === 'kubectl' && a.includes('rollout') && a.includes('statefulset/db');
const isObservabilityApply = (a: string[]) =>
  a[0] === 'kubectl' &&
  a[1] === 'kustomize' &&
  a.some((s) => typeof s === 'string' && s.includes('observability'));
const retiredGrafanaDelete = (kind: 'certificate' | 'secret') => [
  'kubectl',
  '-n',
  'vibecarbon-observability',
  'delete',
  kind,
  'grafana-tls',
  '--ignore-not-found',
];
const indexOfCall = (want: string[]) =>
  cmdCalls.findIndex((a) => a.length === want.length && a.every((x, i) => x === want[i]));
const caCalls = (pred: (a: string[]) => boolean) =>
  cmdCalls.filter((a) => a[0] === 'kubectl' && a.includes('deploy/cluster-autoscaler') && pred(a));
// `apply -f -` calls carry their payload over stdin, not argv — this finds
// the ONE piped Secret whose YAML declares the given metadata.name and
// extracts+parses its `config.json` stringData value (a JSON string
// literal wrapping the rendered carbon-autoscaler config document).
function findAppliedSecretConfigJson(secretName: string) {
  const hit = stdinCalls.find(
    (c) =>
      c.argv[0] === 'kubectl' &&
      c.argv.includes('apply') &&
      c.argv.includes('-f') &&
      c.data.includes(`name: ${secretName}`),
  );
  if (!hit) return { hit: null, config: null };
  const match = hit.data.match(/^ {2}config\.json: (".*")\s*$/m);
  if (!match) return { hit, config: null };
  const configJson = JSON.parse(match[1]); // un-escape the YAML double-quoted scalar
  return { hit, config: JSON.parse(configJson) };
}

// The delivery succeeds unless a test sets deliverGate / deliverError. File-level
// so every describe gets it (an outer beforeEach runs before each inner one).
beforeEach(() => {
  observabilityApplied = false;
  observabilityRoutesOut = '{"items":[]}';
  nodesJoinedError = null;
  deliverImage.mockReset();
  deliverImage.mockImplementation(async (opts: { pushAfter?: Promise<unknown> }) => {
    cmdCalls.push(['deliverImage']);
    if (deliverGate) await deliverGate.promise;
    if (deliverError) throw deliverError;
    // deliverImage pushes into the registry only once pushAfter resolves
    // (layer-delta.test.ts pins that); logged so it orders against kubectl.
    if (opts?.pushAfter) {
      await opts.pushAfter;
      cmdCalls.push(['registryPush']);
    }
    return { bytes: 1, layersSent: 1, layersReused: 0 };
  });
});

describe('applyK3sManifests refuses a chart-era cluster', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    installSpawnMock();
  });
  afterEach(() => {
    retiredChartStsOut = '';
    retiredChartReleaseOut = '';
  });

  it('refuses before applying k8s/base when the old chart database still runs', async () => {
    const { applyK3sManifests } = await k3sPromise;
    retiredChartStsOut = 'statefulset.apps/oldchart-oldchart-db\n';
    await expect(applyK3sManifests(baseArgs(makeProjectDir()))).rejects.toThrow(
      /existing data does not carry over automatically/,
    );
    expect(
      cmdCalls.some(
        (a) =>
          a[0] === 'kubectl' && a[1] === 'kustomize' && a.some((x) => /k8s-base/.test(String(x))),
      ),
    ).toBe(false);
  });

  // Task 12 deferral: the StatefulSet can be gone while the Helm release
  // record survives (a half-done uninstall, or a chart scaled away). The
  // release alone still means the chart owns this namespace: refuse.
  it('refuses before applying k8s/base when only the Helm release record remains', async () => {
    const { applyK3sManifests } = await k3sPromise;
    retiredChartReleaseOut = 'secret/sh.helm.release.v1.oldchart.v3\n';
    await expect(applyK3sManifests(baseArgs(makeProjectDir()))).rejects.toThrow(
      /sh\.helm\.release\.v1\.oldchart\.v3/,
    );
    expect(
      cmdCalls.some(
        (a) =>
          a[0] === 'kubectl' && a[1] === 'kustomize' && a.some((x) => /k8s-base/.test(String(x))),
      ),
    ).toBe(false);
  });

  it('proceeds to apply k8s/base when there is no trace of it', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));
    expect(cmdCalls.some((a) => a.includes('owner=helm'))).toBe(true);
    expect(
      cmdCalls.some(
        (a) =>
          a[0] === 'kubectl' && a[1] === 'kustomize' && a.some((x) => /k8s-base/.test(String(x))),
      ),
    ).toBe(true);
  });
});

describe("applyK3sManifests binds the registry hostPort to the deploy's master private IP", () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    registryAtBaseApply = null;
    installSpawnMock();
  });

  it('renders hostIP from masterPrivateIp into the applied base (DO-shaped address)', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests({
      ...baseArgs(makeProjectDir({ withRegistry: true })),
      imageTag: '10.10.0.7:5000/proj:abc-20260101000000',
      masterPrivateIp: '10.10.0.7',
    });
    expect(registryAtBaseApply).toMatch(/hostIP: "10\.10\.0\.7"/);
    expect(registryAtBaseApply).not.toContain('{{MASTER_PRIVATE_IP}}');
  });

  it('refuses to apply the base when masterPrivateIp is missing', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await expect(
      applyK3sManifests(baseArgs(makeProjectDir({ withRegistry: true }))),
    ).rejects.toThrow(/MASTER_PRIVATE_IP/);
    expect(registryAtBaseApply).toBeNull();
  });
});

describe('applyK3sManifests creates an HA db with its replication hostPort (never patched in later)', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    dbAtBaseApply = null;
    installSpawnMock();
  });

  for (const role of ['primary', 'standby'] as const) {
    it(`${role}: the applied db/ carries the 127.0.0.1:5433 patch`, async () => {
      const { applyK3sManifests } = await k3sPromise;
      await applyK3sManifests({ ...baseArgs(makeProjectDir()), role });
      expect(dbAtBaseApply?.kustomization).toMatch(
        /patches:\n {2}- path: replication-hostport\.patch\.json/,
      );
      const patch = JSON.parse(String(dbAtBaseApply?.hostPortPatch));
      expect(patch.kind).toBe('StatefulSet');
      expect(patch.metadata.name).toBe('db');
      expect(patch.spec.template.spec.containers[0].ports[0]).toEqual({
        containerPort: 5432,
        protocol: 'TCP',
        hostPort: 5433,
        hostIP: '127.0.0.1',
      });
    });
  }

  it('single cluster: the applied db/ has no patch at all', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));
    expect(dbAtBaseApply).not.toBeNull();
    expect(dbAtBaseApply?.kustomization).not.toMatch(/patches/);
    expect(dbAtBaseApply?.hostPortPatch).toBeNull();
  });
});

// perf run 45922250720 (hetzner/k8s-ha restore-deploy): the database node
// never joined, and db-0 sat Pending on its node selector for the db wait's
// whole 900 s. The node-join check runs first, so its own deadline decides.
describe('applyK3sManifests checks the nodes joined before it waits for the db', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    installSpawnMock();
  });

  it('runs the node-join check before the db rollout wait', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));
    const check = cmdCalls.findIndex((a) => a[0] === 'nodesJoined');
    const dbWait = cmdCalls.findIndex(isDbRolloutWait);
    expect(check).toBeGreaterThan(-1);
    expect(dbWait).toBeGreaterThan(check);
    expect(cmdCalls.filter((a) => a[0] === 'nodesJoined')).toHaveLength(1);
  });

  it('a node that never joined fails the apply with its error, and the db is never waited on', async () => {
    const { applyK3sManifests } = await k3sPromise;
    nodesJoinedError = new Error('the database node at 167.233.172.157 never joined the cluster');
    await expect(applyK3sManifests(baseArgs(makeProjectDir()))).rejects.toThrow(
      /database node at 167\.233\.172\.157 never joined/,
    );
    expect(cmdCalls.some(isDbRolloutWait)).toBe(false);
  });

  it('refuses to run without the check', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const { nodesJoined: _omitted, ...args } = baseArgs(makeProjectDir());
    await expect(applyK3sManifests(args as never)).rejects.toThrow(/nodesJoined required/);
    expect(cmdCalls).toEqual([]);
  });
});

describe('applyK3sManifests deploy-time optimizations', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    registryRolloutExit = 0;
    eventsOut = '';
    installSpawnMock();
  });

  // A rollout, not a pod wait: after an image ref change the Recreate
  // strategy's old pod is still Ready while it terminates, and a pod wait
  // would let the delivery push into it.
  const isLocalRegistryWait = (a: string[]) =>
    a[0] === 'kubectl' &&
    a.includes('rollout') &&
    a.includes('status') &&
    a.includes('deployment/local-registry');
  const isCaApply = (a: string[]) =>
    a[0] === 'kubectl' &&
    a[1] === 'kustomize' &&
    a.some((x) => typeof x === 'string' && x.includes('cluster-autoscaler'));
  const isAppPatch = (a: string[]) =>
    a[0] === 'kubectl' &&
    a.includes('patch') &&
    a.includes('deployment/app') &&
    !isReplicasPatch(a);
  const isDelivery = (a: string[]) => a[0] === 'deliverImage';

  const isRegistryPush = (a: string[]) => a[0] === 'registryPush';
  const isCertManagerInstall = (a: string[]) =>
    a[0] === 'kubectl' && a[1] === 'kustomize' && a.some((x) => /vibecarbon-cert-manager-/.test(x));

  // The layer delta into the master's containerd needs only ssh and the base
  // pull, so it starts with the apply, before cert-manager; only its push
  // waits for the registry pod, which k8s/base creates (DO e2e 2026-10-31:
  // image.deliver 12 s, which the CA rollout had hidden until it moved out).
  it('every kustomization renders here and applies on the master', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));
    const renders = cmdCalls.filter((a) => a[0] === 'kubectl' && a[1] === 'kustomize');
    const appliesOnMaster = cmdCalls.filter(
      (a) =>
        a[0] === 'ssh' &&
        a.includes('root@1.2.3.4') &&
        String(a.at(-1)).includes("'kubectl' 'apply' '-f' '-'"),
    );
    expect(renders.length).toBeGreaterThanOrEqual(5);
    expect(appliesOnMaster).toHaveLength(renders.length);
    expect(cmdCalls.some((a) => a[0] === 'kubectl' && a.includes('-k'))).toBe(false);
  });

  it('#1 the transfer starts before cert-manager; the push waits for the registry; the app patch waits for both', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir();
    // Hold the delivery open: the deployment/app patch must not run (it is
    // the barrier).
    deliverGate = makeGate();
    const done = applyK3sManifests(baseArgs(projectDir));
    done.catch(() => {}); // avoid unhandled-rejection noise during the poll window

    const delivering = await waitFor(() => cmdCalls.some(isDelivery), 2000);
    await new Promise((r) => setTimeout(r, 50));
    const patchedWhilePending = cmdCalls.some(isAppPatch);
    deliverGate.release();
    await done;

    expect(delivering).toBe(true);
    expect(patchedWhilePending).toBe(false);
    const delivery = cmdCalls.findIndex(isDelivery);
    expect(delivery).toBeLessThan(cmdCalls.findIndex(isCertManagerInstall));
    expect(cmdCalls.findIndex(isLocalRegistryWait)).toBeLessThan(
      cmdCalls.findIndex(isRegistryPush),
    );
    expect(cmdCalls.findIndex(isRegistryPush)).toBeLessThan(cmdCalls.findIndex(isAppPatch));
  });

  // The cluster autoscaler (kube-system, hostNetwork, its own Secret and
  // kustomization) needs nothing cert-manager or k8s/base provides, so its
  // apply and rollout run alongside the cert-manager readiness chain instead
  // of after the base (DO e2e 2026-10-31: clusterAutoscaler.rollout 15.6 s on
  // the critical path). The app does not wait for it either: the autoscaler
  // serves pending pods whenever it comes up, and on DO e2e 2026-11-05 its
  // pod took 94 s and held the app for about 20 s after the image had landed.
  const isCertManagerWait = (a: string[]) =>
    a[0] === 'kubectl' && a.includes('wait') && a.includes('deploy/cert-manager');
  const isCaRollout = (a: string[]) =>
    a[0] === 'kubectl' &&
    a.includes('rollout') &&
    a.includes('status') &&
    a.includes('deploy/cluster-autoscaler');
  const isAppRollout = (a: string[]) =>
    a[0] === 'kubectl' &&
    a.includes('rollout') &&
    a.includes('status') &&
    a.includes('deployment/app');

  it('the CA apply and rollout run while cert-manager is still becoming Available', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const gate = makeGate();
    certManagerWaitGate = gate.promise;
    try {
      const done = applyK3sManifests(baseArgs(makeProjectDir()));
      done.catch(() => {});
      const waiting = await waitFor(() => cmdCalls.some(isCertManagerWait), 2000);
      const rolledWhileWaiting = await waitFor(() => cmdCalls.some(isCaRollout), 2000);
      const baseAppliedWhileWaiting = cmdCalls.some(
        (a) =>
          a[0] === 'kubectl' && a[1] === 'kustomize' && a.some((x) => /k8s-base/.test(String(x))),
      );
      gate.release();
      await done;
      expect(waiting).toBe(true);
      expect(rolledWhileWaiting).toBe(true);
      // The cert-manager chain itself is unchanged: the base still waits for it.
      expect(baseAppliedWhileWaiting).toBe(false);
      // Secret before apply, apply before set image, set image before the wait.
      const caSecret = stdinCalls.find((c) => c.data.includes('name: carbon-autoscaler-config'));
      const apply = cmdCalls.findIndex(isCaApply);
      const setImage = cmdCalls.findIndex(
        (a) =>
          a.includes('set') && a.includes('image') && a.includes('deployment/cluster-autoscaler'),
      );
      expect(caSecret?.seq).toBeLessThan(apply);
      expect(apply).toBeLessThan(setImage);
      expect(setImage).toBeLessThan(cmdCalls.findIndex(isCaRollout));
    } finally {
      certManagerWaitGate = null;
    }
  });

  // M3: when the main chain fails, the CA chain still in flight is stopped
  // and settled before the error is rethrown, so its diagnostics never print
  // after the deploy's failure and no kubectl outlives it.
  it('a failed main chain leaves a stop that kills the in-flight CA rollout, with no CA diagnostics', async () => {
    const { applyK3sManifests } = await k3sPromise;
    caRolloutGate = new Promise<void>(() => {}); // the rollout never ends on its own
    certManagerWaitExit = 1;
    killed = [];
    // The cert-manager wait polls within a long budget: let it give up fast.
    const realNow = Date.now;
    let t = realNow();
    vi.spyOn(Date, 'now').mockImplementation(() => (t += 60_000));
    try {
      const inFlight: { stopClusterAutoscaler?: () => Promise<void> } = {};
      const err = await applyK3sManifests({ ...baseArgs(makeProjectDir()), inFlight }).catch(
        (e) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/cert-manager/);
      // What deployK3s's catch runs before rethrowing (k3s-build-overlaps-infra.test.ts).
      await inFlight.stopClusterAutoscaler?.();
      expect(killed.some(isCaRollout)).toBe(true);
      const after = cmdCalls.length;
      await new Promise((r) => setTimeout(r, 20));
      expect(cmdCalls.length).toBe(after);
      expect(cmdCalls.some((a) => a.includes('get') && a.includes('app=cluster-autoscaler'))).toBe(
        false,
      );
    } finally {
      vi.mocked(Date.now).mockRestore();
      caRolloutGate = null;
      certManagerWaitExit = 0;
    }
  });

  it('the app rolls out while the CA pod is still coming up, and the deploy waits for both', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const gate = makeGate();
    caRolloutGate = gate.promise;
    try {
      let finished = false;
      const done = applyK3sManifests(baseArgs(makeProjectDir())).finally(() => {
        finished = true;
      });
      done.catch(() => {});
      expect(await waitFor(() => cmdCalls.some(isCaRollout), 2000)).toBe(true);
      expect(await waitFor(() => cmdCalls.some(isAppPatch), 2000)).toBe(true);
      expect(await waitFor(() => cmdCalls.some(isAppRollout), 2000)).toBe(true);
      // Everything else may finish; the deploy still reports the autoscaler.
      await new Promise((r) => setTimeout(r, 50));
      expect(finished).toBe(false);
      gate.release();
      await done;
      expect(finished).toBe(true);
    } finally {
      caRolloutGate = null;
    }
  });

  it('a CA rollout that fails during the app rollout ends the deploy at once', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const gate = makeGate();
    caRolloutGate = gate.promise;
    caRolloutExit = 1;
    rolloutHangs = true; // the app wait would otherwise run its 600 s
    killed = [];
    try {
      const done = applyK3sManifests(baseArgs(makeProjectDir())).catch((e) => e);
      expect(await waitFor(() => cmdCalls.some(isAppRollout), 2000)).toBe(true);
      gate.release();
      const err = await done;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/progress deadline/);
      expect(killed.some(isAppRollout)).toBe(true);
      // Its diagnostics still ran: this is the failure the deploy reports.
      expect(cmdCalls.some((a) => a.includes('get') && a.includes('app=cluster-autoscaler'))).toBe(
        true,
      );
    } finally {
      caRolloutGate = null;
      caRolloutExit = 0;
      rolloutHangs = false;
    }
  });

  it('a failed CA rollout fails the deploy loudly, before the app is patched', async () => {
    const { applyK3sManifests } = await k3sPromise;
    caRolloutExit = 1;
    try {
      await expect(applyK3sManifests(baseArgs(makeProjectDir()))).rejects.toThrow(
        /progress deadline/,
      );
      expect(cmdCalls.some(isAppPatch)).toBe(false);
    } finally {
      caRolloutExit = 0;
    }
  });

  it('the registry is waited by rollout status, never by a pod Ready wait', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));
    const waits = cmdCalls.filter(isLocalRegistryWait);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toEqual([
      'kubectl',
      '-n',
      'vibecarbon',
      'rollout',
      'status',
      'deployment/local-registry',
      '--timeout=120s',
    ]);
    expect(cmdCalls.some((a) => a.includes('wait') && a.includes('app=local-registry'))).toBe(
      false,
    );
  });

  it('a registry rollout that times out on an unpullable system image names the packages', async () => {
    const { applyK3sManifests } = await k3sPromise;
    registryRolloutExit = 1;
    eventsOut =
      'vibecarbon   local-registry-7f9   FailedCreatePodSandBox   failed to get sandbox image ' +
      '"vibecarbon-system.invalid/rancher/mirrored-pause:3.6": failed to pull image ' +
      '"vibecarbon-system.invalid/rancher/mirrored-pause:3.6": 401 Unauthorized\n';
    const err = await applyK3sManifests(baseArgs(makeProjectDir())).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/local-registry rollout did not complete/);
    expect(err.message).toContain('ghcr.io/hyperformant/mirrored-pause');
    // The transfer may have run; nothing is pushed into a registry that never served.
    await new Promise((r) => setTimeout(r, 20));
    expect(cmdCalls.some(isRegistryPush)).toBe(false);
  });

  it('a registry rollout timeout with no mirror pull failure says only that', async () => {
    const { applyK3sManifests } = await k3sPromise;
    registryRolloutExit = 1;
    const err = await applyK3sManifests(baseArgs(makeProjectDir())).catch((e) => e);
    expect(err.message).toMatch(/local-registry rollout did not complete/);
    expect(err.message).not.toMatch(/must be public/);
  });

  it('#1 one delivery, to the master only, of the tag the pods run, with the base pull', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const basePull = Promise.resolve('pulled');
    const args = { ...baseArgs(makeProjectDir()), basePull };
    await applyK3sManifests(args);
    expect(deliverImage).toHaveBeenCalledTimes(1);
    expect(deliverImage).toHaveBeenCalledWith({
      tag: args.imageTag,
      sshTarget: 'root@1.2.3.4',
      sshKey: '/tmp/key',
      runtime: 'k3s',
      registryRef: args.imageTag,
      basePull,
      pushAfter: expect.any(Promise),
    });
  });

  it('#1 a failed delivery fails the deploy before any pod references the tag', async () => {
    const { applyK3sManifests } = await k3sPromise;
    deliverError = new Error('image delivery failed: the import did not create x');
    await expect(applyK3sManifests(baseArgs(makeProjectDir()))).rejects.toThrow(
      'image delivery failed: the import did not create x',
    );
    expect(cmdCalls.some(isAppPatch)).toBe(false);
  });

  it('#2 renders ONE plain-JSON carbon-autoscaler-config Secret via stdin (no base64, no legacy CA config Secret)', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir();

    await applyK3sManifests(baseArgs(projectDir));

    const caSecretStdins = stdinCalls.filter((c) =>
      c.data.includes('name: carbon-autoscaler-config'),
    );
    expect(caSecretStdins).toHaveLength(1);
    const { config } = findAppliedSecretConfigJson('carbon-autoscaler-config');
    expect(config).not.toBeNull();
    expect(config.provider).toBe('hetzner');
    expect(config.providerIdPrefix).toBe('hcloud://');
    expect(config.nodeGroups['worker-pool'].minSize).toBe(0);
    // minWorkers:1, maxWorkers:3 (baseArgs) → headroom 2.
    expect(config.nodeGroups['worker-pool'].maxSize).toBe(2);

    // The old base64-encoded legacy CA config Secret (cluster-config.json,
    // shaped with a top-level `nodeConfigs` key) is fully retired — nothing
    // should reference its legacy JSON shape or data key anymore.
    expect(stdinCalls.some((c) => c.data.includes('nodeConfigs'))).toBe(false);
    expect(stdinCalls.some((c) => c.data.includes('cluster-config.json'))).toBe(false);
  });

  it('applies the autoscaler with its real image, so the first pod is the pod', async () => {
    // The placeholder used to reach the cluster and `set image` fixed it after.
    // A pod created from it can never start, and because a client-side apply
    // pushes every field the manifest names, each deploy that ran the apply put
    // the placeholder back: on `strategy: Recreate` that killed a healthy
    // autoscaler to roll out a pod that could not run.
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));
    const applied = stdinCalls.find((c) => c.data.includes('hyperformant/cluster-autoscaler:v1'));
    expect(applied?.data).toContain("image: 'ghcr.io/hyperformant/carbon-autoscaler:");
    expect(applied?.data).not.toContain('{{');
  });

  it('#2 re-pins the autoscaler image via `set image` AFTER `apply of cluster-autoscaler`, with no --nodes/HCLOUD_* patch anywhere', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir();

    await applyK3sManifests(baseArgs(projectDir));

    const applyKIdx = cmdCalls.findIndex(
      (a) =>
        a[0] === 'kubectl' &&
        a[1] === 'kustomize' &&
        a.some((s) => s.endsWith('/cluster-autoscaler')),
    );
    const setImageIdx = cmdCalls.findIndex(
      (a) =>
        a[0] === 'kubectl' &&
        a.includes('set') &&
        a.includes('image') &&
        a.includes('deployment/cluster-autoscaler'),
    );
    expect(applyKIdx).toBeGreaterThanOrEqual(0);
    expect(setImageIdx).toBeGreaterThan(applyKIdx);
    // The upstream CA image moved to a ghcr mirror after registry.k8s.io 403'd
    // the pull on Hetzner (2026-07-31, src/lib/images.js); patching it here, not
    // only in the manifest, is what makes images.js authoritative for projects
    // whose checked-in k8s/ tree predates the mirror.
    expect(
      cmdCalls[setImageIdx].some((s) =>
        s.startsWith('cluster-autoscaler=ghcr.io/hyperformant/cluster-autoscaler:'),
      ),
    ).toBe(true);
    expect(cmdCalls[setImageIdx].some((s) => namesHost(s, 'registry.k8s.io'))).toBe(false);
    // One `set image` invocation, not two. (`caCalls` matches the
    // `deploy/cluster-autoscaler` short form; `set image` addresses the same
    // Deployment as `deployment/cluster-autoscaler`, so count directly.)
    expect(
      cmdCalls.filter(
        (a) =>
          a[0] === 'kubectl' &&
          a.includes('set') &&
          a.includes('image') &&
          a.includes('deployment/cluster-autoscaler'),
      ).length,
    ).toBe(1);

    // The retired --nodes placeholder patch + HCLOUD_* env upsert must be
    // gone entirely — no argv anywhere matches either shape.
    expect(cmdCalls.some((a) => a.some((s) => /--nodes=/.test(s)))).toBe(false);
    expect(cmdCalls.some((a) => a.some((s) => /HCLOUD_(NETWORK|FIREWALL|SSH_KEY)/.test(s)))).toBe(
      false,
    );
    // No standalone `set env` roll and no `rollout restart` roll (retired
    // along with the old combined args+env patch).
    expect(caCalls((a) => a.includes('set') && a.includes('env')).length).toBe(0);
    expect(caCalls((a) => a.includes('rollout') && a.includes('restart')).length).toBe(0);
    // Still exactly one CA rollout STATUS wait (the clean failure-mode gate).
    expect(caCalls((a) => a.includes('rollout') && a.includes('status')).length).toBe(1);
  });
});

/**
 * Pilot-light standby: role === 'standby' means nothing app-tier runs on
 * the 2-node standby cluster (no app pods, no CA-spawned workers) until a
 * failover promotes it. applyK3sManifests declaratively zeroes the app +
 * cluster-autoscaler Deployments (same patch-at-deploy pattern as the
 * certificate/configmap placeholder patches below the k8s/base apply — TYPE
 * and NAME as separate argv tokens, not slash-joined) and skips every
 * app-tier step that would exec against pods that don't exist yet.
 * Registry wait + image delivery, cert-manager, traefik, and the cert/config patches
 * all stay — failover needs the registry (CA-spawned workers pull from it)
 * and the serving master.
 */
describe('a replaced provider token restarts the cluster autoscaler', () => {
  // Its sidecar reads the token from carbon-autoscaler-config into an env var
  // when it starts (deployment.yaml PROVIDER_API_TOKEN), and nothing else in
  // the apply touches its pod template, so a new token reached the Secret and
  // never the running autoscaler. config.json, the Secret's other key, is a
  // file it reloads on its own.
  const caSecret = (token: string, config = '{"nodeGroups":[]}') =>
    JSON.stringify({
      kind: 'Secret',
      metadata: { name: 'carbon-autoscaler-config', namespace: 'kube-system' },
      data: {
        token: Buffer.from(token).toString('base64'),
        'config.json': Buffer.from(config).toString('base64'),
      },
    });
  const AUTOSCALER = {
    kind: 'Deployment',
    metadata: { name: 'cluster-autoscaler' },
    spec: {
      template: {
        spec: {
          containers: [
            { name: 'cluster-autoscaler' },
            {
              name: 'carbon-autoscaler',
              env: [
                {
                  name: 'PROVIDER_API_TOKEN',
                  valueFrom: { secretKeyRef: { name: 'carbon-autoscaler-config', key: 'token' } },
                },
              ],
            },
          ],
          volumes: [
            { name: 'autoscaler-config', secret: { secretName: 'carbon-autoscaler-config' } },
          ],
        },
      },
    },
  };
  const COREDNS = {
    kind: 'Deployment',
    metadata: { name: 'coredns' },
    spec: { template: { spec: { containers: [{ name: 'coredns' }] } } },
  };

  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    kubeSystemWorkloadsOut = JSON.stringify({ items: [AUTOSCALER, COREDNS] });
    serverReads = [];
    installSpawnMock();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    caSecretOut = '';
    kubeSystemWorkloadsOut = '{"items":[]}';
    vi.restoreAllMocks();
  });

  const restarts = () =>
    cmdCalls.filter((a) => a[0] === 'kubectl' && a.includes('rollout') && a.includes('restart'));
  const setImageAt = () =>
    cmdCalls.findIndex(
      (a) =>
        a.includes('set') && a.includes('image') && a.includes('deployment/cluster-autoscaler'),
    );
  const rolloutAt = () =>
    cmdCalls.findIndex(
      (a) =>
        a.includes('rollout') && a.includes('status') && a.includes('deploy/cluster-autoscaler'),
    );

  it('a token other than the one it holds restarts it, after the image pin, before the rollout wait', async () => {
    const { applyK3sManifests } = await k3sPromise;
    caSecretOut = caSecret('old-token');
    await applyK3sManifests(baseArgs(makeProjectDir()));
    expect(restarts()).toEqual([
      ['kubectl', '-n', 'kube-system', 'rollout', 'restart', 'deployment/cluster-autoscaler'],
    ]);
    const restartAt = cmdCalls.indexOf(restarts()[0]);
    expect(restartAt).toBeGreaterThan(setImageAt());
    expect(restartAt).toBeLessThan(rolloutAt());
    // One wait, the autoscaler's own with its diagnostics: the restart adds none.
    expect(
      cmdCalls.filter(
        (a) =>
          a.includes('rollout') &&
          a.includes('status') &&
          a.some((x) => x.endsWith('/cluster-autoscaler')),
      ),
    ).toHaveLength(1);
    // Read before the Secret is applied: after it, the old token is gone.
    const readAt = cmdCalls.findIndex(
      (a) => a.includes('get') && a.includes('secret') && a.includes('carbon-autoscaler-config'),
    );
    const applied = stdinCalls.find((c) => c.data.includes('name: carbon-autoscaler-config'));
    expect(readAt).toBeGreaterThan(-1);
    expect(readAt).toBeLessThan(Number(applied?.seq));
  });

  it('a token that cannot see this cluster never reaches the Secret: one read, then it refuses', async () => {
    const { applyK3sManifests } = await k3sPromise;
    caSecretOut = caSecret('old-token');
    serverAnswer = async () => {
      throw Object.assign(new Error('Failed to get server: server not found'), { status: 404 });
    };
    try {
      const err = await applyK3sManifests(baseArgs(makeProjectDir())).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(
        "Your Hetzner Cloud API token can't see e2e's cluster: Hetzner Cloud answered HTTP 404 " +
          `when this deploy read its master server (${MASTER_ID}) with it, so this deploy ` +
          'stopped before writing it into kube-system/carbon-autoscaler-config, and left that ' +
          'Secret as it was.',
      );
    } finally {
      serverAnswer = async (id) => ({ id });
    }
    expect(serverReads.map(({ id, token }) => ({ id, token }))).toEqual([
      { id: MASTER_ID, token: 'hetzner-token' },
    ]);
    expect(stdinCalls.some((c) => c.data.includes('name: carbon-autoscaler-config'))).toBe(false);
    expect(restarts()).toEqual([]);
  });

  it('a token it does not hold yet is read against the master before the Secret is applied', async () => {
    const { applyK3sManifests } = await k3sPromise;
    for (const before of [caSecret('old-token'), '']) {
      cmdCalls = [];
      stdinCalls = [];
      serverReads = [];
      caSecretOut = before;
      await applyK3sManifests(baseArgs(makeProjectDir()));
      const applied = stdinCalls.find((c) => c.data.includes('name: carbon-autoscaler-config'));
      expect(serverReads).toHaveLength(1);
      expect(serverReads[0].at).toBeGreaterThan(cmdCalls.findIndex(isSecretRead));
      expect(serverReads[0].at).toBeLessThanOrEqual(Number(applied?.seq));
    }
  });

  it("a token this deploy's cloud Secrets already checked is not read again for the autoscaler's", async () => {
    const { applyK3sManifests } = await k3sPromise;
    const { assertTokenSeesCluster, newTokenChecks } = await import(
      '../../../src/lib/deploy/k8s/token-sees-cluster.js'
    );
    const tokenChecks = newTokenChecks();
    // What applyCloudSecrets did first in the same deploy: one read, passed.
    await assertTokenSeesCluster({
      ProviderClass: FakeHetznerProvider as never,
      token: baseArgs('').apiToken,
      masterId: MASTER_ID,
      readMasterNodeId: async () => undefined,
      operatorEnv: 'e2e',
      stackName: 'e2e',
      secretNames: ['kube-system/hcloud'],
      seen: tokenChecks,
    });
    expect(serverReads).toHaveLength(1);
    serverReads = [];
    caSecretOut = caSecret('old-token');
    await applyK3sManifests({ ...baseArgs(makeProjectDir()), tokenChecks });
    expect(serverReads).toEqual([]);
    expect(stdinCalls.some((c) => c.data.includes('name: carbon-autoscaler-config'))).toBe(true);
    // Another token, say one rotated between the two: read again.
    serverReads = [];
    cmdCalls = [];
    stdinCalls = [];
    await applyK3sManifests({
      ...baseArgs(makeProjectDir()),
      apiToken: 'hetzner-token-2',
      tokenChecks,
    });
    expect(serverReads.map(({ token }) => token)).toEqual(['hetzner-token-2']);
  });

  it('the Secret already holding the token makes no call', async () => {
    const { applyK3sManifests } = await k3sPromise;
    serverReads = [];
    caSecretOut = caSecret(baseArgs('').apiToken);
    serverAnswer = async () => {
      throw Object.assign(new Error('Failed to get server: server not found'), { status: 404 });
    };
    try {
      await applyK3sManifests(baseArgs(makeProjectDir()));
    } finally {
      serverAnswer = async (id) => ({ id });
    }
    expect(serverReads).toEqual([]);
  });

  it('the same token restarts nothing, whatever config.json became', async () => {
    const { applyK3sManifests } = await k3sPromise;
    caSecretOut = caSecret(baseArgs('').apiToken, '{"nodeGroups":["changed"]}');
    await applyK3sManifests(baseArgs(makeProjectDir()));
    expect(restarts()).toEqual([]);
  });

  it('a Secret this apply creates restarts nothing', async () => {
    const { applyK3sManifests } = await k3sPromise;
    caSecretOut = '';
    await applyK3sManifests(baseArgs(makeProjectDir()));
    expect(restarts()).toEqual([]);
    expect(cmdCalls.some((a) => a.includes('deployments,statefulsets,daemonsets,cronjobs'))).toBe(
      false,
    );
  });

  // The provider's other autoscaler variables (k8sAutoscalerEnv) ride in the
  // same Secret, and the pod reads them into its env at start, as the token.
  describe("the provider's autoscaler env keys", () => {
    class FakeEnvProvider extends FakeHetznerProvider {
      static override k8sAutoscalerEnv() {
        return { EXTRA_ID: 'id-2' };
      }
    }
    const envArgs = () => ({ ...baseArgs(makeProjectDir()), ProviderClass: FakeEnvProvider });
    const caSecretWith = (token: string, extra: Record<string, string>) =>
      JSON.stringify({
        kind: 'Secret',
        metadata: { name: 'carbon-autoscaler-config', namespace: 'kube-system' },
        data: Object.fromEntries(
          Object.entries({ token, 'config.json': '{}', ...extra }).map(([k, v]) => [
            k,
            Buffer.from(v).toString('base64'),
          ]),
        ),
      });
    const token = () => baseArgs('').apiToken;

    it('are written into the Secret, one line each', async () => {
      const { applyK3sManifests } = await k3sPromise;
      caSecretOut = '';
      await applyK3sManifests(envArgs());
      const applied = stdinCalls.find((c) => c.data.includes('name: carbon-autoscaler-config'));
      expect(applied?.data.split('\n')).toContain('  EXTRA_ID: "id-2"');
    });

    it('a changed value restarts it, and the unchanged token is not read against the master', async () => {
      const { applyK3sManifests } = await k3sPromise;
      caSecretOut = caSecretWith(token(), { EXTRA_ID: 'id-1' });
      await applyK3sManifests(envArgs());
      expect(restarts()).toEqual([
        ['kubectl', '-n', 'kube-system', 'rollout', 'restart', 'deployment/cluster-autoscaler'],
      ]);
      expect(serverReads).toEqual([]);
    });

    it('a Secret written before the key existed restarts it', async () => {
      const { applyK3sManifests } = await k3sPromise;
      caSecretOut = caSecret(token());
      await applyK3sManifests(envArgs());
      expect(restarts()).toHaveLength(1);
      expect(serverReads).toEqual([]);
    });

    it('the same token and the same values restart nothing', async () => {
      const { applyK3sManifests } = await k3sPromise;
      caSecretOut = caSecretWith(token(), { EXTRA_ID: 'id-2' });
      await applyK3sManifests(envArgs());
      expect(restarts()).toEqual([]);
    });

    it('one that is unset stops the deploy before anything is applied', async () => {
      const { applyK3sManifests } = await k3sPromise;
      class UnsetEnvProvider extends FakeHetznerProvider {
        static override k8sAutoscalerEnv(): Record<string, string> {
          throw new Error('EXTRA_ID is not set');
        }
      }
      const err = await applyK3sManifests({
        ...baseArgs(makeProjectDir()),
        ProviderClass: UnsetEnvProvider,
      }).catch((e: Error) => e);
      expect((err as Error).message).toBe('EXTRA_ID is not set');
      expect(cmdCalls.filter((a) => a[0] === 'kubectl' && a.includes('apply'))).toEqual([]);
      expect(stdinCalls).toEqual([]);
    });
  });

  /** The spawn options of every call, by its argv's position in cmdCalls. */
  const recordOptions = () => {
    const options: { signal?: AbortSignal }[] = [];
    const fake = vi.mocked(spawn).getMockImplementation();
    vi.mocked(spawn).mockImplementation(((cmd: string, args: string[], opts: object) => {
      options[cmdCalls.length] = opts ?? {};
      return fake?.(cmd, args as never, opts as never);
    }) as typeof spawn);
    return options;
  };
  const isSecretRead = (a: string[]) =>
    a.includes('get') && a.includes('secret') && a.includes('carbon-autoscaler-config');
  const isWorkloadList = (a: string[]) =>
    a.includes('deployments,statefulsets,daemonsets,cronjobs');

  it('reads the Secret with no stop signal: a kill after kubectl wrote it would print it under CI', async () => {
    const { applyK3sManifests } = await k3sPromise;
    caSecretOut = caSecret('old-token');
    const options = recordOptions();
    await applyK3sManifests(baseArgs(makeProjectDir()));
    const readAt = cmdCalls.findIndex(isSecretRead);
    expect(readAt).toBeGreaterThan(-1);
    expect(options[readAt]?.signal).toBeUndefined();
    // What else the autoscaler chain runs still stops with a failed deploy.
    expect(options[cmdCalls.findIndex(isWorkloadList)]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('finds what reads it before the Secret is applied, so a failed list leaves the old token in place', async () => {
    const { applyK3sManifests } = await k3sPromise;
    caSecretOut = caSecret('old-token');
    await applyK3sManifests(baseArgs(makeProjectDir()));
    const listAt = cmdCalls.findIndex(isWorkloadList);
    const applied = stdinCalls.find((c) => c.data.includes('name: carbon-autoscaler-config'));
    expect(listAt).toBeGreaterThan(cmdCalls.findIndex(isSecretRead));
    expect(listAt).toBeLessThan(Number(applied?.seq));

    // The list answers with something that is not JSON: the deploy fails
    // before the apply, and says to deploy again.
    cmdCalls = [];
    stdinCalls = [];
    kubeSystemWorkloadsOut = 'not json';
    const err = await applyK3sManifests(baseArgs(makeProjectDir())).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).toContain(
      "Couldn't list the workloads in kube-system to find what reads " +
        'kube-system/carbon-autoscaler-config, so this deploy left it as it was. ' +
        'Deploy again to hand the new value over.',
    );
    expect(stdinCalls.some((c) => c.data.includes('name: carbon-autoscaler-config'))).toBe(false);
    expect(restarts()).toEqual([]);
  });
});

describe('applyK3sManifests pilot-standby role', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    clusterNodes = [];
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    installSpawnMock();
  });

  it('reaps stale worker Node objects on the pilot standby (run 32620564611)', async () => {
    // Post-failover reconverge: minWorkers:0 makes Pulumi delete the demoted
    // primary's worker VMs, but nothing deleted their k8s Node OBJECTS — the
    // first rerun night caught `...-primary-worker-1` still registered while
    // the account held zero servers. On a pilot standby ANY worker node is
    // stale by definition; reap declaratively, don't race the CCM. Workers are
    // found by label: the Linode one's name was cut to 50 characters and does
    // not say worker (linode/k8s-ha, 2026-11-15).
    const { applyK3sManifests } = await k3sPromise;
    clusterNodes = [
      { name: 'citest-k8s-ha-x-primary-worker-1', status: 'NotReady' },
      { name: 'testapp-k8s-ha-1794719879300-ptt2cz-l4-st-d644a9d7', status: 'NotReady' },
      { name: 'citest-k8s-ha-x-standby-master', labels: MASTER_LABELS },
      { name: 'citest-k8s-ha-x-standby-db', labels: DB_LABELS },
    ];
    const projectDir = makeProjectDir();
    await applyK3sManifests({ ...baseArgs(projectDir), role: 'standby' });
    const dels = cmdCalls.filter(
      (c) => c[0] === 'kubectl' && c.includes('delete') && c.includes('node'),
    );
    // ALL delete-node calls, not just the first: a reap whose filter widens
    // deletes the master as a SECOND call, which a .find()-based assertion
    // sails past (mutation-verified: filter(() => true) passed that shape).
    expect(dels, 'exactly the two stale workers must be deleted').toHaveLength(2);
    expect(dels[0]).toContain('citest-k8s-ha-x-primary-worker-1');
    expect(dels[1]).toContain('testapp-k8s-ha-1794719879300-ptt2cz-l4-st-d644a9d7');
    for (const d of dels) expect(d).toContain('--ignore-not-found');
    expect(JSON.stringify(dels)).not.toContain('standby-master');
    expect(JSON.stringify(dels)).not.toContain('standby-db');
  });

  it('does NOT reap worker nodes on the primary role', async () => {
    const { applyK3sManifests } = await k3sPromise;
    clusterNodes = [{ name: 'citest-k8s-ha-x-primary-worker-1' }];
    const projectDir = makeProjectDir();
    await applyK3sManifests({ ...baseArgs(projectDir) });
    const del = cmdCalls.find(
      (c) => c[0] === 'kubectl' && c.includes('delete') && c.includes('node'),
    );
    expect(del, 'primary must never reap its live workers').toBeUndefined();
  });

  // The app's zero goes through replicasPatchArgv (the field manager Flux
  // leaves alone); the autoscaler's, in kube-system and in no Flux tree, is a
  // plain patch.
  const zeroPatchArgv = (ns: string, name: string) =>
    ns === 'vibecarbon'
      ? ['kubectl', ...replicasPatchArgv({ namespace: ns, name, replicas: 0 })]
      : [
          'kubectl',
          '-n',
          ns,
          'patch',
          'deployment',
          name,
          '--type=merge',
          '-p',
          JSON.stringify({ spec: { replicas: 0 } }),
        ];

  it('standby role zeroes app + CA and skips app-tier steps', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir({ withObservability: true });

    await applyK3sManifests({ ...baseArgs(projectDir), role: 'standby' });

    // App + CA Deployments patched to replicas:0 (declarative pilot-light zero).
    expect(cmdCalls).toContainEqual(zeroPatchArgv('vibecarbon', 'app'));
    expect(cmdCalls).toContainEqual(zeroPatchArgv('kube-system', 'cluster-autoscaler'));

    // The CA zero-patch is still the LAST CA-related op: the
    // carbon-autoscaler-config Secret render + apply of + set image all
    // land BEFORE it, so the config/image are fully in place before the
    // Deployment gets scaled to 0 (a future failover only has to flip
    // replicas 0→1, never re-render anything).
    const caZeroIdx = cmdCalls.findIndex(
      (a) =>
        JSON.stringify(a) === JSON.stringify(zeroPatchArgv('kube-system', 'cluster-autoscaler')),
    );
    const caRelatedIdxs = cmdCalls
      .map((a, i) => ({ a, i }))
      .filter(
        ({ a }) =>
          a[0] === 'kubectl' &&
          a.some((s) => typeof s === 'string' && s.includes('cluster-autoscaler')) &&
          !(
            JSON.stringify(a) === JSON.stringify(zeroPatchArgv('kube-system', 'cluster-autoscaler'))
          ),
      )
      .map(({ i }) => i);
    expect(caZeroIdx).toBeGreaterThan(-1);
    for (const idx of caRelatedIdxs) expect(caZeroIdx).toBeGreaterThan(idx);

    // CA rollout wait skipped — nothing rolls out on a zeroed Deployment.
    expect(caCalls((a) => a.includes('rollout') && a.includes('status')).length).toBe(0);
    // App rollout wait skipped — app pods don't exist on a standby.
    expect(
      cmdCalls.some(
        (a) => a.includes('rollout') && a.includes('status') && a.includes('deployment/app'),
      ),
    ).toBe(false);
    // No RLS audit either: no app tier has migrated anything on a standby.
    expect(cmdCalls.some((a) => a.includes('-tAc'))).toBe(false);
    // The db itself still comes up (a streaming replica) and is waited on.
    expect(cmdCalls.some(isDbRolloutWait)).toBe(true);

    // The registry wait stays (the primary's image is copied into it); the
    // standby delivers nothing of its own — see the image-delivery cases below.
    expect(
      cmdCalls.some(
        (a) =>
          a[0] === 'kubectl' &&
          a.includes('rollout') &&
          a.includes('status') &&
          a.includes('deployment/local-registry'),
      ),
    ).toBe(true);
    expect(deliverImage).not.toHaveBeenCalled();

    // Observability follows the app tier — zeroed on the standby (I6). Even
    // though the observability dir exists, the role gate skips its apply.
    expect(cmdCalls.some(isObservabilityApply)).toBe(false);

    // cert-manager (its control-plane pin rendered in) installs on EVERY
    // role, the same one apply as the primary's.
    expect(
      cmdCalls.some(
        (a) =>
          a[0] === 'kubectl' &&
          a[1] === 'kustomize' &&
          a.some((x) => /vibecarbon-cert-manager-/.test(String(x))),
      ),
    ).toBe(true);
  });

  // Reverse of the post-failover reconverge: the old primary is redeployed as
  // the pilot standby and still runs the observability stack it got as
  // primary. A fresh standby has none, so the demoted one must end up with
  // its pods at zero and no grafana-tls Certificate left.
  it('a standby demoted from primary scales its leftover observability to zero', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir({ withObservability: true });
    leftoverObservability = true;
    try {
      await applyK3sManifests({ ...baseArgs(projectDir), role: 'standby' });
    } finally {
      leftoverObservability = false;
    }
    expect(cmdCalls.some(isObservabilityApply)).toBe(false);
    // Each Deployment the observability manifest declares, by a replicas patch.
    for (const name of ['grafana', 'prometheus', 'loki']) {
      expect(cmdCalls).toContainEqual([
        'kubectl',
        ...replicasPatchArgv({ namespace: 'vibecarbon-observability', name, replicas: 0 }),
      ]);
    }
    expect(cmdCalls.some((a) => a.includes('scale') && a.includes('--all'))).toBe(false);
    // One certificate per name: the grafana-tls Certificate its primary life
    // left is deleted with its Secret, never re-pointed.
    expect(cmdCalls).toContainEqual(retiredGrafanaDelete('certificate'));
    expect(cmdCalls).toContainEqual(retiredGrafanaDelete('secret'));
    expect(cmdCalls.some((a) => a.includes('patch') && a.includes('grafana-tls'))).toBe(false);
  });

  it('a leftover observability stack whose add-on left the project tree is zeroed too', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir();
    leftoverObservability = true;
    try {
      await applyK3sManifests({ ...baseArgs(projectDir), role: 'standby' });
    } finally {
      leftoverObservability = false;
    }
    for (const name of ['grafana', 'prometheus', 'loki']) {
      expect(cmdCalls).toContainEqual([
        'kubectl',
        ...replicasPatchArgv({ namespace: 'vibecarbon-observability', name, replicas: 0 }),
      ]);
    }
  });

  it('a fresh standby (no leftover namespace) scales and patches nothing in observability', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir({ withObservability: true });
    await applyK3sManifests({ ...baseArgs(projectDir), role: 'standby' });
    expect(
      cmdCalls.some(
        (a) =>
          a.includes('vibecarbon-observability') && (a.includes('scale') || a.includes('patch')),
      ),
    ).toBe(false);
  });

  it('primary role call list is unchanged (patches/waits/app-tier steps all still run)', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir({ withObservability: true });

    await applyK3sManifests({ ...baseArgs(projectDir), role: 'primary' });

    expect(cmdCalls).not.toContainEqual(zeroPatchArgv('vibecarbon', 'app'));
    expect(cmdCalls).not.toContainEqual(zeroPatchArgv('kube-system', 'cluster-autoscaler'));
    // Same CA-rollout shape as the ordering test above: exactly one status wait.
    expect(caCalls((a) => a.includes('rollout') && a.includes('status')).length).toBe(1);
    expect(
      cmdCalls.some(
        (a) => a.includes('rollout') && a.includes('status') && a.includes('deployment/app'),
      ),
    ).toBe(true);
    // The deploy applies no SQL itself (the app migrates at startup), and
    // audits RLS on the live catalog after the app reports migrations applied.
    expect(cmdCalls.some((a) => a.includes('ON_ERROR_STOP=1'))).toBe(false);
    const adminProbe = cmdCalls.findIndex(
      (a) =>
        a.includes('exec') && a.some((s) => typeof s === 'string' && s.includes('/api/health')),
    );
    const rlsAudit = cmdCalls.findIndex((a) => a.includes('-tAc'));
    expect(adminProbe).toBeGreaterThan(-1);
    expect(rlsAudit).toBeGreaterThan(-1);
    expect(rlsAudit).toBeGreaterThan(adminProbe);
    // No schema-cache reload after migrations: nothing in the cluster caches
    // the schema now that the chart runs only the db.
    expect(cmdCalls.some((a) => a.some((s) => s.includes('reload schema')))).toBe(false);
    // Control for the standby skip above: with the same observability dir a
    // PRIMARY still applies the isolated stack.
    expect(cmdCalls.some(isObservabilityApply)).toBe(true);
  });

  it('one certificate per name: a primary deploy deletes the retired grafana-tls after the observability apply', async () => {
    // The observability add-on used to issue grafana-tls for the bare app
    // domain. Traefik's store is global, so the domain was served whichever
    // of the two certificates Traefik picked at start, and a restore of
    // vibecarbon-tls could still serve the other serial. A redeploy of such
    // an env removes the Certificate and its Secret (cert-manager keeps a
    // Secret its Certificate no longer owns), and patches no Certificate.
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir({ withObservability: true });

    await applyK3sManifests({
      ...baseArgs(projectDir),
      role: 'primary',
    });

    const apply = cmdCalls.findIndex(isObservabilityApply);
    const deleteCert = indexOfCall(retiredGrafanaDelete('certificate'));
    const deleteSecret = indexOfCall(retiredGrafanaDelete('secret'));
    expect(apply).toBeGreaterThan(-1);
    expect(deleteCert).toBeGreaterThan(apply);
    expect(deleteSecret).toBeGreaterThan(deleteCert);
    expect(cmdCalls.some((a) => a.includes('patch') && a.includes('grafana-tls'))).toBe(false);
    expect(certificateAtBaseApply?.spec?.dnsNames).toEqual(['app.example.test']);
  });

  it('one certificate per name: a primary whose project removed observability still clears grafana-tls and its old route', async () => {
    // The add-on left the project tree, so nothing applies the stack, but
    // the cluster still runs it, with the old IngressRoute naming
    // grafana-tls. The cleanup is gated on the namespace, not the files.
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir();
    leftoverObservability = true;
    observabilityRoutesOut = JSON.stringify({
      items: [
        { metadata: { name: 'vibecarbon-grafana' }, spec: { tls: { secretName: 'grafana-tls' } } },
      ],
    });
    try {
      await applyK3sManifests({ ...baseArgs(projectDir), role: 'primary' });
    } finally {
      leftoverObservability = false;
    }
    expect(cmdCalls.some(isObservabilityApply)).toBe(false);
    const route = indexOfCall([
      'kubectl',
      '-n',
      'vibecarbon-observability',
      'delete',
      'ingressroute',
      'vibecarbon-grafana',
      '--ignore-not-found',
    ]);
    expect(route).toBeGreaterThan(-1);
    expect(indexOfCall(retiredGrafanaDelete('certificate'))).toBeGreaterThan(route);
    expect(indexOfCall(retiredGrafanaDelete('secret'))).toBeGreaterThan(-1);
  });

  it('a primary without the observability namespace deletes nothing there', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir();
    await applyK3sManifests({ ...baseArgs(projectDir), role: 'primary' });
    expect(
      cmdCalls.some((a) => a.includes('vibecarbon-observability') && a.includes('delete')),
    ).toBe(false);
  });

  it('single-ACME-issuer policy: a pilot-standby cert references the self-signed issuer, the promote annotation carries the real one', async () => {
    // d4 runs 3/5 RCA (2026-08-28): two clusters ordering certificates for
    // the same names contend, and only the cluster DNS points at can pass
    // HTTP-01. The standby must not be an active ACME issuer; the annotation is what the failover
    // promote (and every reconverge under the swapped role) re-points from.
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir();

    await applyK3sManifests({
      ...baseArgs(projectDir),
      role: 'standby',
    });

    const body = certificateAtBaseApply;
    if (!body) throw new Error('no rendered certificate/vibecarbon-tls at the base apply');
    expect(body.spec.issuerRef).toEqual({
      name: 'vibecarbon-standby-selfsigned',
      kind: 'ClusterIssuer',
    });
    expect(body.metadata.annotations['vibecarbon.dev/promote-issuer']).toBe('letsencrypt-prod');
  });

  it('single-ACME-issuer policy: a primary cert keeps the ACME issuerRef AND carries the annotation', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir();

    await applyK3sManifests({
      ...baseArgs(projectDir),
      role: 'primary',
    });

    const body = certificateAtBaseApply;
    if (!body) throw new Error('no rendered certificate/vibecarbon-tls at the base apply');
    expect(body.spec.issuerRef).toEqual({
      name: 'letsencrypt-prod',
      kind: 'ClusterIssuer',
    });
    expect(body.metadata.annotations['vibecarbon.dev/promote-issuer']).toBe('letsencrypt-prod');
  });

  it('renders or patches exactly the Certificates the ACME watchdog is allowed to repair', async () => {
    // Cross-file pin. DEPLOY_OWNED_CERTIFICATES is a hand-written allowlist of
    // `<namespace>/<name>` keys, and the watchdog silently degrades to
    // read-only for anything absent from it. So a rename or a third
    // Certificate here would not fail any test the watchdog owns — it would
    // just quietly stop being repairable, which is the failure the allowlist
    // exists to prevent. Deriving the keys from the REAL applyK3sManifests
    // argv makes that drift loud.
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir({ withObservability: true });

    await applyK3sManifests({
      ...baseArgs(projectDir),
      role: 'primary',
    });

    const patchedKeys = cmdCalls
      .filter((a) => a[0] === 'kubectl' && a.includes('patch') && a.includes('certificate'))
      .map((a) => `${a[a.indexOf('-n') + 1]}/${a[a.indexOf('certificate') + 1]}`);
    const renderedKeys = certificateAtBaseApply
      ? [`${certificateAtBaseApply.metadata.namespace}/${certificateAtBaseApply.metadata.name}`]
      : [];
    const deployKeys = [...renderedKeys, ...patchedKeys];

    expect(new Set(deployKeys)).toEqual(new Set(DEPLOY_OWNED_CERTIFICATES));
    // No duplicates either — one render or patch per Certificate per deploy
    // (the rendered vibecarbon-tls is no longer patched as well).
    expect(deployKeys).toHaveLength(DEPLOY_OWNED_CERTIFICATES.length);
  });

  it('installs cert-manager in ONE rendered apply, and never patches its Deployments after it', async () => {
    // The controller flags and the control-plane pin are rendered into the
    // upstream manifest (src/lib/deploy/renderers/render-cert-manager.mjs). A post-apply
    // patch rolled the controller on every deploy: the client-side re-apply
    // replaced the args list, and the patch put the flags back.
    const { applyK3sManifests } = await k3sPromise;
    const { renderCertManagerKustomization } = await import(
      '../../../src/lib/deploy/renderers/render-cert-manager.mjs'
    );
    certManagerKustomizationAtApply = null;
    const projectDir = makeProjectDir({});

    await applyK3sManifests({ ...baseArgs(projectDir), role: 'primary' });

    const applyIdx = cmdCalls.findIndex(
      (a) =>
        a[0] === 'kubectl' &&
        a[1] === 'kustomize' &&
        a.some((s) => /vibecarbon-cert-manager-/.test(String(s))),
    );
    const waitIdx = cmdCalls.findIndex(
      (a) => a.includes('wait') && a.includes('deploy/cert-manager-webhook'),
    );
    expect(applyIdx).toBeGreaterThan(-1);
    expect(waitIdx).toBeGreaterThan(applyIdx);
    expect(certManagerKustomizationAtApply).toBe(renderCertManagerKustomization());
    expect(
      cmdCalls.filter(
        (a) =>
          a[0] === 'kubectl' &&
          a.includes('patch') &&
          a.some((s) => /^cert-manager(-cainjector|-webhook)?$/.test(String(s))),
      ),
    ).toEqual([]);
  });
});

describe('applyK3sManifests restores the TLS Secret before applying the base', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    installSpawnMock();
  });

  const withBackups = (projectDir: string) => ({
    ...baseArgs(projectDir),
    s3Config: {
      endpoint: 'https://s3.example.test',
      region: 'eu',
      bucket: 'proj-storage',
      accessKey: 'AK',
      secretKey: 'SK',
      walgPrefix: 'backups/proj/e2e/walg',
    },
    // The backups bucket in another region than the uploads bucket (an
    // environment an older CLI put in another region's bucket).
    backupTarget: { bucket: 'proj-backups', region: 'nbg1', endpoint: 'https://nbg1.example.test' },
    operatorEnv: 'e2e',
  });
  const isLiveTlsRead = (a: string[]) =>
    a[0] === 'kubectl' && a.includes('get') && a.includes('secret') && a.includes('vibecarbon-tls');
  const isBaseApply = (a: string[]) =>
    a[0] === 'kubectl' && a[1] === 'kustomize' && a.some((x) => /k8s-base/.test(String(x)));

  for (const role of [undefined, 'primary'] as const) {
    it(`${role ?? 'single cluster'}: reads the live Secret after the namespace and before apply of base`, async () => {
      const { applyK3sManifests } = await k3sPromise;
      await applyK3sManifests({ ...withBackups(makeProjectDir()), ...(role && { role }) });
      const read = cmdCalls.findIndex(isLiveTlsRead);
      const base = cmdCalls.findIndex(isBaseApply);
      const namespace = cmdCalls.findIndex(
        (a) => a.includes('create') && a.includes('namespace') && a.includes('vibecarbon'),
      );
      expect(read).toBeGreaterThan(-1);
      expect(base).toBeGreaterThan(read);
      expect(read).toBeGreaterThan(namespace);
      expect(namespace).toBeGreaterThan(-1);
    });
  }

  for (const role of [undefined, 'primary', 'standby'] as const) {
    it(`${role ?? 'single cluster'}: waits for a settled cert-manager leader before the restore and apply of base`, async () => {
      const { applyK3sManifests } = await k3sPromise;
      await applyK3sManifests({ ...withBackups(makeProjectDir()), ...(role && { role }) });
      const lease = cmdCalls.findIndex(
        (a) => a[0] === 'kubectl' && a.includes('lease') && a.includes('cert-manager-controller'),
      );
      const install = cmdCalls.findIndex(
        (a) => a[1] === 'kustomize' && a.some((s) => /vibecarbon-cert-manager-/.test(String(s))),
      );
      const read = cmdCalls.findIndex(isLiveTlsRead);
      const base = cmdCalls.findIndex(isBaseApply);
      expect(lease).toBeGreaterThan(install);
      expect(base).toBeGreaterThan(lease);
      if (role !== 'standby') expect(read).toBeGreaterThan(lease);
    });
  }

  it("reads the snapshot from the backups bucket at its own region and endpoint, not the uploads store's", async () => {
    const { applyK3sManifests } = await k3sPromise;
    const { readTlsSnapshot } = await import('../../../src/lib/deploy/tls-snapshot.js');
    vi.mocked(readTlsSnapshot).mockClear();
    await applyK3sManifests(withBackups(makeProjectDir()));
    expect(readTlsSnapshot).toHaveBeenCalledTimes(1);
    const [s3Config, key] = vi.mocked(readTlsSnapshot).mock.calls[0] as unknown as [
      Record<string, unknown>,
      string,
    ];
    expect(s3Config).toEqual({
      accessKey: 'AK',
      secretKey: 'SK',
      walgPrefix: 'backups/proj/e2e/walg',
      bucket: 'proj-backups',
      region: 'nbg1',
      endpoint: 'https://nbg1.example.test',
    });
    expect(key).toMatch(/^backups\/proj\/e2e\/tls\//);
  });

  it('standby: never restores', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests({ ...withBackups(makeProjectDir()), role: 'standby' });
    expect(cmdCalls.some(isLiveTlsRead)).toBe(false);
    expect(cmdCalls.some(isBaseApply)).toBe(true);
  });

  it('no longer patches certificate/vibecarbon-tls after the apply', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(withBackups(makeProjectDir()));
    expect(
      cmdCalls.some(
        (a) => a.includes('patch') && a.includes('certificate') && a.includes('vibecarbon-tls'),
      ),
    ).toBe(false);
  });
});

describe('applyK3sManifests image delivery by role', () => {
  // A k8s-ha standby receives the primary's image by copy into its registry,
  // so it delivers nothing; the primary delivers once, into its own registry.
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    installSpawnMock();
  });

  const sshTunnels = () => cmdCalls.filter((a) => a[0] === 'ssh' && a.includes('-L'));

  it('standby: no delivery, no ssh -L tunnel, registry still waited, app patched to imageTag', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const args = { ...baseArgs(makeProjectDir()), role: 'standby' };
    await applyK3sManifests(args);
    expect(deliverImage).not.toHaveBeenCalled();
    expect(sshTunnels()).toEqual([]);
    expect(
      cmdCalls.some(
        (a) =>
          a[0] === 'kubectl' &&
          a.includes('rollout') &&
          a.includes('status') &&
          a.includes('deployment/local-registry') &&
          a.includes('--timeout=120s'),
      ),
    ).toBe(true);
    const patch = cmdCalls.find(
      (a) =>
        a[0] === 'kubectl' &&
        a.includes('patch') &&
        a.includes('deployment/app') &&
        !isReplicasPatch(a),
    );
    expect(patch).toBeDefined();
    const body = JSON.parse(String(patch?.[(patch?.indexOf('-p') ?? -2) + 1]));
    expect(body.spec.template.spec.containers[0].image).toBe(args.imageTag);
    expect(body.spec.template.spec.initContainers[0].image).toBe(args.imageTag);
  });

  it('primary: one delivery, no docker push, no ssh -L tunnel', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const args = { ...baseArgs(makeProjectDir()), role: 'primary' };
    await applyK3sManifests(args);
    expect(deliverImage).toHaveBeenCalledTimes(1);
    expect(cmdCalls.some((a) => a[0] === 'docker' && a.includes('push'))).toBe(false);
    expect(sshTunnels()).toEqual([]);
  });
});

describe('readiness probes are wired in (mitigation-audit clusters 1+4 root fix)', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    installSpawnMock();
  });

  // These pin the WIRING, not the probe mechanics (k8s-readiness.test.ts owns
  // those). A probe that exists but is never called would leave the old
  // timer-vs-condition inversion fully in place — that is the vacuous-guard
  // failure mode, and it is exactly what unwiring either call reproduces.

  it('does not probe the control plane again: deployK3s proved it serving just before', async () => {
    // deployK3s's 5b gate (controlPlane.gate) runs the same probe with the same
    // kubeconfig moments before this apply, and nothing between the two
    // touches k3s (k3s-deploy-markers.test.ts pins that order). A second probe
    // cost two kubectl calls per cluster: 0.6 s on the primary, 26 s on the DO
    // tor1 standby on an evening path.
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));

    expect(cmdCalls.some((a) => a[0] === 'kubectl' && a.includes('/readyz'))).toBe(false);
    expect(stdinCalls.some((c) => c.data.includes('vibecarbon-readiness-probe'))).toBe(false);
  });

  it('proves cert-manager admission round-trips AFTER the Available wait and BEFORE the issuers', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));

    const admissionProbe = stdinCalls.find((c) => c.data.includes('vibecarbon-admission-probe'));
    expect(admissionProbe, 'the cert-manager admission probe must run').toBeDefined();
    // The probe manifest traverses the real pipeline: a cert-manager.io
    // resource, applied server-side dry-run only.
    expect(admissionProbe?.data).toContain('cert-manager.io');
    const probeArgv = cmdCalls[admissionProbe?.seq ?? -1];
    expect(probeArgv).toContain('--dry-run=server');

    // After the last cert-manager Available wait…
    const lastAvailableWaitIdx = cmdCalls.reduce(
      (last, a, i) =>
        a[0] === 'kubectl' && a.includes('wait') && a.some((x) => x.includes('cert-manager'))
          ? i
          : last,
      -1,
    );
    // …and before the ClusterIssuer kustomization.
    const issuersIdx = cmdCalls.findIndex(
      (a) =>
        a[0] === 'kubectl' &&
        a[1] === 'kustomize' &&
        a.some((x) => String(x).includes('cert-manager-resources')),
    );
    expect(admissionProbe?.seq).toBeGreaterThan(lastAvailableWaitIdx);
    expect(issuersIdx).toBeGreaterThan(admissionProbe?.seq ?? Number.POSITIVE_INFINITY);
  });
});

describe('postgres accepting-gate precedes the first psql (cluster 5 root fix)', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    installSpawnMock();
  });

  it('waits for the db rollout, then runs pg_isready against db-0 BEFORE the first psql', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));

    const rolloutIdx = cmdCalls.findIndex(isDbRolloutWait);
    const isReadyIdx = cmdCalls.findIndex(
      (a) => a[0] === 'kubectl' && a.includes('pg_isready') && a.includes('db-0'),
    );
    const psqlIdx = cmdCalls.findIndex((a) => a[0] === 'kubectl' && a.includes('psql'));
    expect(rolloutIdx, 'the db rollout wait must run').toBeGreaterThan(-1);
    expect(isReadyIdx, 'the accepting-gate must run').toBeGreaterThan(rolloutIdx);
    expect(psqlIdx, 'the psql the gate protects (the RLS audit) must still run').toBeGreaterThan(
      -1,
    );
    expect(psqlIdx).toBeGreaterThan(isReadyIdx);
    // WAL archiving is a startup flag on the StatefulSet: no ALTER SYSTEM, no
    // db restart.
    expect(
      cmdCalls.some((a) => a.some((x) => String(x).includes('ALTER SYSTEM'))),
      'no ALTER SYSTEM step',
    ).toBe(false);
    expect(
      cmdCalls.some(
        (a) => a.includes('restart') && a.some((x) => String(x).includes('statefulset')),
      ),
      'no db restart',
    ).toBe(false);
  });
});

describe('applyK3sManifests — waits for the app to report its super admin', () => {
  // The app creates the super admin itself at startup from ADMIN_EMAIL /
  // ADMIN_PASSWORD (delivered via vibecarbon-app-secrets). The deploy's job is
  // to ship those keys and then not report success until the app says the
  // admin is ready, so the operator can always sign in to what was deployed.
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    installSpawnMock();
  });

  const isAdminProbe = (a: string[]) =>
    a[0] === 'kubectl' &&
    a.includes('exec') &&
    a.includes('deploy/app') &&
    a.some((x) => String(x).includes('adminReady'));

  it('probes the app pod for adminReady after the app rollout, with no port-forward', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));

    const probeIdx = cmdCalls.findIndex(isAdminProbe);
    const rolloutIdx = cmdCalls.findIndex(
      (a) => a[0] === 'kubectl' && a.includes('rollout') && a.includes('deployment/app'),
    );
    expect(probeIdx, 'admin-ready probe must run').toBeGreaterThan(-1);
    expect(rolloutIdx).toBeGreaterThan(-1);
    expect(probeIdx).toBeGreaterThan(rolloutIdx);
    expect(cmdCalls.some((a) => a.includes('port-forward'))).toBe(false);
  });

  // The app migrates at startup and readiness stays 503 until it has, so a
  // FAILED migration never lets `rollout status` finish. The deploy must say
  // so at once (probe exit 9, with the app log tail), not after the
  // rollout's 600 s timeout.
  it('fails at once on a failed migration while the rollout still waits', async () => {
    const { applyK3sManifests } = await k3sPromise;
    appProbeExit = 9; // ADMIN_PROBE_EXIT.MIGRATIONS_FAILED
    rolloutHangs = true;
    try {
      const err = await applyK3sManifests(baseArgs(makeProjectDir())).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/database migration failed/);
      expect(err.message).toMatch(/app log tail/);
      // The rollout's own pod, not whichever pod deploy/app picks.
      expect(err.message).toContain(`kubectl -n vibecarbon logs pod/${APP_POD} -c app`);
    } finally {
      appProbeExit = 0;
      rolloutHangs = false;
    }
    expect(
      cmdCalls.some(
        (a) => a[0] === 'kubectl' && a.includes('logs') && a.includes(`pod/${APP_POD}`),
      ),
    ).toBe(true);
    // Nothing after the rollout ran: no RLS audit on a schema that failed.
    expect(cmdCalls.some((a) => a.includes('-tAc'))).toBe(false);
  }, 15_000);

  it('ships the session secret and the admin credentials in vibecarbon-app-secrets', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));

    // Both go in one server-side apply: one document each.
    const docs = stdinCalls.flatMap((c) => c.data.split('\n---\n'));
    const secret = docs.find((d) => d.includes('name: vibecarbon-app-secrets'));
    expect(secret, 'vibecarbon-app-secrets apply missing').toBeDefined();
    const infra = docs.find((d) => d.includes('name: vibecarbon-infra-secrets'));
    expect(infra, 'vibecarbon-infra-secrets apply missing').toBeDefined();
    expect(infra).not.toMatch(/\bBETTER_AUTH_SECRET:/);
    for (const key of ['BETTER_AUTH_SECRET', 'ADMIN_EMAIL', 'ADMIN_PASSWORD']) {
      expect(secret, key).toMatch(new RegExp(`\\b${key}:`));
    }
  });

  it('deletes the pre-split vibecarbon-secrets Secret only after the app rollout', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));

    const rolloutIdx = cmdCalls.findIndex(
      (a) => a[0] === 'kubectl' && a.includes('rollout') && a.includes('deployment/app'),
    );
    const deleteIdx = cmdCalls.findIndex(
      (a) =>
        a[0] === 'kubectl' &&
        a.includes('delete') &&
        a.includes('secret') &&
        a.includes('vibecarbon-secrets'),
    );
    expect(rolloutIdx, 'app rollout status missing').toBeGreaterThan(-1);
    expect(deleteIdx, 'old Secret delete missing').toBeGreaterThan(rolloutIdx);
    const del = cmdCalls[deleteIdx];
    expect(del).toContain('--ignore-not-found');
    expect(del.slice(del.indexOf('-n'), del.indexOf('-n') + 2)).toEqual(['-n', 'vibecarbon']);
  });
});

/**
 * M3 Task 9c: provider-conditional S3-egress VPC CIDR allowance
 * (carbon/k8s/base/s3-egress-vpc/s3-egress-vpc.yaml, applied via `kubectl
 * apply -f -` when `ProviderClass.getS3EgressExtraCidrs(vpcCidr)` returns a
 * non-empty list). Reuses this file's existing mock harness (spawn mock,
 * baseArgs, makeProjectDir, FakeHetznerProvider) rather than forking a
 * parallel one — same reasoning as the webhook describe block above.
 *
 * The real DigitalOceanProvider.getS3EgressExtraCidrs / DEFAULT_VPC_CIDR
 * statics are unit-tested directly in
 * tests/unit/providers/s3-egress-vpc.test.ts; this suite proves the
 * end-to-end wiring through applyK3sManifests (the render + conditional
 * apply step, and that Hetzner's real render path gains nothing).
 */
describe('applyK3sManifests — S3-egress VPC allowance (M3 Task 9c)', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    installSpawnMock();
  });

  const TEST_VPC_CIDR = '10.20.0.0/16';
  // Stands in for DigitalOceanProvider's real getS3EgressExtraCidrs override
  // — same FakeHetznerProvider fixture the rest of this file uses for every
  // other ProviderClass-driven behavior, plus the one static this suite
  // exercises.
  class FakeDigitalOceanProvider extends FakeHetznerProvider {
    static getS3EgressExtraCidrs = (vpcCidr?: string) => (vpcCidr ? [vpcCidr] : []);
  }

  function findS3EgressVpcApply() {
    return stdinCalls.find(
      (c) =>
        c.argv[0] === 'kubectl' &&
        c.argv.includes('apply') &&
        c.argv.includes('-f') &&
        c.data.includes('name: app-s3-vpc-egress'),
    );
  }

  it('DO-like ProviderClass + vpcCidr: applies EXACTLY the 3 S3-purposed additive policies, pinned to the SAME vpcCidr value the deploy used', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir();

    await applyK3sManifests({
      ...baseArgs(projectDir),
      ProviderClass: FakeDigitalOceanProvider,
      vpcCidr: TEST_VPC_CIDR,
    });

    const hit = findS3EgressVpcApply();
    if (!hit) throw new Error('expected an S3-egress-VPC apply -f - call');
    const yaml = hit.data;

    expect(yaml).toContain('name: app-s3-vpc-egress');
    expect(yaml).toContain('name: db-s3-vpc-egress');
    expect(yaml).not.toContain('__VPC_CIDR__');

    // Pinned against the SAME variable the deploy call used (TEST_VPC_CIDR),
    // not a hand-copied literal — one occurrence per policy.
    const cidrMatches = yaml.match(/cidr: 10\.20\.0\.0\/16/g);
    // 2: the registry's arm left 2026-08-30 with its S3 backend (filesystem
    // now) and the storage service's arm left with the service. app + db.
    expect(cidrMatches?.length).toBe(2);

    // Near-miss rejection — scoped to exactly the 2 S3-purposed policies;
    // the audited-and-left-alone policies (Task 9c report) must gain no
    // NetworkPolicy object of their own here. Matches actual `name:` fields
    // (not a bare substring check) so the file's own header comment, which
    // legitimately cross-references repl-gateway.yaml for documentation,
    // can't false-positive this assertion.
    expect(yaml).not.toMatch(/name: backup-policy\b/);
    expect(yaml).not.toMatch(/name: traefik-policy\b/);
    expect(yaml).not.toMatch(/name: (allow-db-)?repl-gateway\S*/);
    const policyNames = [...yaml.matchAll(/^\s*name:\s*(\S+)/gm)].map((m) => m[1]);
    expect(policyNames.sort()).toEqual(['app-s3-vpc-egress', 'db-s3-vpc-egress'].sort());
  });

  it('Hetzner-shaped ProviderClass (no getS3EgressExtraCidrs, no vpcCidr): no S3-egress-VPC apply at all — real render path byte-identical', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir();

    await applyK3sManifests(baseArgs(projectDir));

    expect(findS3EgressVpcApply()).toBeUndefined();
    expect(stdinCalls.some((c) => c.data.includes('s3-vpc-egress'))).toBe(false);
    expect(
      cmdCalls.some((a) => a.some((s) => typeof s === 'string' && s.includes('s3-egress-vpc'))),
    ).toBe(false);
  });

  it('DO-like ProviderClass but getS3EgressExtraCidrs resolves empty (vpcCidr omitted): no apply either', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const projectDir = makeProjectDir();

    await applyK3sManifests({
      ...baseArgs(projectDir),
      ProviderClass: FakeDigitalOceanProvider,
      // vpcCidr intentionally omitted — getS3EgressExtraCidrs(undefined) -> [].
    });

    expect(findS3EgressVpcApply()).toBeUndefined();
  });
});

describe('a changed app Secret rolls deployment/app', () => {
  // `set image` to the same tag is a no-op, and envFrom is read at container
  // start, so a re-minted storage key or a rotated APP_DB_PASSWORD never
  // reached the running pods (and the old key was then revoked under them).
  // The pod template carries the resourceVersions of the Secrets the pod
  // reads, read back after they are applied: any change rolls the pods and
  // reruns migrate, an unchanged apply leaves the versions alone, and no
  // secret value is ever hashed.
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    secretVersionOut = {
      'vibecarbon-app-secrets': '4101',
      'vibecarbon-infra-secrets': '4102',
    };
    installSpawnMock();
  });
  afterEach(() => {
    secretVersionOut = {};
  });

  const appPatches = () =>
    cmdCalls.filter(
      (a) =>
        a[0] === 'kubectl' &&
        a.includes('patch') &&
        a.includes('deployment/app') &&
        !isReplicasPatch(a),
    );
  const rvReads = () =>
    cmdCalls.filter(
      (a) =>
        a[0] === 'kubectl' &&
        a.includes('secret') &&
        a.includes('jsonpath={.metadata.resourceVersion}'),
    );

  it('points both containers at the image and stamps the Secret versions in one patch', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const args = baseArgs(makeProjectDir());
    await applyK3sManifests(args);
    expect(
      cmdCalls.some(
        (a) => a.includes('set') && a.includes('image') && a.includes('deployment/app'),
      ),
    ).toBe(false);
    const patches = appPatches();
    expect(patches).toHaveLength(1);
    const body = JSON.parse(String(patches[0][patches[0].indexOf('-p') + 1]));
    expect(body.spec.template.metadata.annotations['vibecarbon.dev/app-secrets-sha']).toBe(
      'app:4101,infra:4102',
    );
    expect(body.spec.template.spec.containers).toEqual([{ name: 'app', image: args.imageTag }]);
    expect(body.spec.template.spec.initContainers).toEqual([
      { name: 'migrate', image: args.imageTag },
    ]);
    // A version, never a value, on argv.
    expect(patches[0].join(' ')).not.toContain(args.envLocal.BETTER_AUTH_SECRET);
  });

  it('reads the versions after both Secrets are applied, before the patch', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));
    const secretApplySeqs = stdinCalls
      .filter((c) => /kind: Secret/.test(c.data) || /"kind":\s*"Secret"/.test(c.data))
      .map((c) => c.seq);
    expect(secretApplySeqs.length).toBeGreaterThanOrEqual(2);
    const reads = rvReads();
    expect(reads.map((a) => a[a.indexOf('secret') + 1])).toEqual([
      'vibecarbon-app-secrets',
      'vibecarbon-infra-secrets',
    ]);
    const firstRead = cmdCalls.indexOf(reads[0]);
    expect(firstRead).toBeGreaterThan(Math.max(...secretApplySeqs));
    expect(firstRead).toBeLessThan(cmdCalls.indexOf(appPatches()[0]));
  });

  it('a bumped Secret version changes the annotation', async () => {
    const { applyK3sManifests } = await k3sPromise;
    secretVersionOut['vibecarbon-infra-secrets'] = '9999';
    await applyK3sManifests(baseArgs(makeProjectDir()));
    const p = appPatches()[0];
    const body = JSON.parse(String(p[p.indexOf('-p') + 1]));
    expect(body.spec.template.metadata.annotations['vibecarbon.dev/app-secrets-sha']).toBe(
      'app:4101,infra:9999',
    );
  });

  it('an unreadable resourceVersion fails the deploy and never patches', async () => {
    const { applyK3sManifests } = await k3sPromise;
    secretVersionOut['vibecarbon-app-secrets'] = '';
    await expect(applyK3sManifests(baseArgs(makeProjectDir()))).rejects.toThrow(
      /resourceVersion of Secret\/vibecarbon-app-secrets/,
    );
    expect(appPatches()).toHaveLength(0);
  });
});

describe('applyK3sManifests on a cluster Flux runs (gitops)', () => {
  // A rendered k8s/base as `kubectl kustomize` prints it: the app is Flux's,
  // the db, Traefik and the claims are the CLI's (the template's strips).
  const BUILD = [
    'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: vibecarbon-config\n  namespace: vibecarbon\n',
    'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: app\n  namespace: vibecarbon\nspec:\n  template:\n    spec:\n      containers:\n        - name: app\n          image: ghcr.io/acme/proj:main\n',
    'apiVersion: apps/v1\nkind: StatefulSet\nmetadata:\n  name: db\n  namespace: vibecarbon\n',
    'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: traefik\n  namespace: vibecarbon\n',
    'apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata:\n  name: redis-data\n  namespace: vibecarbon\n',
  ].join('---\n');
  const STRIPS = [
    { kind: 'StatefulSet', name: 'db' },
    { kind: 'Deployment', name: 'traefik' },
    { kind: 'PersistentVolumeClaim', name: null },
  ];

  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    baseBuildOut = BUILD;
    deploymentCountsOut = '';
    installSpawnMock();
  });
  afterEach(() => {
    baseBuildOut = null;
    deploymentCountsOut = '';
  });

  /**
   * The stdin of the `apply -f -` that follows the base render (run on the
   * master over ssh, so its argv is the remote command).
   */
  const baseApplyInput = () => {
    const render = cmdCalls.findIndex(
      (a) => a[0] === 'kubectl' && a[1] === 'kustomize' && a.some((x) => /k8s-base/.test(x)),
    );
    return stdinCalls.find((c) => c.seq > render && /\bapply\b.*-f\b/.test(c.argv.join(' ')))?.data;
  };
  const appTemplatePatch = () =>
    cmdCalls.find(
      (a) =>
        a[0] === 'kubectl' &&
        a.includes('patch') &&
        a.includes('deployment/app') &&
        !isReplicasPatch(a),
    );

  it('applies only what Flux leaves to the CLI, delivers no image and patches in none', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests({
      ...baseArgs(makeProjectDir()),
      imageTag: null,
      gitops: { strips: STRIPS },
    });
    const input = String(baseApplyInput());
    expect(input).toContain('kind: StatefulSet\nmetadata:\n  name: db');
    expect(input).toContain('kind: Deployment\nmetadata:\n  name: traefik');
    expect(input).toContain('kind: PersistentVolumeClaim');
    // Flux's objects, the app among them, are left to Flux.
    expect(input).not.toContain('name: app\n');
    expect(input).not.toContain('vibecarbon-config');
    expect(input).not.toContain('ghcr.io/acme/proj');
    expect(deliverImage).not.toHaveBeenCalled();
    // The app patch carries the Secret versions only, under the manager Flux
    // leaves alone, so a changed Secret still rolls the app and Flux keeps it.
    const patch = appTemplatePatch();
    expect(patch).toBeDefined();
    expect(patch).toContain('--field-manager=flux-client-side-apply');
    const body = JSON.parse(String(patch?.[(patch?.indexOf('-p') ?? -2) + 1]));
    expect(Object.keys(body.spec.template)).toEqual(['metadata']);
    expect(Object.keys(body.spec.template.metadata.annotations)).toHaveLength(1);
    expect(JSON.stringify(body)).not.toMatch(/image/);
    // Nothing writes the app's image any other way.
    expect(
      cmdCalls.some(
        (a) =>
          a[0] === 'kubectl' &&
          a.includes('set') &&
          a.includes('image') &&
          a.some((x) => /deployment\/app/.test(x)),
      ),
    ).toBe(false);
  });

  it('a cluster without Flux applies the whole base and patches the delivered image in', async () => {
    const { applyK3sManifests } = await k3sPromise;
    const args = baseArgs(makeProjectDir());
    await applyK3sManifests(args);
    expect(baseApplyInput()).toBe(BUILD);
    expect(deliverImage).toHaveBeenCalledTimes(1);
    const patch = appTemplatePatch();
    const body = JSON.parse(String(patch?.[(patch?.indexOf('-p') ?? -2) + 1]));
    expect(body.spec.template.spec.containers[0].image).toBe(args.imageTag);
  });

  it('either way the serving cluster raises the app to its floor, under the manager Flux leaves alone', async () => {
    const { applyK3sManifests } = await k3sPromise;
    deploymentCountsOut = 'app=1\ndb-proxy=1\n';
    await applyK3sManifests({
      ...baseArgs(makeProjectDir()),
      imageTag: null,
      gitops: { strips: STRIPS },
    });
    expect(cmdCalls).toContainEqual([
      'kubectl',
      ...replicasPatchArgv({ name: 'app', replicas: 2 }),
    ]);
    // An HPA's higher count is never lowered.
    cmdCalls = [];
    deploymentCountsOut = 'app=6\n';
    await applyK3sManifests({
      ...baseArgs(makeProjectDir()),
      imageTag: null,
      gitops: { strips: STRIPS },
    });
    expect(cmdCalls.some(isReplicasPatch)).toBe(false);
  });

  it('a standby Flux runs is held at zero by the same patch', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests({
      ...baseArgs(makeProjectDir()),
      role: 'standby',
      imageTag: null,
      gitops: { strips: STRIPS },
    });
    expect(cmdCalls).toContainEqual([
      'kubectl',
      ...replicasPatchArgv({ name: 'app', replicas: 0 }),
    ]);
  });
});

describe('applyK3sManifests records the wal-g role intent before the db exists', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    installSpawnMock();
  });

  /** applyK3sManifests under `role`; every kubectl call with its piped stdin, in order. */
  async function runApply({ role }: { role: 'primary' | 'standby' }) {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests({ ...baseArgs(makeProjectDir()), role });
    return cmdCalls.map((argv, seq) => ({
      argv,
      input: stdinCalls.find((c) => c.seq === seq)?.data,
    }));
  }

  it('applies the db role ConfigMap, with the deploy role, BEFORE apply of base', async () => {
    const calls = await runApply({ role: 'standby' });
    const cm = calls.findIndex((c) => c.input?.includes('name: vibecarbon-db-role'));
    const base = calls.findIndex(
      (c) => c.argv[1] === 'kustomize' && c.argv.some((a: string) => /k8s-base|\/base$/.test(a)),
    );
    expect(cm).toBeGreaterThanOrEqual(0);
    expect(cm).toBeLessThan(base);
    expect(calls[cm].input).toContain('VC_WALG_ROLE_INTENT: standby');
  });

  it('a single-cluster deploy (no role) records primary', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));
    const cm = stdinCalls.find((c) => c.data.includes('name: vibecarbon-db-role'));
    expect(cm?.data).toContain('VC_WALG_ROLE_INTENT: primary');
  });
});

describe('perf markers attribute every step of the apply', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    perfNames.length = 0;
    installSpawnMock();
  });

  const at = (name: string) => perfNames.indexOf(`deploy.k3s.${name}`);

  it('the CSI, autoscaler, CRD, secret and db-preflight steps each open one span, in order', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));

    for (const name of [
      'csiSidecars',
      'clusterAutoscaler.apply',
      'certManager.resources',
      'traefikCrds',
      'secrets',
      'db.preflight',
    ]) {
      expect(
        perfNames.filter((n) => n === `deploy.k3s.${name}`),
        name,
      ).toHaveLength(1);
    }
    // The CSI re-pin starts the apply, before the cert-manager chain.
    expect(at('csiSidecars')).toBeLessThan(at('certManager.install'));
    // ClusterIssuers, then the Traefik CRDs, then the Secrets, then the db
    // preflight, all before the base apply.
    expect(at('certManager.admission')).toBeLessThan(at('certManager.resources'));
    expect(at('certManager.resources')).toBeLessThan(at('traefikCrds'));
    expect(at('traefikCrds')).toBeLessThan(at('secrets'));
    expect(at('secrets')).toBeLessThan(at('db.preflight'));
    expect(at('db.preflight')).toBeLessThan(at('applyBase'));
    // The probe deployK3s already ran is gone from here.
    expect(at('controlPlane.serving')).toBe(-1);
  });
});

/**
 * Step 10 force-restarts Traefik (the April 2026 kube-router race), and
 * Traefik serves the HTTP-01 token for the Certificate the base apply created
 * in step 5. A restart under a live challenge closes port 80 while Let's
 * Encrypt may be validating, and the order fails (hetzner k8s-ha, CI run
 * 42426102569, showed nothing stopping it). The restart waits, bounded,
 * until no Challenge of a deploy-owned Certificate is live; a pilot standby,
 * which has no ACME challenge, does not wait at all.
 */
describe('applyK3sManifests never restarts Traefik under a live ACME challenge', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    cmdCalls = [];
    stdinCalls = [];
    deliverGate = null;
    deliverError = null;
    challengeReads = [];
    challengeWait.budgetMs = 60_000;
    installSpawnMock();
  });
  afterEach(() => {
    challengeReads = [];
    challengeWait.budgetMs = 60_000;
  });

  const isChallengeRead = (a: string[]) =>
    a[0] === 'kubectl' && a.some((x) => x === 'challenges.acme.cert-manager.io');
  const isTraefikDelete = (a: string[]) =>
    a[0] === 'kubectl' && a.includes('delete') && a.includes('app=vibecarbon-traefik');
  const liveChallenge = JSON.stringify({
    items: [
      {
        kind: 'Challenge',
        metadata: {
          name: 'vibecarbon-tls-1-1-2',
          namespace: DEPLOY_OWNED_CERTIFICATES[0].split('/')[0],
          ownerReferences: [{ kind: 'Order', name: 'vibecarbon-tls-1-1' }],
        },
        spec: { dnsName: 'app.example.test', type: 'HTTP-01' },
        status: { state: 'pending', processing: true, presented: true },
      },
    ],
  });

  it('the restart begins only after a read that found no live challenge', async () => {
    const { applyK3sManifests } = await k3sPromise;
    // Live on the first two reads, gone (the Order went valid) on the third.
    challengeReads = [liveChallenge, liveChallenge, NO_CHALLENGES];
    await applyK3sManifests(baseArgs(makeProjectDir()));

    const reads = cmdCalls.map((a, i) => (isChallengeRead(a) ? i : -1)).filter((i) => i >= 0);
    const del = cmdCalls.findIndex(isTraefikDelete);
    expect(reads).toHaveLength(3);
    expect(del).toBeGreaterThan(reads[2]);
    // Nothing restarted Traefik while the first two reads saw it live.
    expect(cmdCalls.slice(0, reads[2]).some(isTraefikDelete)).toBe(false);
    // One cluster-wide read per poll, filtered to the deploy-owned namespace.
    expect(cmdCalls[reads[0]]).toEqual([
      'kubectl',
      'get',
      'challenges.acme.cert-manager.io',
      '--all-namespaces',
      '-o',
      'json',
    ]);
  });

  it('with no challenge (warm deploy, issuance done) it costs one read', async () => {
    const { applyK3sManifests } = await k3sPromise;
    await applyK3sManifests(baseArgs(makeProjectDir()));
    const reads = cmdCalls.filter(isChallengeRead);
    expect(reads).toHaveLength(1);
    expect(cmdCalls.findIndex(isTraefikDelete)).toBeGreaterThan(
      cmdCalls.findIndex(isChallengeRead),
    );
  });

  it('past its bound the restart still runs (the kube-router race outranks a repairable order)', async () => {
    const { applyK3sManifests } = await k3sPromise;
    challengeWait.budgetMs = 30;
    challengeReads = [liveChallenge];
    await applyK3sManifests(baseArgs(makeProjectDir()));
    expect(cmdCalls.filter(isChallengeRead).length).toBeGreaterThan(1);
    expect(cmdCalls.some(isTraefikDelete)).toBe(true);
  });

  it('the pilot standby restarts without reading challenges (self-signed issuer)', async () => {
    const { applyK3sManifests } = await k3sPromise;
    challengeReads = [liveChallenge];
    await applyK3sManifests({ ...baseArgs(makeProjectDir()), role: 'standby' });
    expect(cmdCalls.some(isChallengeRead)).toBe(false);
    expect(cmdCalls.some(isTraefikDelete)).toBe(true);
  });

  it('the k8s-ha primary waits like a single cluster', async () => {
    const { applyK3sManifests } = await k3sPromise;
    challengeReads = [liveChallenge, NO_CHALLENGES];
    await applyK3sManifests({ ...baseArgs(makeProjectDir()), role: 'primary' });
    const reads = cmdCalls.map((a, i) => (isChallengeRead(a) ? i : -1)).filter((i) => i >= 0);
    expect(reads).toHaveLength(2);
    expect(cmdCalls.findIndex(isTraefikDelete)).toBeGreaterThan(reads[1]);
  });
});
