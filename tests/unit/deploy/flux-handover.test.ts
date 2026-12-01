/**
 * handOverCluster runs the Flux steps in order, each against the
 * environment's own kubeconfig. The steps themselves are flux-bootstrap.js's,
 * flux-deploy-key.js's and ghcr-pull-secret.js's, pinned in their own tests;
 * here they are fakes, except the app image check (assertAppImageBuilt),
 * which runs for real against a fake GitHub (gh, for the vibecarbon/deploy
 * branch) and a fake ghcr.io.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type FakeHandoverCluster,
  handoverKubectl,
  oldHandoverCluster,
  readyHandoverCluster,
} from '../../_shared/flux-handover-cluster.js';

const steps = vi.hoisted(() => [] as Array<{ step: string; o: Record<string, unknown> }>);
/**
 * ghcr's answer to the HEAD of the manifest the vibecarbon/deploy branch
 * pins, and whether GitHub has that branch.
 */
const ghcr = vi.hoisted(() => ({ manifest: 200, branch: true }));
const DIGEST = `sha256:${'d1'.repeat(32)}`;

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

// GitHub, through gh: the branch head, then its commit's trailers.
vi.mock('../../../src/lib/command.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  runCommandAsync: vi.fn(async (argv: string[]) => {
    if (argv[2]?.endsWith('/git/ref/heads/vibecarbon/deploy')) {
      steps.push({ step: 'branch read', o: {} });
      if (!ghcr.branch) {
        throw Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' });
      }
      return `${'b'.repeat(40)}\n`;
    }
    if (argv[2]?.includes('/git/commits/')) {
      return `deploy\n\nVibecarbon-Source: ${'a'.repeat(40)}\nVibecarbon-Image: ghcr.io/acme/shop@${`sha256:${'d1'.repeat(32)}`}\n`;
    }
    throw new Error(`unexpected command ${argv.join(' ')}`);
  }),
}));

// ghcr.io: an anonymous pull token, then the manifest's answer.
vi.mock('../../../src/lib/fetch-retry.js', () => ({
  fetchWithRetry: vi.fn(async (url: string, init: { method?: string } = {}) => {
    if (url.startsWith('https://ghcr.io/token?')) {
      return new Response(JSON.stringify({ token: 'anon-bearer' }), { status: 200 });
    }
    if (
      url === `https://ghcr.io/v2/acme/shop/manifests/sha256:${'d1'.repeat(32)}` &&
      init.method === 'HEAD'
    ) {
      steps.push({ step: 'image check', o: { url } });
      return new Response(null, { status: ghcr.manifest });
    }
    throw new Error(`unexpected fetch ${url}`);
  }),
}));

const { handOverCluster } = await import('../../../src/lib/deploy/k8s/flux-handover.js');

const kubeconfigPath = '/project/.vibecarbon/kubeconfig-prod-standby';
const ghcrPull = { mode: 'public' as const };
/** The cluster the handover reads first (readFluxHandoverBlockers), and its reads. */
let live: FakeHandoverCluster = readyHandoverCluster();
const reads: Array<{ argv: string[]; env?: NodeJS.ProcessEnv }> = [];
const handOver = () =>
  handOverCluster({
    projectDir: '/project',
    envName: 'prod-standby',
    kubeconfigPath,
    owner: 'acme',
    repo: 'shop',
    ghcrPull,
    domain: 'shop.example.com',
    kubectl: async (argv: string[], o: { env?: NodeJS.ProcessEnv } = {}) => {
      reads.push({ argv, env: o.env });
      return handoverKubectl(live)(argv);
    },
  });

beforeEach(() => {
  steps.length = 0;
  reads.length = 0;
  ghcr.manifest = 200;
  ghcr.branch = true;
  live = readyHandoverCluster();
});

describe('handOverCluster on a cluster an older vibecarbon deployed last', () => {
  it('refuses before anything is installed or any key made, naming the deploy to run', async () => {
    live = oldHandoverCluster();
    const err = await handOver().then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe(
      'prod-standby was last deployed by an older vibecarbon: its app reads its address from the ' +
        'shared vibecarbon-config config map, not the app secret; kubectl owns the pod count of ' +
        'app (0) and n8n (0), which flux would remove. handed to flux like this, the app would ' +
        'start on the wrong address or with the wrong number of pods. deploy once with this ' +
        "version first, so flux finds the app's address and pod counts where it leaves them: " +
        'vibecarbon deploy prod',
    );
    // Only the read: no Flux, no key, no Secret, no root.
    expect(steps).toEqual([]);
    expect(reads.map((r) => r.env?.KUBECONFIG)).toEqual([kubeconfigPath]);
  });

  it('an app reading the secret that still holds the old address is refused too', async () => {
    live = { ...readyHandoverCluster(), siteUrl: 'http://localhost:5173' };
    await expect(handOver()).rejects.toThrow(
      'prod-standby was last deployed by an older vibecarbon: its app secret has ' +
        "http://localhost:5173 as the app's address, not https://shop.example.com.",
    );
    expect(steps).toEqual([]);
  });

  it('a cluster with no app yet is told to deploy first', async () => {
    live = { deployments: null, siteUrl: null };
    await expect(handOver()).rejects.toThrow(
      'prod-standby has no app on it yet, so there is nothing for flux to take over. deploy it ' +
        'first: vibecarbon deploy prod',
    );
    expect(steps).toEqual([]);
  });

  it('one this version deployed is handed over, after reading its deployments and app secret', async () => {
    await handOver();
    expect(reads).toHaveLength(2);
    expect(steps[0].step).toBe('install');
  });
});

describe('handOverCluster', () => {
  it('hands over in order: install, deploy key, pull secret, image check, root, sync', async () => {
    await handOver();
    // The key after the install, which makes the flux-system namespace its
    // Secret goes in; the key and the pull Secret before the root, so the
    // first fetch already has the key and the first app pull the Secret.
    // The image Flux rolls to is checked after the Secret and before the
    // root, so the app is never rolled to an image that is not built.
    expect(steps.map((s) => s.step)).toEqual([
      'install',
      'deploy key',
      'pull secret',
      'branch read',
      'image check',
      'root',
      'sync',
    ]);
    for (const { step, o } of steps.filter(
      (s) => s.step !== 'image check' && s.step !== 'branch read',
    )) {
      expect((o.env as NodeJS.ProcessEnv).KUBECONFIG, step).toBe(kubeconfigPath);
    }
    // The key is this cluster's own, named for it, on the project's repo.
    expect(steps[1].o).toMatchObject({ owner: 'acme', repo: 'shop', envName: 'prod-standby' });
    // The pull credential configure cicd resolved once, public included:
    // that call writes nothing (ghcr-pull-secret.test.ts).
    expect(steps[2].o.pull).toBe(ghcrPull);
    expect(steps[5].o.projectDir).toBe('/project');
    // The sync names the cluster and its kubeconfig in what it prints.
    expect(steps[6].o).toMatchObject({ envName: 'prod-standby', kubeconfigPath });
  });

  it('an app image not built yet refuses after the pull Secret, before the root and the sync', async () => {
    ghcr.manifest = 404;
    const err = await handOver().then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe(
      `the image vibecarbon/deploy pins, ghcr.io/acme/shop@${DIGEST}, is not in ghcr.io, so ` +
        'flux would roll the app to an image that does not exist. push to main, wait for its ' +
        'build to go green in the actions tab, then run this again: vibecarbon configure cicd prod',
    );
    // The Secret is in place, so the rerun finds the token and asks nothing;
    // the root never went on, so Flux never rolls the app to a missing image.
    expect(steps.map((s) => s.step)).toEqual([
      'install',
      'deploy key',
      'pull secret',
      'branch read',
      'image check',
    ]);
  });

  it('no vibecarbon/deploy branch yet stops before the root: push to main, wait, rerun', async () => {
    ghcr.branch = false;
    const err = await handOver().then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/^acme\/shop has no vibecarbon\/deploy branch yet/);
    expect(err?.message).toMatch(
      /on a first run this is expected: .* wait for the build to go green in the actions tab, then run this again: vibecarbon configure cicd prod$/,
    );
    // Nothing asked ghcr, and the root never went on: Flux has no branch to follow.
    expect(steps.map((s) => s.step)).toEqual([
      'install',
      'deploy key',
      'pull secret',
      'branch read',
    ]);
  });

  it('ghcr down says to try again, and nothing past the check runs', async () => {
    ghcr.manifest = 503;
    await expect(handOver()).rejects.toThrow(/try again in a minute/);
    expect(steps.map((s) => s.step)).not.toContain('root');
  });
});
