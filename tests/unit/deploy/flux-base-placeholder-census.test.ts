/**
 * Flux never applies an unrendered deploy-time placeholder (security plan
 * 2026-10-20, Task 6 review). Flux's `carbon8-base` Kustomization
 * reconciles the raw `./k8s/base`, while the CLI's deploy applies a rendered
 * copy (renderK8sBase). So every `{{PLACEHOLDER}}` in base that `carbon8
 * create` does not fill must sit in an object the Flux cluster file strips
 * with a `$patch: delete` (the db StatefulSet, the registry Deployment). A
 * new placeholder in base has to be either rendered at create time or
 * stripped for Flux; this census fails otherwise.
 *
 * The build mirrors what Flux sees: the base after `create`'s non-secret
 * substitutions, with the cluster file's `carbon8-base` patches applied.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAll } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import {
  BASE_ADDONS,
  type Doc,
  fluxBasePatches,
  fluxBuild,
} from '../../_shared/flux-base-build.js';
import { REPO_ROOT } from '../../_shared/source-files.js';

const PLACEHOLDER = /\{\{[A-Z0-9_]+\}\}/g;

describe('Flux applies no unrendered placeholder from k8s/base', () => {
  it('arm-bite: without the Flux patches, the created base still carries deploy-time placeholders', () => {
    const left = new Set(fluxBuild([]).match(PLACEHOLDER));
    expect(left).toContain('{{MASTER_PRIVATE_IP}}');
    expect(left).toContain('{{DB_IMAGE}}');
  }, 60_000);

  for (const cluster of ['primary']) {
    it(`${cluster}: the base Flux builds carries no {{...}} placeholder anywhere`, () => {
      const out = fluxBuild(fluxBasePatches(cluster));
      expect([...new Set(out.match(PLACEHOLDER) ?? [])]).toEqual([]);
      // Positive controls: the build is real, and only the CLI-owned
      // workloads are stripped.
      const docs = (loadAll(out) as Doc[]).filter(Boolean);
      const has = (kind: string, name: string) =>
        docs.some((d) => d.kind === kind && d.metadata?.name === name);
      expect(has('Deployment', 'app')).toBe(true);
      expect(has('Service', 'local-registry')).toBe(true);
      expect(has('NetworkPolicy', 'registry-policy')).toBe(true);
      expect(has('Deployment', 'local-registry')).toBe(false);
      expect(has('StatefulSet', 'db')).toBe(false);
      // Redis is part of the base every project gets, with no claim: Flux applies all of it.
      expect(has('Deployment', 'redis')).toBe(true);
      expect(has('Service', 'redis')).toBe(true);
      expect(has('NetworkPolicy', 'redis-policy')).toBe(true);
      expect(docs.filter((d) => d.kind === 'PersistentVolumeClaim')).toEqual([]);
      // The backup CronJob is deploy-owned (per environment): Flux never builds
      // it, and the shared base carries no retention setting for it either.
      expect(has('CronJob', 'backup')).toBe(false);
      // The TLS Certificate is deploy-owned too: the CLI renders it with the
      // environment's names and issuer (renderK8sBase). Flux applying the
      // base's app.example.com placeholder would reset it on every reconcile.
      expect(has('Certificate', 'carbon8-tls')).toBe(false);
      const cfg = docs.find((d) => d.kind === 'ConfigMap' && d.metadata?.name === 'carbon8-config');
      expect(cfg?.data?.BACKUP_RETENTION_DAYS).toBeUndefined();
    }, 60_000);

    it(`${cluster}: with every add-on that joins k8s/base, the build still carries no placeholder`, () => {
      // An add-on's claim names the provider's StorageClass, rendered per
      // cluster by the CLI's deploy and immutable once the claim exists: the
      // cluster file leaves every claim to the deploy.
      expect(BASE_ADDONS.length).toBeGreaterThan(1);
      const out = fluxBuild(fluxBasePatches(cluster), { addons: true });
      expect([...new Set(out.match(PLACEHOLDER) ?? [])]).toEqual([]);
      const docs = (loadAll(out) as Doc[]).filter(Boolean);
      expect(docs.filter((d) => d.kind === 'PersistentVolumeClaim')).toEqual([]);
      // Positive controls: the add-ons are in the build, and so are their
      // claims before the cluster file's patches.
      for (const { name } of BASE_ADDONS) {
        expect(
          docs.some((d) => d.kind === 'Service' && d.metadata?.name === name),
          `${name} Service`,
        ).toBe(true);
      }
      const unpatched = (loadAll(fluxBuild([], { addons: true })) as Doc[]).filter(Boolean);
      expect(unpatched.some((d) => d.kind === 'PersistentVolumeClaim')).toBe(true);
    }, 60_000);

    it(`${cluster}: every object stripped with $patch: delete carries prune: disabled`, () => {
      // Stripping an object from Flux's build makes it an orphan in Flux's
      // inventory; without the annotation Flux's garbage collection deletes
      // the live object the CLI applied (in either handoff order). A target
      // with no name strips every object of its kind.
      const stripped = fluxBasePatches(cluster)
        .filter((p: Doc) => /\$patch: delete/.test(String(p.patch)))
        .map((p: Doc) => ({ kind: p.target?.kind, name: p.target?.name }));
      expect(stripped).toEqual(
        expect.arrayContaining([
          { kind: 'StatefulSet', name: 'db' },
          { kind: 'Deployment', name: 'local-registry' },
          { kind: 'CronJob', name: 'backup' },
          { kind: 'Certificate', name: 'carbon8-tls' },
          { kind: 'PersistentVolumeClaim', name: undefined },
        ]),
      );
      const docs = (loadAll(fluxBuild([], { addons: true })) as Doc[]).filter(Boolean);
      for (const { kind, name } of stripped) {
        const objs = docs.filter(
          (d) => d.kind === kind && (name === undefined || d.metadata?.name === name),
        );
        expect(objs.length, `${kind}/${name ?? '*'} is in base`).toBeGreaterThan(0);
        for (const obj of objs) {
          expect(
            obj.metadata.annotations?.['kustomize.toolkit.fluxcd.io/prune'],
            `${kind}/${obj.metadata.name}`,
          ).toBe('disabled');
        }
      }
    }, 60_000);

    it(`${cluster}: still health-checks the CLI-owned registry Deployment`, () => {
      const file = join(REPO_ROOT, `carbon/k8s/flux/clusters/${cluster}/carbon8.yaml`);
      const ks = (loadAll(readFileSync(file, 'utf-8')) as Doc[]).find(
        (d) => d?.kind === 'Kustomization' && d.metadata?.name === 'carbon8-base',
      );
      expect(ks.spec.healthChecks).toContainEqual({
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        name: 'local-registry',
        namespace: 'carbon8',
      });
    });
  }
});
