/**
 * An add-on that ships k8s manifests declares their workloads in
 * services/<add-on>/k8s/addon-workloads.json, which `add` copies to
 * k8s/base/<add-on>/ in a project. The project's own security test
 * (carbon/tests/structural/security-invariants.test.ts) lets in exactly the
 * workloads each installed add-on declares, and holds each one to the same
 * rule as the stack's own: not reachable from outside the cluster, unless the
 * add-on declares it public, says why, and puts admin-auth on every way in.
 *
 * A declaration that drifts from the manifests beside it fails every project
 * that installs the add-on, at its next push. This reads each add-on's bundle
 * the way that test reads a project (the same helper, and the same `yaml`
 * parser), for every add-on with k8s files, parked ones included: test.yml's
 * template job installs only the ones `add` offers, and runs the project's
 * pre-push hook with each. The add-on's manifest names the same workloads
 * again for failover (`standby.k8s`), so the two are held to each other too.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';
import {
  type DeclaredWorkload,
  exposureProblems,
  type K8sDoc,
  k8sDocsOf,
  waysInTo,
  workloadsOf,
} from '../../../carbon/tests/_helpers/k8s-workloads.js';
import { REPO_ROOT } from '../../_shared/source-files.js';

const SERVICES = join(REPO_ROOT, 'services');

/** Every k8s document in the YAML files under `dir`, by its path from the repo root. */
function docsUnder(dir: string): K8sDoc[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf-8' })
    .filter((rel) => /\.ya?ml$/.test(rel))
    .sort()
    .flatMap((rel) =>
      k8sDocsOf(
        relative(REPO_ROOT, join(dir, rel)),
        readFileSync(join(dir, rel), 'utf-8'),
        parseAllDocuments,
      ),
    );
}

/** Each add-on whose manifest copies k8s files, with those mappings. */
const k8sAddons = readdirSync(SERVICES, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort()
  .flatMap((name) => {
    const { files = {}, standby } = JSON.parse(
      readFileSync(join(SERVICES, name, 'manifest.json'), 'utf-8'),
    ) as {
      files?: Record<string, string>;
      standby?: { k8s?: { kind: string; name: string }[] };
    };
    const k8s = Object.entries(files).filter(
      ([from, to]) => from.startsWith('k8s') || to.startsWith('k8s'),
    );
    return k8s.length > 0 ? [{ name, k8s, standbyK8s: standby?.k8s }] : [];
  });

const baseDocs = docsUnder(join(REPO_ROOT, 'carbon', 'k8s'));

describe('add-on k8s workload declarations', () => {
  it('finds the add-ons that ship k8s files (never vacuously green)', () => {
    expect(k8sAddons.map((a) => a.name)).toEqual(
      expect.arrayContaining(['observability', 'redis']),
    );
  });

  describe.each(k8sAddons)('$name', ({ name, k8s, standbyK8s }) => {
    const dir = join(SERVICES, name, 'k8s');
    const docs = docsUnder(dir);
    const declared = (
      JSON.parse(readFileSync(join(dir, 'addon-workloads.json'), 'utf-8')) as {
        workloads: DeclaredWorkload[];
      }
    ).workloads;

    it('copies its whole k8s/ directory to k8s/base/<add-on>/, where the project test reads the declaration', () => {
      expect(k8s).toEqual([['k8s/', `k8s/base/${name}/`]]);
    });

    it('declares exactly the workloads its manifests define', () => {
      expect(declared.map((w) => `${w.kind}/${w.name}`).sort()).toEqual(
        workloadsOf(docs)
          .map((w) => w.id)
          .sort(),
      );
    });

    it("names the same workloads as its manifest's standby.k8s, which failover scales", () => {
      expect(
        (standbyK8s ?? []).map((w) => `${w.kind}/${w.name}`).sort(),
        `services/${name}/manifest.json standby.k8s`,
      ).toEqual(declared.map((w) => `${w.kind}/${w.name}`).sort());
    });

    it('declares public only what can be reached, says why, and puts admin-auth on every way in', () => {
      const all = [...baseDocs, ...docs];
      expect(exposureProblems(name, declared, all)).toEqual([]);
      for (const d of declared.filter((w) => w.public !== undefined)) {
        const w = workloadsOf(docs).find((x) => x.id === `${d.kind}/${d.name}`);
        expect(
          w && waysInTo(w, all).length,
          `${d.kind}/${d.name} is declared public`,
        ).toBeGreaterThan(0);
      }
    });
  });
});
