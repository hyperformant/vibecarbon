/**
 * handOverCluster runs the Flux steps in order, each against the
 * environment's own kubeconfig. The steps themselves are flux-bootstrap.js's,
 * flux-deploy-key.js's and ghcr-pull-secret.js's, pinned in their own tests;
 * here they are fakes, except the app image check (assertAppImageBuilt),
 * which runs for real against a fake GitHub (gh, for the vibecarbon/deploy
 * branch) and a fake ghcr.io.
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
/** The commit the caller's push left on origin's main. */
const PUSHED = 'a'.repeat(40);
/**
 * ghcr's answer to the HEAD of the manifest the vibecarbon/deploy branch
 * pins, whether GitHub has that branch, the main commit it was built from,
 * and GitHub's compare of that source against PUSHED.
 */
const ghcr = vi.hoisted(() => ({
  manifest: 200,
  branch: true,
  source: 'a'.repeat(40),
  compare: 'identical',
}));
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

// GitHub, through gh: the branch head, then its commit's trailers, then
// (unless the source is PUSHED itself) the compare of the two.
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
      return `deploy\n\nVibecarbon-Source: ${ghcr.source}\nVibecarbon-Image: ghcr.io/acme/shop@${`sha256:${'d1'.repeat(32)}`}\n`;
    }
    if (argv[2]?.startsWith(`repos/acme/shop/compare/${'a'.repeat(40)}...${ghcr.source}`)) {
      steps.push({ step: 'source check', o: {} });
      return `${ghcr.compare}\n`;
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
    pushed: PUSHED,
    domain: 'shop.example.com',
    ...(role && { role }),
    kubectl: async (argv: string[], o: { env?: NodeJS.ProcessEnv } = {}) => {
      reads.push({ argv, env: o.env });
      if (argv.includes('patch')) steps.push({ step: 'count', o: { argv } });
      return handoverKubectl(live)(argv);
    },
  });

beforeEach(() => {
  steps.length = 0;
  reads.length = 0;
  ghcr.manifest = 200;
  ghcr.branch = true;
  ghcr.source = PUSHED;
  ghcr.compare = 'identical';
  live = readyHandoverCluster();
  sync.applies = () => fluxAppliesTheBranch(live);
});

describe('handOverCluster on a cluster whose app secret a deploy with this version has not written', () => {
  const refusal =
    "prod-standby is not ready for flux: its app secret has http://localhost:5173 as the app's " +
    'address, not https://shop.example.com. the app flux runs reads its address from that ' +
    'secret, and a deploy with this version is what writes it there, so handed over now the ' +
    'app would start on the wrong address. deploy once with this version, then run configure ' +
    'cicd again: vibecarbon deploy prod';

  it('refuses before anything is installed or any key made, naming the deploy to run', async () => {
    live = oldHandoverCluster();
    const err = await handOver().then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe(refusal);
    // Only the read: no Flux, no key, no Secret, no root.
    expect(steps).toEqual([]);
    expect(reads.map((r) => r.env?.KUBECONFIG)).toEqual([kubeconfigPath]);
  });

  it('one an older configure cicd handed to flux following main is refused the same way', async () => {
    live = oldFluxHandoverCluster();
    await expect(handOver()).rejects.toThrow(refusal);
    expect(steps).toEqual([]);
  });

  it('a cluster never deployed has no secret, and is told to deploy too', async () => {
    live = { deployments: [], siteUrl: null };
    await expect(handOver()).rejects.toThrow(
      'prod-standby is not ready for flux: its app secret has no app address, not ' +
        'https://shop.example.com.',
    );
    expect(steps).toEqual([]);
  });
});

describe("handOverCluster gives flux only a branch built from this run's push or a later one", () => {
  // configure cicd pushed the upgraded k8s/ to main as PUSHED, seconds ago.
  // A branch an earlier build made (the workflow pushed alone, say, as the
  // stage 1 hint has it) carries main's older k8s/: the app reading
  // SITE_URL from the ConfigMap, and `replicas: 2` on a standby.

  it('one built before the push stops before the root: flux keeps what it had, counts untouched', async () => {
    live = oldFluxHandoverCluster();
    deployWithThisVersion(live);
    const before = countsOf(live);
    ghcr.source = 'c'.repeat(40);
    ghcr.compare = 'behind';
    await expect(handOver('standby')).rejects.toThrow(
      'the vibecarbon/deploy branch was built from ccccccc, not from aaaaaaa (the commit this ' +
        'run pushed to main, with your k8s/) or a commit after it.',
    );
    expect(steps.map((x) => x.step)).toEqual([
      'install',
      'deploy key',
      'pull secret',
      'branch read',
      'source check',
    ]);
    expect(countsOf(live)).toEqual(before);
  });

  it('one built from the push itself hands over, asking github nothing more', async () => {
    await handOver();
    const at = steps.map((x) => x.step);
    expect(at).not.toContain('source check');
    expect(at).toContain('root');
  });

  it('one built from a newer push hands over too', async () => {
    ghcr.source = 'e'.repeat(40);
    ghcr.compare = 'ahead';
    await handOver();
    const at = steps.map((x) => x.step);
    expect(at.slice(3, 7)).toEqual(['branch read', 'source check', 'image check', 'root']);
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
    expect(steps[5].o.projectDir).toBe(projectDir);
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
