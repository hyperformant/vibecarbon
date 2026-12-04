import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildDbManifestValues,
  renderK8sBase,
  renderK8sStorageClassPlaceholder,
} from '../../../src/lib/deploy/k8s/k3s.js';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';
import { adoptTempDir, createTempDir } from '../../_shared/temp-dir.js';

// renderK8sBase renders the vibecarbon-tls Certificate from these.
const TEST_TLS = {
  dnsNames: ['app.example.test'],
  issuerName: 'letsencrypt-prod',
  effectiveIssuer: 'letsencrypt-prod',
};

// Two coupled defects, both silent:
// 1. services/redis/k8s/pvc.yaml named no storageClassName. Our clusters carry
//    two default StorageClasses (k3s' `local-path` and the provider CSI), so
//    the newest wins by a race; on `local-path` redis' data dies with its
//    node. Same defect #234 fixed for the database PVCs.
// 2. renderK8sStorageClassPlaceholder was flat and ran on observability only,
//    so an add-on's PVC under k8s/base/<addon>/ kept a literal
//    `{{K8S_STORAGE_CLASS}}`, which kubectl accepts, and the PVC sits Pending.
// It cannot be a post-apply `kubectl patch`: storageClassName is immutable, so
// the renderer writes a temp copy consumed before the apply.
const PLACEHOLDER = '{{K8S_STORAGE_CLASS}}';

/** Every PVC we ship, from both addon and bundled-manifest trees. */
function pvcFiles(): string[] {
  // A root that is absent holds no PVC.
  const roots = [join(REPO_ROOT, 'services'), join(REPO_ROOT, 'carbon/k8s')].filter((root) =>
    existsSync(root),
  );
  return (
    sourceFiles(roots, { exts: ['.yaml', '.yml'], skip: ['node_modules'] })
      // Column-0 `kind:` only — a kustomize overlay mentions the kind
      // INDENTED under `target:` when it patches a PVC it does not define.
      .filter((full) => /^kind:\s*PersistentVolumeClaim/m.test(readFileSync(full, 'utf-8')))
      .sort()
  );
}

describe('every shipped PVC pins its StorageClass', () => {
  it('finds the PVCs (sanity: the walk is not vacuous)', () => {
    expect(pvcFiles().length).toBeGreaterThan(3);
  });

  it('no PVC omits storageClassName — two default classes make the binding a race', () => {
    const offenders = pvcFiles().filter(
      (f) => !/^\s*storageClassName:/m.test(readFileSync(f, 'utf-8')),
    );
    expect(
      offenders.map((f) => f.replace(`${REPO_ROOT}/`, '')),
      'A PVC with no storageClassName is bound by the DefaultStorageClass admission ' +
        'plugin. Our clusters have TWO defaults, so the plugin picks by creationTimestamp ' +
        'and the DB/cache can land on node-local disk. Pin it to {{K8S_STORAGE_CLASS}}.',
    ).toEqual([]);
  });
});

describe('renderK8sStorageClassPlaceholder resolves nested addon trees', () => {
  const fixture = () => {
    const root = createTempDir('vc-sc-fixture-');
    mkdirSync(join(root, 'redis'), { recursive: true });
    writeFileSync(join(root, 'kustomization.yaml'), 'resources:\n  - redis/\n');
    writeFileSync(join(root, 'redis', 'pvc.yaml'), `spec:\n  storageClassName: ${PLACEHOLDER}\n`);
    return root;
  };

  it('substitutes inside SUBDIRECTORIES (the addon layout `add` produces)', () => {
    const rendered = adoptTempDir(renderK8sStorageClassPlaceholder(fixture(), 'provider-csi'));
    const pvc = readFileSync(join(rendered, 'redis', 'pvc.yaml'), 'utf-8');
    expect(pvc).toContain('storageClassName: provider-csi');
    expect(pvc).not.toContain(PLACEHOLDER);
    // The kustomize root must come along or `apply -k` has nothing to read.
    expect(readFileSync(join(rendered, 'kustomization.yaml'), 'utf-8')).toContain('redis/');
  });

  it('leaves the source tree untouched (never dirties the operator git tree)', () => {
    const src = fixture();
    adoptTempDir(renderK8sStorageClassPlaceholder(src, 'provider-csi'));
    expect(readFileSync(join(src, 'redis', 'pvc.yaml'), 'utf-8')).toContain(PLACEHOLDER);
  });
});

describe('renderK8sBase renders the whole tree k8s/base apply reads', () => {
  const values = () =>
    buildDbManifestValues({
      projectName: 'proj',
      dbImageTag: 'ghcr.io/org/postgres:17-walg1',
      storageClass: 'provider-csi',
      walArchiveSha: 'abc',
    });
  const baseWithDb = () => {
    const root = createTempDir('vc-base-');
    mkdirSync(join(root, 'db'), { recursive: true });
    writeFileSync(
      join(root, 'db', 'statefulset.yaml'),
      readRepoFile('carbon/k8s/base/db/statefulset.yaml'),
    );
    return root;
  };

  it('resolves an add-on PVC nested under k8s/base/<addon>/ together with the db', () => {
    const root = baseWithDb();
    mkdirSync(join(root, 'n8n'), { recursive: true });
    writeFileSync(join(root, 'n8n', 'pvc.yaml'), `storageClassName: ${PLACEHOLDER}\n`);
    const out = adoptTempDir(renderK8sBase(root, values(), undefined, TEST_TLS));
    expect(out).not.toBe(root);
    expect(readFileSync(join(out, 'n8n', 'pvc.yaml'), 'utf-8')).toContain('provider-csi');
    expect(readFileSync(join(out, 'db', 'statefulset.yaml'), 'utf-8')).toContain(
      'storageClassName: "provider-csi"',
    );
    // The project's own files stay untouched.
    expect(readFileSync(join(root, 'n8n', 'pvc.yaml'), 'utf-8')).toContain(PLACEHOLDER);
  });

  it('refuses a db StatefulSet that still carries a placeholder after rendering', () => {
    const root = baseWithDb();
    writeFileSync(
      join(root, 'db', 'statefulset.yaml'),
      `${readFileSync(join(root, 'db', 'statefulset.yaml'), 'utf-8')}\n# {{SOMETHING_NEW}}\n`,
    );
    expect(() => renderK8sBase(root, values(), undefined, TEST_TLS)).toThrow(
      /\{\{SOMETHING_NEW\}\}/,
    );
  });

  it('refuses an empty storage class rather than binding the cluster default', () => {
    expect(() =>
      renderK8sBase(baseWithDb(), { ...values(), K8S_STORAGE_CLASS: '' }, undefined, TEST_TLS),
    ).toThrow(/K8S_STORAGE_CLASS is empty/);
  });
});
