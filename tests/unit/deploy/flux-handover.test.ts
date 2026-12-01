/**
 * handOverCluster runs the Flux writes in order, each against the
 * environment's own kubeconfig. The steps themselves are flux-bootstrap.js's,
 * flux-deploy-key.js's and ghcr-pull-secret.js's, pinned in their own tests;
 * here they are fakes. It checks nothing: every check that can refuse a
 * handover (assertReadyForFlux, here against a fake cluster, the branch and
 * the image) runs for every side before the first one is handed over
 * (deployK8sGitOps, gitops-refusal-writes-nothing.test.ts), so it asks
 * GitHub and ghcr nothing.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  countsOf,
  deployWithThisVersion,
  type FakeHandoverCluster,
  fluxAppliesTheBranch,
  handoverKubectl,
  oldFluxHandoverCluster,
  oldHandoverCluster,
  readyHandoverCluster,
} from '../../_shared/flux-handover-cluster.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const steps = vi.hoisted(() => [] as Array<{ step: string; o: Record<string, unknown> }>);
/** What Flux's first apply does to the cluster the test hands over. */
const sync = vi.hoisted(() => ({ applies: (): void => {} }));
/** Every gh and ghcr call: the handover makes none. */
const asked = vi.hoisted(() => [] as string[]);

vi.mock('../../../src/lib/deploy/k8s/flux-bootstrap.js', () => ({
  installFluxIfAbsent: vi.fn(async (o: Record<string, unknown>) => {
    steps.push({ step: 'install', o });
    return 'installed';
  }),
  applyFluxRoot: vi.fn(async (o: Record<string, unknown>) => {
    steps.push({ step: 'root', o });
  }),
  awaitFluxReconcile: vi.fn(async (o: Record<string, unknown>) => {
    steps.push({ step: 'sync', o });
    sync.applies();
  }),
}));

vi.mock('../../../src/lib/deploy/k8s/flux-deploy-key.js', () => ({
  rotateFluxDeployKey: vi.fn(async (o: Record<string, unknown>) => {
    steps.push({ step: 'deploy key', o });
    return { keyId: 42, removed: [] };
  }),
}));

vi.mock('../../../src/lib/deploy/k8s/ghcr-pull-secret.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  ensureGhcrPullSecretOn: vi.fn(async (o: Record<string, unknown>) => {
    steps.push({ step: 'pull secret', o });
    return 'public';
  }),
}));

// GitHub and ghcr.io, recorded: neither is asked anything here.
vi.mock('../../../src/lib/command.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  runCommandAsync: vi.fn(async (argv: string[]) => {
    asked.push(argv.join(' '));
    throw new Error(`unexpected command ${argv.join(' ')}`);
  }),
}));
vi.mock('../../../src/lib/fetch-retry.js', () => ({
  fetchWithRetry: vi.fn(async (url: string) => {
    asked.push(url);
    throw new Error(`unexpected fetch ${url}`);
  }),
}));

const { assertReadyForFlux, handOverCluster } = await import(
  '../../../src/lib/deploy/k8s/flux-handover.js'
);

const kubeconfigPath = '/project/.vibecarbon/kubeconfig-prod-standby';
const ghcrPull = { mode: 'public' as const };
/** The cluster the handover reads first (readFluxHandoverBlockers), and its reads. */
let live: FakeHandoverCluster = readyHandoverCluster();
const reads: Array<{ argv: string[]; env?: NodeJS.ProcessEnv }> = [];
/** A project with the redis and n8n add-ons in k8s/base. */
const projectDir = createTempDir('vc-flux-handover-');
for (const addon of ['redis', 'n8n']) {
  mkdirSync(join(projectDir, 'k8s', 'base', addon), { recursive: true });
  writeFileSync(join(projectDir, 'k8s', 'base', addon, 'kustomization.yaml'), 'resources: []\n');
}
const handOver = (role?: 'primary' | 'standby') =>
  handOverCluster({
    projectDir,
    envName: 'prod-standby',
    kubeconfigPath,
    owner: 'acme',
    repo: 'shop',
    ghcrPull,
    ...(role && { role }),
    kubectl: async (argv: string[], o: { env?: NodeJS.ProcessEnv } = {}) => {
      reads.push({ argv, env: o.env });
      if (argv.includes('patch')) steps.push({ step: 'count', o: { argv } });
      return handoverKubectl(live)(argv);
    },
  });

/** The readiness read deployK8sGitOps makes of each side before any handover. */
const ready = () =>
  assertReadyForFlux({
    envName: 'prod-standby',
    kubeconfigPath,
    domain: 'shop.example.com',
    kubectl: async (argv: string[], o: { env?: NodeJS.ProcessEnv } = {}) => {
      reads.push({ argv, env: o.env });
      return handoverKubectl(live)(argv);
    },
  });

beforeEach(() => {
  steps.length = 0;
  reads.length = 0;
  asked.length = 0;
  live = readyHandoverCluster();
  sync.applies = () => fluxAppliesTheBranch(live);
});

describe('assertReadyForFlux on a cluster whose app secret a deploy with this version has not written', () => {
  const refusal =
    "prod-standby is not ready for flux: its app secret has http://localhost:5173 as the app's " +
    'address, not https://shop.example.com. the app flux runs reads its address from that ' +
    'secret, and a deploy with this version is what writes it there, so handed over now the ' +
    'app would start on the wrong address. deploy once with this version, then run configure ' +
    'cicd again: vibecarbon deploy prod';

  it('refuses with a read alone, naming the deploy to run', async () => {
    live = oldHandoverCluster();
    const err = await ready().then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe(refusal);
    // Only the read: no Flux, no key, no Secret, no root, nothing asked of GitHub.
    expect(steps).toEqual([]);
    expect(asked).toEqual([]);
    expect(reads.map((r) => r.env?.KUBECONFIG)).toEqual([kubeconfigPath]);
  });

  it('one an older configure cicd handed to flux following main is refused the same way', async () => {
    live = oldFluxHandoverCluster();
    await expect(ready()).rejects.toThrow(refusal);
    expect(steps).toEqual([]);
  });

  it('a cluster never deployed has no secret, and is told to deploy too', async () => {
    live = { deployments: [], siteUrl: null };
    await expect(ready()).rejects.toThrow(
      'prod-standby is not ready for flux: its app secret has no app address, not ' +
        'https://shop.example.com.',
    );
    expect(steps).toEqual([]);
  });

  it('a cluster this version deployed passes', async () => {
    await expect(ready()).resolves.toBeUndefined();
    expect(steps).toEqual([]);
  });
});

describe('handOverCluster puts the counts back after flux first applies the branch', () => {
  // The branch's base declares no count, so Flux's first apply takes every
  // count its own manager or kubectl owned back to 1 (fluxAppliesTheBranch).

  it('a cluster an older configure cicd handed to flux: one deploy, then a standby ends at zero, as the cli', async () => {
    live = oldFluxHandoverCluster();
    deployWithThisVersion(live);
    await handOver('standby');
    expect(countsOf(live)).toEqual([
      'app=0@flux-client-side-apply',
      'redis=0@flux-client-side-apply',
      'n8n=0@flux-client-side-apply',
      // Stripped from Flux's build: the cli's, untouched.
      'traefik=2@kubectl-client-side-apply',
    ]);
    // After the sync, never before: Flux's apply is what reset them.
    const at = steps.map((x) => x.step);
    expect(at.indexOf('count')).toBeGreaterThan(at.indexOf('sync'));
    // Flux leaves every one from now on.
    fluxAppliesTheBranch(live);
    expect(countsOf(live).slice(0, 3)).toEqual([
      'app=0@flux-client-side-apply',
      'redis=0@flux-client-side-apply',
      'n8n=0@flux-client-side-apply',
    ]);
  });

  it('the same cluster serving: the app back at its floor, an add-on left at its one pod', async () => {
    live = oldFluxHandoverCluster();
    deployWithThisVersion(live);
    await handOver('primary');
    expect(countsOf(live)).toEqual([
      'app=2@flux-client-side-apply',
      'redis=1@default',
      'n8n=1@default',
      'traefik=2@kubectl-client-side-apply',
    ]);
    fluxAppliesTheBranch(live);
    expect(countsOf(live)[0]).toBe('app=2@flux-client-side-apply');
  });

  it('a cluster this version deployed keeps its counts, and the step writes nothing', async () => {
    const count = (c: FakeHandoverCluster) => countsOf(c).map((x) => x.split('@')[0]);
    await handOver('primary');
    // redis at 1 goes from kubectl's to the default's, the same count.
    expect(count(live)).toEqual(count(readyHandoverCluster()));
    expect(steps.map((x) => x.step)).not.toContain('count');
  });

  it('a role left out is the serving one: nothing is zeroed', async () => {
    live = oldFluxHandoverCluster();
    deployWithThisVersion(live);
    await handOver();
    expect(countsOf(live)[0]).toBe('app=2@flux-client-side-apply');
  });
});

describe('handOverCluster', () => {
  it('hands over in order: install, deploy key, pull secret, root, sync, asking github and ghcr nothing', async () => {
    await handOver();
    // The key after the install, which makes the flux-system namespace its
    // Secret goes in; the key and the pull Secret before the root, so the
    // first fetch already has the key and the first app pull the Secret.
    expect(steps.map((s) => s.step)).toEqual([
      'install',
      'deploy key',
      'pull secret',
      'root',
      'sync',
    ]);
    for (const { step, o } of steps) {
      expect((o.env as NodeJS.ProcessEnv).KUBECONFIG, step).toBe(kubeconfigPath);
    }
    // The key is this cluster's own, named for it, on the project's repo.
    expect(steps[1].o).toMatchObject({ owner: 'acme', repo: 'shop', envName: 'prod-standby' });
    // The pull credential deployK8sGitOps resolved once, public included:
    // that call writes nothing (ghcr-pull-secret.test.ts).
    expect(steps[2].o.pull).toBe(ghcrPull);
    expect(steps[3].o.projectDir).toBe(projectDir);
    // The sync names the cluster and its kubeconfig in what it prints.
    expect(steps[4].o).toMatchObject({ envName: 'prod-standby', kubeconfigPath });
    // The branch and the image were checked before any side was handed over.
    expect(asked).toEqual([]);
  });

  it('a step that fails stops the handover there', async () => {
    const { applyFluxRoot } = await import('../../../src/lib/deploy/k8s/flux-bootstrap.js');
    vi.mocked(applyFluxRoot).mockRejectedValueOnce(new Error('the root was refused'));
    await expect(handOver()).rejects.toThrow('the root was refused');
    expect(steps.map((s) => s.step)).toEqual(['install', 'deploy key', 'pull secret']);
  });
});
