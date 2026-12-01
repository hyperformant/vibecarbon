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
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitSafeEnv } from '../../../src/lib/command.js';
import { originRelation } from '../../../src/lib/project-git.js';
import {
  type FakeHandoverCluster,
  handoverKubectl,
  oldHandoverCluster,
  readyHandoverCluster,
} from '../../_shared/flux-handover-cluster.js';
import { createdK8sProject, withGitOrigin } from '../../_shared/gitops-project.js';
import { createTempDir } from '../../_shared/temp-dir.js';

/** Every read and write, in order: `read: ...` or `write: ...`. */
const h = vi.hoisted(() => ({
  events: [] as string[],
  /** Each cluster by its kubeconfig's name, whether Flux runs it, and the branch it follows. */
  clusters: {} as Record<string, { live: FakeHandoverCluster; flux: boolean; branch: string }>,
  /** A handover step that fails on one side, or null. */
  failAt: null as null | { step: 'install' | 'key' | 'sync'; side: string },
  github: {
    branch: true,
    source: 'c'.repeat(40),
    /** GitHub's compare of the branch's source against main's commit. */
    compare: 'ahead',
    manifest: 200,
    lockInPlace: true,
    /** stderr for a read of the lock GitHub can't answer, or null. */
    lockReadFails: null as string | null,
    /** The signed-in user has no admin rights on the repo. */
    notAdmin: false,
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
    // The source vibecarbon-base reads, and the branch that source follows.
    if (argv.some((a) => a.startsWith('jsonpath={.spec.sourceRef'))) {
      return cluster.flux ? 'GitRepository//vibecarbon' : '';
    }
    if (argv.some((a) => a === 'gitrepositories.source.toolkit.fluxcd.io')) return cluster.branch;
    if (argv.some((a) => a === 'kustomizations.kustomize.toolkit.fluxcd.io')) {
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
    if (h.failAt?.step === 'install' && h.failAt.side === sideOf(env)) {
      throw new Error('flux controllers did not come up');
    }
    h.events.push(`write: flux install on ${sideOf(env)}`);
    return 'installed';
  },
  applyFluxRoot: async ({ env }: { env: NodeJS.ProcessEnv }) => {
    h.events.push(`write: flux root on ${sideOf(env)}`);
  },
  awaitFluxReconcile: async ({ env }: { env: NodeJS.ProcessEnv }) => {
    h.events.push(`write: flux sync on ${sideOf(env)}`);
    h.clusters[sideOf(env)].flux = true;
    h.clusters[sideOf(env)].branch = 'vibecarbon/deploy';
    if (h.failAt?.step === 'sync' && h.failAt.side === sideOf(env)) {
      throw new Error('flux did not finish applying vibecarbon/deploy');
    }
  },
}));
vi.mock('../../../src/lib/deploy/k8s/flux-deploy-key.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  rotateFluxDeployKey: async ({ env }: { env: NodeJS.ProcessEnv }) => {
    if (h.failAt?.step === 'key' && h.failAt.side === sideOf(env)) {
      throw new Error('github did not take the deploy key');
    }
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
    readDeployBranchGuard: async ({ environment }: { environment: string }) => {
      h.events.push('read: lock in place');
      if (h.github.notAdmin) {
        throw Object.assign(
          new Error(
            "keeping vibecarbon/deploy to main's builds needs admin rights on acme/shop: it adds " +
              'a deploy key, an environment and a ruleset there. ask an admin to give you admin, ' +
              `or to run vibecarbon configure cicd ${environment}`,
          ),
          { code: real.NOT_ADMIN },
        );
      }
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

const github = await import('../../../src/lib/github-environments.js');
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

/** One run (the k8s-ha pair unless sides are given), its error kept, git's push lines off the terminal. */
async function run(
  project: string,
  sides: Array<{ envName: string; role?: 'primary' | 'standby' }> = SIDES,
) {
  const pushLines = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await deployK8sGitOps({
      projectDir: project,
      environment: 'prod',
      projectName: 'shop',
      githubOwner: 'acme',
      githubRepo: 'shop',
      sides: sides.map((side) => ({ ...side, kubeconfigPath: `/kube/${side.envName}` })),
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

/** Every file of the working tree but .git, with a hash of its content. */
function tree(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '.git') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tree(path, base);
    const hash = createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 12);
    return [`${path.slice(base.length + 1)} ${hash}`];
  });
}

/** A commit on origin's main that this checkout does not have, from another clone. */
function commitOnOrigin(origin: string) {
  const other = join(createTempDir('vc-gitops-other-'), 'clone');
  execFileSync('git', ['clone', '-q', origin, other], { env: gitSafeEnv() });
  writeFileSync(join(other, 'NOTES.md'), 'from someone else\n');
  git(other, 'add', 'NOTES.md');
  git(other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'notes');
  git(other, 'push', '-q', 'origin', 'HEAD:main');
}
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
  h.failAt = null;
  h.clusters = Object.fromEntries(
    [...SIDES, { envName: 'prod' }].map((side) => [
      side.envName,
      { live: readyHandoverCluster(), flux: false, branch: '' },
    ]),
  );
  Object.assign(h.github, {
    branch: true,
    source: 'c'.repeat(40),
    compare: 'ahead',
    manifest: 200,
    lockInPlace: true,
    lockReadFails: null,
    notAdmin: false,
    lockFails: null,
    lockKept: [],
  });
});

afterEach(() => {
  // Nothing here goes through the GitHub environment helpers: the lock and
  // the retired copies are their own fakes, and nothing else may write there.
  for (const [name, fn] of Object.entries(github)) {
    if (vi.isMockFunction(fn)) expect(fn, name).not.toHaveBeenCalled();
  }
});

describe('a refused k8s-ha handover writes nothing to either cluster', () => {
  it("a rerun whose branch was built before main's commit: no key, Secret or Flux write, nothing at GitHub", async () => {
    const { project, origin } = await handedOver();
    const head = originMain(origin);
    const before = tree(project);
    h.github.compare = 'behind';
    const err = await run(project);
    // Nothing in the working tree changed either.
    expect(tree(project)).toEqual(before);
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

  it('a cluster an older vibecarbon handed over is named with the branch its flux follows', async () => {
    const { project } = await handedOver();
    // v0.54.1's deploy workflow pointed Flux at main.
    h.clusters['prod-primary'].branch = 'main';
    h.github.compare = 'behind';
    const err = await run(project);
    expect(String(err?.message).split('\n')[0]).toBe(
      'nothing on either cluster changed: flux already runs prod-primary from an earlier ' +
        'handover and keeps following main there, and flux already runs prod-standby from an ' +
        'earlier handover and keeps following vibecarbon/deploy there.',
    );
    expect(writes()).toEqual([]);
  });

  it('an image ghcr does not have: nothing written, the pull credential asked for once', async () => {
    const { project } = await handedOver();
    const before = tree(project);
    h.github.manifest = 404;
    const err = await run(project);
    expect(tree(project)).toEqual(before);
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

  it('someone without admin rights: refused before any write with the admin line, never told to try again', async () => {
    const { project } = await handedOver();
    h.github.branch = false;
    h.github.lockInPlace = false;
    h.github.notAdmin = true;
    const err = await run(project);
    expect(String(err?.message).split('\n')).toEqual([
      'nothing on either cluster changed: flux already runs prod-primary and prod-standby from ' +
        'an earlier handover and keeps following vibecarbon/deploy there.',
      "keeping vibecarbon/deploy to main's builds needs admin rights on acme/shop: it adds a " +
        'deploy key, an environment and a ruleset there. ask an admin to give you admin, or to ' +
        'run vibecarbon configure cicd prod',
    ]);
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

  it('the lock itself stopping, after every check passed: what each cluster holds comes first', async () => {
    const { project, origin } = await handedOver();
    const head = originMain(origin);
    h.github.lockFails =
      'github would not set up the vibecarbon-deploy environment on acme/shop (gh: Server Error ' +
      "(HTTP 502)), which keeps the build's key from every branch but main, so nothing was " +
      'handed to flux, and the key the build had still works. try again in a minute: ' +
      'vibecarbon configure cicd prod';
    h.github.lockKept = [];
    const err = await run(project);
    expect(String(err?.message).split('\n')).toEqual([
      'nothing on either cluster changed: flux already runs prod-primary and prod-standby from ' +
        'an earlier handover and keeps following vibecarbon/deploy there.',
      h.github.lockFails,
    ]);
    // Every check before it ran, and it is the main lock, keeping the key in place.
    expect(h.events).toContain('read: image');
    expect(h.github.lockKept).toEqual([{ store: 'environment', keyId: 5 }]);
    expect(writes()).toEqual([]);
    expect(originMain(origin)).toBe(head);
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
    // The pull credential is asked for only once the branch is there: this
    // run would ask for a token only to stop, and the next run ask again.
    expect(h.events).not.toContain('read: pull credential');
  });

  for (const [relation, setUp] of [
    ['behind', () => {}],
    // A commit here that origin lacks, too.
    [
      'diverged',
      (project: string) => {
        writeFileSync(join(project, 'LOCAL.md'), 'mine\n');
        git(project, 'add', 'LOCAL.md');
        git(project, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'local');
      },
    ],
  ] as const) {
    it(`origin's main ${relation}: refused before any write, the lock included, saying to pull first`, async () => {
      const { project, origin } = await handedOver();
      commitOnOrigin(origin);
      setUp(project);
      const head = originMain(origin);
      // Even where the build has no key yet: there is nothing to wait for.
      h.github.lockInPlace = false;
      const err = await run(project);
      expect(String(err?.message).split('\n')).toEqual([
        'nothing on either cluster changed: flux already runs prod-primary and prod-standby ' +
          'from an earlier handover and keeps following vibecarbon/deploy there.',
        "origin's main has commits this checkout does not, so the push of the k8s/ tree would " +
          'be refused. pull them first, then run this again:',
        'git pull --rebase origin main',
        'vibecarbon configure cicd prod',
      ]);
      expect(writes()).toEqual([]);
      expect(originMain(origin)).toBe(head);
      expect(h.events).not.toContain('read: lock in place');
    });
  }

  it('a single cluster: refused at the branch after the push, saying what it holds', async () => {
    const { project } = gitopsProject();
    h.github.compare = 'behind';
    const err = await run(project, [{ envName: 'prod' }]);
    expect(String(err?.message).split('\n')[0]).toBe(
      'nothing on prod changed: prod is not handed to flux yet.',
    );
    expect(writes()).toEqual([
      'write: lock, the key kept',
      'write: remove retired copies',
      'write: push to main',
    ]);
    expect(h.events.filter((e) => e.includes(' on prod'))).toEqual([
      'read: address on prod',
      'read: flux on prod',
    ]);
  });

  it('a side an older deploy left: refused before anything is committed, written or pushed', async () => {
    const { project, origin } = gitopsProject();
    h.clusters['prod-standby'].live = oldHandoverCluster();
    const before = tree(project);
    const err = await run(project);
    // Not even k8s/ was rewritten: the clusters are read before anything here changes.
    expect(tree(project)).toEqual(before);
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
    ]);
    // A run that pushes asks for the pull credential once the branch is
    // there, after the push, and still before any cluster.
    const pullAt = h.events.indexOf('read: pull credential');
    expect(pullAt).toBeGreaterThan(h.events.indexOf('write: push to main'));
    expect(pullAt).toBeGreaterThan(h.events.lastIndexOf('read: branch'));
    expect(pullAt).toBeLessThan(h.events.indexOf('write: flux install on prod-primary'));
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

describe("a look at origin's main that fails is no refusal", () => {
  it('git can reach origin only by asking for a login: the look gives up, and the push asks and goes through', async () => {
    const { project, origin } = gitopsProject();
    // An ssh that answers only where it may ask, as a key with a passphrase
    // and no agent does: the look runs it in batch mode and fails (null),
    // the push runs it as the builder's own ssh and gets through.
    const ssh = join(createTempDir('vc-ssh-'), 'ssh');
    writeFileSync(
      ssh,
      [
        '#!/bin/sh',
        'for a in "$@"; do case "$a" in BatchMode=yes) exit 255;; esac; done',
        'for a in "$@"; do last="$a"; done',
        'exec sh -c "$(printf \'%s\' "$last" | sed \'s/^git-/git /\')"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    git(project, 'config', 'core.sshCommand', ssh);
    git(project, 'config', 'ssh.variant', 'simple');
    git(project, 'remote', 'set-url', '--push', 'origin', `ssh://git.example.test${origin}`);
    expect(originRelation(project, 'main')).toBeNull();
    expect(await run(project)).toBeNull();
    expect(writes().slice(0, 3)).toEqual([
      'write: lock, the key kept',
      'write: remove retired copies',
      'write: push to main',
    ]);
    expect(originMain(origin)).toBe(git(project, 'rev-parse', 'HEAD'));
  });
});

describe('a handover that stops part way says what each side holds', () => {
  it('the standby stops at its sync: the primary runs the branch, the standby has its key but not the app', async () => {
    const { project } = gitopsProject();
    h.failAt = { step: 'sync', side: 'prod-standby' };
    const err = await run(project);
    expect(String(err?.message).split('\n')).toEqual([
      'flux has prod-primary and runs vibecarbon/deploy there. flux on prod-standby has its new ' +
        'key and follows vibecarbon/deploy, but has not finished applying it.',
      'flux did not finish applying vibecarbon/deploy',
    ]);
    // The sides done before the stop, for configure cicd's record.
    expect((err as { handed?: string[] }).handed).toEqual(['prod-primary']);
  });

  it('a rerun whose primary stops at the install: it keeps its old key, and the standby was not touched', async () => {
    const { project } = await handedOver();
    h.failAt = { step: 'install', side: 'prod-primary' };
    const err = await run(project);
    expect(String(err?.message).split('\n')).toEqual([
      'flux on prod-primary keeps following vibecarbon/deploy with the key it had. ' +
        'prod-standby was not touched: flux keeps following vibecarbon/deploy there.',
      'flux controllers did not come up',
    ]);
    expect(writes().filter((w) => w.endsWith('prod-standby'))).toEqual([]);
  });

  it('a first run whose primary stops at its key: flux is there, the app is not, and the standby is not handed over', async () => {
    const { project } = gitopsProject();
    h.failAt = { step: 'key', side: 'prod-primary' };
    const err = await run(project);
    expect(String(err?.message).split('\n')).toEqual([
      'flux is installed on prod-primary but not handed the app yet. prod-standby is not ' +
        'handed to flux yet.',
      'github did not take the deploy key',
    ]);
  });
});
