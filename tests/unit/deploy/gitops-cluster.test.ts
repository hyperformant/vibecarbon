/**
 * gitops-cluster.js: whether Flux runs a cluster's app, read from the cluster
 * (readGitOps), and the part of k8s/base a deploy still applies there
 * (cliOwnedManifests over strippedByPatches).
 *
 * The split is checked against real `kubectl kustomize` builds of the
 * template's base, add-ons included: what Flux builds with the cluster
 * file's patches, and what the CLI keeps from the unpatched build, are the
 * whole base, and never the same object twice.
 */
import { loadAll } from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';
import {
  cliOwnedManifests,
  FLUX_BASE_KUSTOMIZATION,
  gitopsDeployNotice,
  mixedGitOpsMessage,
  readFluxHandoverBlockers,
  readFollowedBranch,
  readGitOps,
  strippedByPatches,
} from '../../../src/lib/deploy/k8s/gitops-cluster.js';
import { isGitopsStop } from '../../../src/lib/deploy/k8s/gitops-deploy.js';
import { type Doc, fluxBasePatches, fluxBuild } from '../../_shared/flux-base-build.js';
import {
  deployWithThisVersion,
  type FakeHandoverCluster,
  handoverKubectl,
  oldFluxHandoverCluster,
  oldHandoverCluster,
  readyHandoverCluster,
} from '../../_shared/flux-handover-cluster.js';

const STRIPS = [
  { kind: 'StatefulSet', name: 'db' },
  { kind: 'CronJob', name: 'backup' },
  { kind: 'Certificate', name: 'vibecarbon-tls' },
  { kind: 'Deployment', name: 'local-registry' },
  { kind: 'Deployment', name: 'traefik' },
  { kind: 'PersistentVolumeClaim', name: null },
];

const del = '$patch: delete';

describe('strippedByPatches', () => {
  it.each(['primary', 'standby'])('reads the %s cluster file’s strips', (cluster) => {
    expect(strippedByPatches(fluxBasePatches(cluster))).toEqual(STRIPS);
  });

  it('keeps only deletes named by kind, and never one picked by label or annotation', () => {
    const patch = (target: Record<string, string>, body = del) => ({
      target,
      patch: `apiVersion: v1\nkind: X\nmetadata:\n  name: x\n${body}\n`,
    });
    expect(
      strippedByPatches([
        patch({ kind: 'Deployment', name: 'a' }),
        patch({ kind: 'Deployment', name: 'b' }, 'spec:\n  replicas: 3'),
        patch({ kind: 'Deployment', labelSelector: 'tier=x' }),
        patch({ kind: 'Deployment', annotationSelector: 'x=y' }),
        patch({ name: 'no-kind' }),
        { patch: del },
      ]),
    ).toEqual([{ kind: 'Deployment', name: 'a' }]);
    expect(strippedByPatches(undefined as never)).toEqual([]);
  });
});

/** `kind/name` of each object in a multi-document build. */
const objects = (text: string) =>
  (loadAll(text) as Doc[])
    .filter(Boolean)
    .map((d) => `${d.kind}/${d.metadata?.namespace ?? ''}/${d.metadata?.name}`)
    .sort();

describe('cliOwnedManifests splits k8s/base with Flux', () => {
  it.each([
    ['primary', false],
    ['standby', false],
    ['primary', true],
  ])(
    '%s (add-ons: %s): Flux’s build and the CLI’s part are the whole base, never overlapping',
    (cluster, addons) => {
      const patches = fluxBasePatches(cluster);
      const whole = objects(fluxBuild([], { addons }));
      const flux = objects(fluxBuild(patches, { addons }));
      const cli = objects(cliOwnedManifests(fluxBuild([], { addons }), strippedByPatches(patches)));
      expect([...flux, ...cli].sort()).toEqual(whole);
      expect(flux.filter((o) => cli.includes(o))).toEqual([]);
      // What the CLI keeps is what the strips name: the db, its backup, the
      // certificate, the registry and Traefik, and every claim (the add-ons'
      // own; the db's come from its StatefulSet).
      expect(cli).toContain('StatefulSet/vibecarbon/db');
      expect(cli).toContain('Deployment/vibecarbon/traefik');
      expect(cli.some((o) => o.startsWith('PersistentVolumeClaim/'))).toBe(addons);
      // The app is Flux's.
      expect(flux).toContain('Deployment/vibecarbon/app');
      expect(cli).not.toContain('Deployment/vibecarbon/app');
    },
    60_000,
  );

  it('matches a document by its own metadata name, not a container or volume name', () => {
    const manifests = [
      'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  labels:\n    name: traefik\n  name: app\nspec:\n  template:\n    spec:\n      containers:\n        - name: traefik\n',
      'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: "traefik"  # the ingress\nspec: {}\n',
      'apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata:\n  name: anything\n',
    ].join('---\n');
    expect(
      objects(
        cliOwnedManifests(manifests, [
          { kind: 'Deployment', name: 'traefik' },
          { kind: 'PersistentVolumeClaim', name: null },
        ]),
      ),
    ).toEqual(['Deployment//traefik', 'PersistentVolumeClaim//anything']);
    expect(cliOwnedManifests(manifests, [])).toBe('');
  });
});

describe('readGitOps reads the cluster', () => {
  const kustomization = (patches: unknown[]) =>
    JSON.stringify({ kind: 'Kustomization', spec: { patches } });

  function cluster({
    crd = true,
    base = kustomization(fluxBasePatches('primary')) as string | null,
  }) {
    const calls: string[][] = [];
    const kubectl = vi.fn(async (argv: string[]) => {
      calls.push(argv);
      if (argv.includes('crd'))
        return crd ? 'customresourcedefinition.apiextensions.k8s.io/x\n' : '';
      if (argv.includes(FLUX_BASE_KUSTOMIZATION.name)) return base ?? '';
      throw new Error(`unexpected kubectl ${argv.join(' ')}`);
    });
    return { calls, kubectl };
  }

  it('a cluster Flux runs: what its vibecarbon-base strips', async () => {
    const { calls, kubectl } = cluster({});
    await expect(readGitOps({ env: {}, kubectl })).resolves.toEqual({ strips: STRIPS });
    expect(calls).toEqual([
      [
        'get',
        'crd',
        'kustomizations.kustomize.toolkit.fluxcd.io',
        '--ignore-not-found',
        '-o',
        'name',
      ],
      [
        '-n',
        'flux-system',
        'get',
        'kustomizations.kustomize.toolkit.fluxcd.io',
        'vibecarbon-base',
        '--ignore-not-found',
        '-o',
        'json',
      ],
    ]);
  });

  it('no Flux at all is a cluster the CLI deploys: null, after one read', async () => {
    const { calls, kubectl } = cluster({ crd: false });
    await expect(readGitOps({ env: {}, kubectl })).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('Flux installed but never handed the app (no vibecarbon-base) is null too', async () => {
    const { kubectl } = cluster({ base: null });
    await expect(readGitOps({ env: {}, kubectl })).resolves.toBeNull();
  });

  it('a Kustomization with no patches leaves the CLI nothing of k8s/base', async () => {
    const { kubectl } = cluster({ base: kustomization([]) });
    await expect(readGitOps({ env: {}, kubectl })).resolves.toEqual({ strips: [] });
  });

  it('an answer that is not json stops the deploy instead of guessing, as a stop and not a bug', async () => {
    const { kubectl } = cluster({ base: 'Error from server (InternalError)' });
    const err = await readGitOps({ env: {}, kubectl }).catch((e) => e);
    expect(err?.message).toMatch(
      /^kubectl answered with something other than json when asked for flux-system\/vibecarbon-base/,
    );
    // configure cicd prints a stop's words; a SyntaxError cause made it a bug.
    expect(err?.cause).toBeUndefined();
    expect(isGitopsStop(err)).toBe(true);
  });

  it('a kubectl that fails stops the deploy with its error', async () => {
    const kubectl = vi.fn(async () => {
      throw new Error('Unable to connect to the server');
    });
    await expect(readGitOps({ env: {}, kubectl })).rejects.toThrow('Unable to connect');
  });
});

describe('what a GitOps deploy says', () => {
  it('one line: ci/cd ships the code, a push to main deploys it', () => {
    const line = gitopsDeployNotice('prod');
    expect(line).toBe(
      'CI/CD rolls out your code on prod: a push to main deploys it once its build is green, so ' +
        'this deploy builds no image and applies only infrastructure, secrets and config',
    );
    expect(line).not.toMatch(/[–—\n]/);
  });

  it('a k8s-ha pair Flux runs on one side only names both, with the command last', () => {
    expect(mixedGitOpsMessage({ environment: 'prod', fluxSide: 'standby' })).toBe(
      'flux runs the app on the standby cluster of prod but not on the primary, so the two would ' +
        'run different builds. hand both to flux with: vibecarbon configure cicd prod',
    );
  });
});

describe("readFluxHandoverBlockers: does the app secret hold the app's address?", () => {
  const blockers = (cluster: FakeHandoverCluster, domain: string | null = 'shop.example.com') => {
    const argvs: string[][] = [];
    const secretOpts: unknown[] = [];
    const kubectl = vi.fn(async (argv: string[], opts: { secret?: boolean }) => {
      argvs.push(argv);
      secretOpts.push(opts?.secret);
      return handoverKubectl(cluster)(argv);
    });
    return {
      argvs,
      secretOpts,
      result: readFluxHandoverBlockers({ env: {}, kubectl, domain }),
    };
  };

  it('a cluster this version deployed has none, after one read of the one key, marked secret', async () => {
    const { argvs, secretOpts, result } = blockers(readyHandoverCluster());
    await expect(result).resolves.toEqual([]);
    expect(argvs).toEqual([
      [
        '-n',
        'vibecarbon',
        'get',
        'secret',
        'vibecarbon-app-secrets',
        '--ignore-not-found',
        '-o',
        'jsonpath={.data.SITE_URL}',
      ],
    ]);
    expect(secretOpts).toEqual([true]);
  });

  it(".env.local's address an older deploy copied is the blocker, and one deploy clears it", async () => {
    const cluster = oldHandoverCluster();
    await expect(blockers(cluster).result).resolves.toEqual([
      "its app secret has http://localhost:5173 as the app's address, not https://shop.example.com",
    ]);
    deployWithThisVersion(cluster);
    await expect(blockers(cluster).result).resolves.toEqual([]);
  });

  // An older configure cicd handed it to Flux following main: the live app
  // still reads SITE_URL from the ConfigMap and Flux's own manager owns the
  // counts, and a deploy there (gitops mode) changes neither. Flux replaces
  // the app with the branch's, which reads the Secret, and the handover puts
  // the counts back after (flux-handover.test.ts), so one deploy is enough.
  it('a cluster an older configure cicd handed to flux passes once a deploy writes the secret', async () => {
    const cluster = oldFluxHandoverCluster();
    await expect(blockers(cluster).result).resolves.toHaveLength(1);
    deployWithThisVersion(cluster);
    await expect(blockers(cluster).result).resolves.toEqual([]);
  });

  it('no secret at all is no address; without a domain any https address passes', async () => {
    await expect(blockers({ deployments: [], siteUrl: null }).result).resolves.toEqual([
      'its app secret has no app address, not https://shop.example.com',
    ]);
    await expect(
      blockers({ ...readyHandoverCluster(), siteUrl: 'https://other.example.com' }).result,
    ).resolves.toEqual([
      "its app secret has https://other.example.com as the app's address, not https://shop.example.com",
    ]);
    await expect(
      blockers({ ...readyHandoverCluster(), siteUrl: 'https://localhost' }, null).result,
    ).resolves.toEqual([]);
    await expect(
      blockers({ ...readyHandoverCluster(), siteUrl: 'http://localhost:5173' }, null).result,
    ).resolves.toEqual([
      "its app secret has http://localhost:5173 as the app's address, not an https address",
    ]);
  });
});

describe('readFollowedBranch names the branch Flux follows for the app', () => {
  /** A cluster whose vibecarbon-base reads `ref` (kind/namespace/name) and whose GitRepositories follow `branches`. */
  function cluster(ref: string, branches: Record<string, string> = {}) {
    const calls: string[][] = [];
    const kubectl = vi.fn(async (argv: string[]) => {
      calls.push(argv);
      if (argv.some((a) => a.startsWith('jsonpath={.spec.sourceRef'))) return ref;
      if (argv.some((a) => a === 'gitrepositories.source.toolkit.fluxcd.io')) {
        return branches[`${argv[1]}/${argv[4]}`] ?? '';
      }
      throw new Error(`unexpected kubectl ${argv.join(' ')}`);
    });
    return { calls, kubectl };
  }

  it('the GitRepository the Kustomization reads, in flux-system when it names no namespace', async () => {
    const handed = cluster('GitRepository//vibecarbon', {
      'flux-system/vibecarbon': 'vibecarbon/deploy',
    });
    await expect(readFollowedBranch({ env: {}, kubectl: handed.kubectl })).resolves.toBe(
      'vibecarbon/deploy',
    );
    // An older vibecarbon's deploy workflow pointed it at main.
    const older = cluster('GitRepository/apps/site', { 'apps/site': 'main' });
    await expect(readFollowedBranch({ env: {}, kubectl: older.kubectl })).resolves.toBe('main');
    // Reads only.
    for (const argv of [...handed.calls, ...older.calls]) expect(argv).toContain('get');
  });

  it('a source that is not a GitRepository, one with no branch, or a read that fails is null', async () => {
    const oci = cluster('OCIRepository//vibecarbon');
    await expect(readFollowedBranch({ env: {}, kubectl: oci.kubectl })).resolves.toBeNull();
    const tagged = cluster('GitRepository//vibecarbon');
    await expect(readFollowedBranch({ env: {}, kubectl: tagged.kubectl })).resolves.toBeNull();
    const down = vi.fn(async () => {
      throw new Error('the server is currently unable to handle the request');
    });
    await expect(readFollowedBranch({ env: {}, kubectl: down })).resolves.toBeNull();
  });
});
