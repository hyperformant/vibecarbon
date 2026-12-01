/**
 * The steps deployK8sGitOps takes around its own render, commit and push, as
 * fakes that pass: each cluster deployed by this version and not run by Flux
 * yet, the vibecarbon/deploy branch built from the commit on main and its
 * image served, a public package, a lock that sets up, nothing an earlier
 * vibecarbon left at GitHub, and a handover that writes nothing. For the tests that run the deploy's git half for real
 * (gitops-handover, gitops-push-through-hooks, flux-placeholders);
 * gitops-refusal-writes-nothing.test.ts runs the checks themselves against a
 * fake GitHub and fake clusters.
 *
 * Each factory is a vi.mock body, for the module it is named for:
 *
 *   vi.mock('../../../src/lib/deploy/k8s/flux-handover.js', async () =>
 *     (await import('../../_shared/gitops-handover-fakes.js')).fluxHandoverFake());
 *
 * `handoverSteps` records each step, in order, as `step` or `step <cluster>`;
 * clear it with resetHandoverSteps in a beforeEach.
 */
import { vi } from 'vitest';

/** Every step the fakes took, in order. */
export const handoverSteps: string[] = [];

export function resetHandoverSteps(): void {
  handoverSteps.length = 0;
}

type Named = { envName: string };

/**
 * The fake handover: recorded, and nothing else. A test that gives
 * handOverCluster another implementation puts this one back in its
 * beforeEach (vi.clearAllMocks keeps implementations).
 */
export const recordHandover = async ({ envName }: Named): Promise<void> => {
  handoverSteps.push(`handover ${envName}`);
};

/** flux-handover.js: each cluster ready, each handover recorded and empty. */
export function fluxHandoverFake() {
  return {
    assertReadyForFlux: vi.fn(async ({ envName }: Named) => {
      handoverSteps.push(`ready ${envName}`);
    }),
    handOverCluster: vi.fn(recordHandover),
  };
}

/** gitops-cluster.js: Flux runs on no cluster yet. */
export async function gitopsClusterFake(orig: () => Promise<unknown>) {
  return {
    ...((await orig()) as Record<string, unknown>),
    readGitOps: vi.fn(async () => null),
  };
}

/** ghcr-pull.js: a public package, asked nothing. */
export async function ghcrPullFake(orig: () => Promise<unknown>) {
  return {
    ...((await orig()) as Record<string, unknown>),
    resolveGhcrPull: vi.fn(async () => {
      handoverSteps.push('pull');
      return { mode: 'public' };
    }),
  };
}

/** The digest the fake branch pins. */
const FAKE_DIGEST = `sha256:${'d1'.repeat(32)}`;

/** ghcr-pull-secret.js: the branch built from main's commit, its image served. */
export async function ghcrPullSecretFake(orig: () => Promise<unknown>) {
  return {
    ...((await orig()) as Record<string, unknown>),
    assertDeployBranchBuilt: vi.fn(async ({ pushed }: { pushed: string }) => {
      handoverSteps.push('branch');
      return { sha: 'b'.repeat(40), source: pushed, digest: FAKE_DIGEST };
    }),
    assertPinnedImageServed: vi.fn(async () => {
      handoverSteps.push('image');
    }),
    assertAppImageBuilt: vi.fn(async () => {
      handoverSteps.push('built');
    }),
  };
}

/** deploy-branch-guard.js: the build's key in place already, kept by the lock. */
export async function deployBranchGuardFake(orig: () => Promise<unknown>) {
  return {
    ...((await orig()) as Record<string, unknown>),
    readDeployBranchGuard: vi.fn(async () => ({ inPlace: true, store: 'environment', keyId: 5 })),
    guardDeployBranch: vi.fn(async () => {
      handoverSteps.push('lock');
      return { locked: true, store: 'environment', keyId: null, removed: [], kept: true };
    }),
  };
}

/** retired-gitops-copies.js: nothing an earlier vibecarbon left at GitHub. */
export async function retiredCopiesFake(orig: () => Promise<unknown>) {
  return {
    ...((await orig()) as Record<string, unknown>),
    removeRetiredGitopsCopies: vi.fn(async () => {
      handoverSteps.push('retired copies');
      return { removed: [], failed: [], kept: [] };
    }),
  };
}
