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
  readGitOps,
  strippedByPatches,
} from '../../../src/lib/deploy/k8s/gitops-cluster.js';
import { type Doc, fluxBasePatches, fluxBuild } from '../../_shared/flux-base-build.js';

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

  it('an answer that is not json stops the deploy instead of guessing', async () => {
    const { kubectl } = cluster({ base: 'Error from server (InternalError)' });
    await expect(readGitOps({ env: {}, kubectl })).rejects.toThrow(
      'kubectl answered with something other than json when asked for flux-system/vibecarbon-base',
    );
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
      'ci/cd rolls out your code on prod: a push to main deploys it once its build is green, so ' +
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
