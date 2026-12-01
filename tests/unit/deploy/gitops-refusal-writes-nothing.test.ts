/**
 * A refused `configure cicd` changes nothing on any cluster, and nothing at
 * GitHub once the lock on vibecarbon/deploy is in place.
 *
 * Proof run 2 (2026-12-01) on a k8s-ha pair: each refused run rotated the
 * write key and the first side's Flux read key (re-keying its flux-system
 * Secret), then stopped before the second side, saying "e4-primary was not
 * handed to flux" while Flux already ran there from an earlier handover.
 * deployK8sGitOps now runs every check that can refuse it (each cluster's
 * app address, the branch, its source, the image) for every side before the
 * first write, and a refusal starts with what each cluster holds.
 *
 * Runs deployK8sGitOps and the real handOverCluster against a real git repo
 * with a local bare origin, a fake GitHub (gh, for the branch) and ghcr.io,
 * and two fake clusters; the writes (the lock, the push, each Flux install,
 * read key, pull Secret, root, sync and count) are recorded in order with the
 * reads.
 */
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gitSafeEnv } from '../../../src/lib/command.js';
import {
  type FakeHandoverCluster,
  handoverKubectl,
  oldHandoverCluster,
  readyHandoverCluster,
} from '../../_shared/flux-handover-cluster.js';
import { createdK8sProject, withGitOrigin } from '../../_shared/gitops-project.js';

/** Every read and write, in order: `read: ...` or `write: ...`. */
const h = vi.hoisted(() => ({
  events: [] as string[],
  /** Each cluster by its kubeconfig's name, and whether Flux runs it. */
  clusters: {} as Record<string, { live: FakeHandoverCluster; flux: boolean }>,
  github: {
    branch: true,
    source: 'c'.repeat(40),
    /** GitHub's compare of the branch's source against main's commit. */
    compare: 'ahead',
    manifest: 200,
    lockInPlace: true,
    /** stderr for a read of the lock GitHub can't answer, or null. */
    lockReadFails: null as string | null,
    /** stderr for a lock that stops, or null. */
    lockFails: null as string | null,
    /** What the last lock was asked to keep. */
    lockKept: [] as unknown[],
  },
}));

const DIGEST = `sha256:${'d1'.repeat(32)}`;
/** The cluster a call is for, from the KUBECONFIG it carries. */
const sideOf = (env?: NodeJS.ProcessEnv) => basename(String(env?.KUBECONFIG ?? ''));

vi.mock('@clack/prompts', async (orig) =>
  (await import('../../_shared/clack-fake.js')).quietClack(await orig(), {
    log: ['info', 'success', 'warn', 'error', 'message'],
  }),
);
vi.mock('../../../src/lib/github-environments.js', async (orig) =>
  Object.fromEntries(
    Object.keys((await orig()) as Record<string, unknown>).map((name) => [name, vi.fn()]),
  ),
);

// The clusters: the app Secret's address and the counts (flux-handover-cluster.ts),
// whether Flux runs there, and every write.
vi.mock('../../../src/lib/deploy/k8s/k3s.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  runKubectlWithRetry: async (argv: string[], { env }: { env?: NodeJS.ProcessEnv } = {}) => {
    const side = sideOf(env);
    const cluster = h.clusters[side];
    if (argv.includes('crd')) {
      h.events.push(`read: flux on ${side}`);
      return cluster.flux ? 'customresourcedefinition.apiextensions.k8s.io/kustomizations\n' : '';
    }
    if (argv.includes('kustomizations.kustomize.toolkit.fluxcd.io')) {
      return cluster.flux ? '{"spec":{}}' : '';
    }
    if (argv.includes('jsonpath={.data.SITE_URL}')) h.events.push(`read: address on ${side}`);
    if (argv.includes('patch')) h.events.push(`write: count on ${side}`);
    const out = await handoverKubectl(cluster.live)(argv);
    if (out === undefined) h.events.push(`write: kubectl ${argv.join(' ')} on ${side}`);
    return out ?? '';
  },
}));
vi.mock('../../../src/lib/deploy/k8s/flux-bootstrap.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  installFluxIfAbsent: async ({ env }: { env: NodeJS.ProcessEnv }) => {
    h.events.push(`write: flux install on ${sideOf(env)}`);
    return 'installed';
  },
  applyFluxRoot: async ({ env }: { env: NodeJS.ProcessEnv }) => {
    h.events.push(`write: flux root on ${sideOf(env)}`);
  },
  awaitFluxReconcile: async ({ env }: { env: NodeJS.ProcessEnv }) => {
    h.events.push(`write: flux sync on ${sideOf(env)}`);
    h.clusters[sideOf(env)].flux = true;
  },
}));
vi.mock('../../../src/lib/deploy/k8s/flux-deploy-key.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  rotateFluxDeployKey: async ({ env }: { env: NodeJS.ProcessEnv }) => {
    h.events.push(`write: flux read key for ${sideOf(env)}`);
    return { keyId: 42, removed: [] };
  },
}));
vi.mock('../../../src/lib/deploy/k8s/ghcr-pull-secret.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  ensureGhcrPullSecretOn: async ({ env }: { env: NodeJS.ProcessEnv }) => {
    h.events.push(`write: pull secret on ${sideOf(env)}`);
    return 'public';
  },
}));
vi.mock('../../../src/lib/deploy/ghcr-pull.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  resolveGhcrPull: async () => {
    h.events.push('read: pull credential');
    return { mode: 'public' };
  },
}));
vi.mock('../../../src/lib/deploy/k8s/deploy-branch-guard.js', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    readDeployBranchGuard: async () => {
      h.events.push('read: lock in place');
      if (h.github.lockReadFails) {
        throw Object.assign(
          new Error(`github could not say whether VIBECARBON_GITOPS is set on acme/shop (x)`),
          { code: real.GUARD_UNKNOWN },
        );
      }
      return h.github.lockInPlace
        ? { inPlace: true, store: 'environment', keyId: 5 }
        : { inPlace: false };
    },
    guardDeployBranch: async ({ keep }: { keep: unknown }) => {
      h.github.lockKept.push(keep);
      if (h.github.lockFails) throw new Error(h.github.lockFails);
      h.events.push(keep ? 'write: lock, the key kept' : 'write: lock and write key');
      h.github.lockInPlace = true;
      return {
        locked: true,
        store: 'environment',
        keyId: keep ? null : 1,
        removed: [],
        kept: !!keep,
      };
    },
  };
});
vi.mock('../../../src/lib/deploy/k8s/retired-gitops-copies.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  removeRetiredGitopsCopies: async () => {
    h.events.push('write: remove retired copies');
    return { removed: [], failed: [], kept: [] };
  },
}));
vi.mock('../../../src/lib/project-git.js', async (orig) => {
  const real = (await orig()) as Record<string, (...a: unknown[]) => unknown>;
  return {
    ...real,
    pushThroughHooks: (...args: unknown[]) => {
      h.events.push('write: push to main');
      return real.pushThroughHooks(...args);
    },
  };
});
// GitHub, through gh: the branch head, its commit's trailers, and the
// compare of its source against main's commit.
vi.mock('../../../src/lib/command.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  runCommandAsync: async (argv: string[]) => {
    const path = String(argv[2] ?? '');
    if (path.endsWith('/git/ref/heads/vibecarbon/deploy')) {
      h.events.push('read: branch');
      if (!h.github.branch) {
        throw Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' });
      }
      return `${'b'.repeat(40)}\n`;
    }
    if (path.includes('/git/commits/')) {
      return `deploy\n\nVibecarbon-Source: ${h.github.source}\nVibecarbon-Image: ghcr.io/acme/shop@${DIGEST}\n`;
    }
    if (path.includes('/compare/')) {
      h.events.push('read: branch source');
      return `${h.github.compare}\n`;
    }
    throw new Error(`unexpected command ${argv.join(' ')}`);
  },
}));
// ghcr.io: an anonymous pull token, then the pinned manifest's answer.
vi.mock('../../../src/lib/fetch-retry.js', () => ({
  fetchWithRetry: async (url: string) => {
    if (url.startsWith('https://ghcr.io/token?')) {
      return new Response(JSON.stringify({ token: 'anon-bearer' }), { status: 200 });
    }
    h.events.push('read: image');
    return new Response(null, { status: h.github.manifest });
  },
}));

const { deployK8sGitOps } = await import('../../../src/lib/deploy/k8s/gitops-deploy.js');

const SIDES = [
  { envName: 'prod-primary', role: 'primary' as const },
  { envName: 'prod-standby', role: 'standby' as const },
];

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: gitSafeEnv(), encoding: 'utf-8' }).trim();

function gitopsProject() {
  const { project, origin } = withGitOrigin(createdK8sProject());
  return { project, origin };
}

/** One run for the k8s-ha pair, its error kept, git's push lines off the terminal. */
async function run(project: string) {
  const pushLines = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await deployK8sGitOps({
      projectDir: project,
      environment: 'prod',
      projectName: 'shop',
      githubOwner: 'acme',
      githubRepo: 'shop',
      sides: SIDES.map((side) => ({ ...side, kubeconfigPath: `/kube/${side.envName}` })),
      domain: 'shop.example.com',
    });
    return null;
  } catch (err) {
    return err as Error;
  } finally {
    pushLines.mockRestore();
  }
}

const writes = () => h.events.filter((e) => e.startsWith('write: '));
const originMain = (origin: string) => {
  try {
    return git(origin, 'rev-parse', '--verify', '-q', 'refs/heads/main');
  } catch {
    return null;
  }
};

/** A pair an earlier run handed over: main has the deploy commit, Flux runs both. */
async function handedOver() {
  const made = gitopsProject();
  expect(await run(made.project)).toBeNull();
  for (const side of SIDES) expect(h.clusters[side.envName].flux).toBe(true);
  h.events.length = 0;
  return made;
}

beforeEach(() => {
  h.events.length = 0;
  h.clusters = Object.fromEntries(
    SIDES.map((side) => [side.envName, { live: readyHandoverCluster(), flux: false }]),
  );
  Object.assign(h.github, {
    branch: true,
    source: 'c'.repeat(40),
    compare: 'ahead',
    manifest: 200,
    lockInPlace: true,
    lockReadFails: null,
    lockFails: null,
    lockKept: [],
  });
});

describe('a refused k8s-ha handover writes nothing to either cluster', () => {
  it("a rerun whose branch was built before main's commit: no key, Secret or Flux write, nothing at GitHub", async () => {
    const { project, origin } = await handedOver();
    const head = originMain(origin);
    h.github.compare = 'behind';
    const err = await run(project);
    const [state, reason] = String(err?.message).split('\n');
    // Flux already runs both sides from the first run, and keeps doing so.
    expect(state).toBe(
      'nothing on either cluster changed: flux already runs prod-primary and prod-standby from ' +
        'an earlier handover and keeps following vibecarbon/deploy there.',
    );
    expect(reason).toMatch(/^the vibecarbon\/deploy branch was built from ccccccc, not from /);
    expect(reason).toMatch(/then run this again: vibecarbon configure cicd prod$/);
    expect(writes()).toEqual([]);
    expect(originMain(origin)).toBe(head);
    // Both clusters were read, then the branch, and nothing after it.
    expect(h.events).toEqual([
      'read: address on prod-primary',
      'read: flux on prod-primary',
      'read: address on prod-standby',
      'read: flux on prod-standby',
      'read: lock in place',
      'read: branch',
      'read: branch source',
    ]);
  });

  it('one side handed over earlier and one not: each is named for what it holds', async () => {
    const { project } = await handedOver();
    h.clusters['prod-standby'].flux = false;
    h.github.branch = false;
    const err = await run(project);
    expect(String(err?.message).split('\n')[0]).toBe(
      'nothing on either cluster changed: flux already runs prod-primary from an earlier ' +
        'handover and keeps following vibecarbon/deploy there, and prod-standby is not handed ' +
        'to flux yet.',
    );
    expect(writes()).toEqual([]);
  });

  it('an image ghcr does not have: nothing written, the pull credential asked for once', async () => {
    const { project } = await handedOver();
    h.github.manifest = 404;
    const err = await run(project);
    expect(String(err?.message).split('\n')[1]).toMatch(
      /^the image vibecarbon\/deploy pins, ghcr\.io\/acme\/shop@sha256:d1d1.*, is not in ghcr\.io/,
    );
    expect(writes()).toEqual([]);
    expect(h.events.filter((e) => e === 'read: pull credential')).toHaveLength(1);
  });

  it('no branch and no lock yet: the lock is set up, since the build it waits for needs the key, and no cluster is touched', async () => {
    const { project } = await handedOver();
    h.github.branch = false;
    h.github.lockInPlace = false;
    const err = await run(project);
    expect(String(err?.message).split('\n')[1]).toMatch(
      /^acme\/shop has no vibecarbon\/deploy branch yet/,
    );
    expect(writes()).toEqual(['write: lock and write key']);
  });

  it('a lock github cannot read: refused before any write, saying to run again', async () => {
    const { project } = await handedOver();
    h.github.branch = false;
    h.github.lockReadFails = 'gh: Server Error (HTTP 502)';
    const err = await run(project);
    const [state, reason] = String(err?.message).split('\n');
    expect(state).toBe(
      'nothing on either cluster changed: flux already runs prod-primary and prod-standby from ' +
        'an earlier handover and keeps following vibecarbon/deploy there.',
    );
    expect(reason).toBe(
      'github could not say whether VIBECARBON_GITOPS is set on acme/shop (x), so nothing ' +
        'changed at github either. try again in a minute: vibecarbon configure cicd prod',
    );
    expect(writes()).toEqual([]);
    expect(h.events).not.toContain('read: branch');
  });

  it('a lock that stops while a refusal sets it up keeps the refusal reason, with its own after', async () => {
    const { project } = await handedOver();
    h.github.branch = false;
    h.github.lockInPlace = false;
    h.github.lockFails = 'adding a deploy key to acme/shop needs admin rights on the repo.';
    const err = await run(project);
    const lines = String(err?.message).split('\n');
    expect(lines[1]).toMatch(/^acme\/shop has no vibecarbon\/deploy branch yet/);
    expect(lines.at(-1)).toBe(
      'the lock on vibecarbon/deploy that the build needs for that stopped too: adding a deploy ' +
        'key to acme/shop needs admin rights on the repo.',
    );
    expect(writes()).toEqual([]);
  });

  it('a run that pushes: the lock, then the push, then the branch check stops it before either cluster', async () => {
    const { project, origin } = gitopsProject();
    // A first run: no lock yet, and the build of the commit this run pushes
    // has not made the branch yet.
    h.github.lockInPlace = false;
    h.github.compare = 'behind';
    const err = await run(project);
    const [state, reason] = String(err?.message).split('\n');
    expect(state).toBe(
      'nothing on either cluster changed: prod-primary and prod-standby are not handed to flux yet.',
    );
    expect(reason).toMatch(/^the vibecarbon\/deploy branch was built from ccccccc/);
    // The branch can only be read once the push's build has run: this is
    // the one check after GitHub changed, and it is still before any cluster.
    expect(writes()).toEqual([
      'write: lock and write key',
      'write: remove retired copies',
      'write: push to main',
    ]);
    expect(originMain(origin)).toBe(git(project, 'rev-parse', 'HEAD'));
  });

  it('a side an older deploy left: refused before anything is committed, written or pushed', async () => {
    const { project, origin } = gitopsProject();
    h.clusters['prod-standby'].live = oldHandoverCluster();
    const err = await run(project);
    expect(err?.message).toMatch(/^prod-standby is not ready for flux: /);
    expect(writes()).toEqual([]);
    expect(originMain(origin)).toBeNull();
    expect(() => git(project, 'rev-parse', '--verify', '-q', 'HEAD')).toThrow();
  });
});

describe('a k8s-ha handover that passes', () => {
  it('reads every check for both sides before the first write, then hands over the primary, then the standby', async () => {
    const { project } = gitopsProject();
    expect(await run(project)).toBeNull();
    const firstWrite = h.events.findIndex((e) => e.startsWith('write: '));
    const reads = h.events.slice(0, firstWrite);
    expect(reads).toEqual([
      'read: address on prod-primary',
      'read: flux on prod-primary',
      'read: address on prod-standby',
      'read: flux on prod-standby',
      'read: lock in place',
      'read: pull credential',
    ]);
    const primary = (step: string) => h.events.indexOf(`write: ${step} on prod-primary`);
    const standby = (step: string) => h.events.indexOf(`write: ${step} on prod-standby`);
    // The lock and the push, the branch and image after them, then each side whole.
    // The build already has its key: the lock keeps it.
    expect(writes().slice(0, 3)).toEqual([
      'write: lock, the key kept',
      'write: remove retired copies',
      'write: push to main',
    ]);
    expect(h.github.lockKept).toEqual([{ store: 'environment', keyId: 5 }]);
    const imageAt = h.events.lastIndexOf('read: image');
    expect(imageAt).toBeGreaterThan(h.events.indexOf('write: push to main'));
    expect(primary('flux install')).toBeGreaterThan(imageAt);
    expect(h.events.indexOf('write: flux read key for prod-primary')).toBeGreaterThan(imageAt);
    expect(primary('flux sync')).toBeLessThan(standby('flux install'));
    expect(h.events.indexOf('write: flux read key for prod-standby')).toBeGreaterThan(
      primary('flux sync'),
    );
    for (const side of SIDES) {
      expect(writes()).toContain(`write: flux read key for ${side.envName}`);
      expect(writes()).toContain(`write: pull secret on ${side.envName}`);
      expect(writes()).toContain(`write: flux root on ${side.envName}`);
      expect(h.clusters[side.envName].flux).toBe(true);
    }
  });
});
