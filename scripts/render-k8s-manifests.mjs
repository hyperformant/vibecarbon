#!/usr/bin/env node
/**
 * Lays out every kustomization vibecarbon applies, rendered the way a deploy
 * renders it, under <outDir> for scripts/lint-infra.sh's `k8s` target to
 * build and schema-check. Values are stand-ins; the shapes are the deploy's.
 *
 *   node scripts/render-k8s-manifests.mjs <outDir>
 */
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildDbManifestValues,
  renderK8sBase,
  renderK8sStorageClassPlaceholder,
} from '../src/lib/deploy/k8s/k3s.js';

const out = process.argv[2];
if (!out) {
  console.error('usage: render-k8s-manifests.mjs <outDir>');
  process.exit(2);
}
const ROOT = new URL('..', import.meta.url).pathname;
const K8S = join(ROOT, 'carbon/k8s');
const STORAGE_CLASS = 'provider-csi';
const copy = (from, to) => {
  mkdirSync(join(out, to), { recursive: true });
  cpSync(from, join(out, to), { recursive: true });
};

const values = {
  ...buildDbManifestValues({
    dbImageTag: 'ghcr.io/org/postgres:17-walg1',
    storageClass: STORAGE_CLASS,
    walArchiveSha: 'abc',
  }),
  MASTER_PRIVATE_IP: '10.0.1.1',
};
const tls = {
  dnsNames: ['app.example.test'],
  issuerName: 'letsencrypt-prod',
  effectiveIssuer: 'letsencrypt-prod',
};

// The overlay names ../../base, so the rendered base keeps that layout.
copy(renderK8sBase(join(K8S, 'base'), values, undefined, tls), 'k8s/base');
copy(join(K8S, 'overlays/production'), 'k8s/overlays/production');
copy(join(K8S, 'infra/cert-manager-resources'), 'k8s/infra/cert-manager-resources');
for (const addon of readdirSync(join(ROOT, 'services'))) {
  const dir = join(ROOT, 'services', addon, 'k8s');
  if (existsSync(dir)) {
    copy(renderK8sStorageClassPlaceholder(dir, STORAGE_CLASS), `services/${addon}`);
  }
}
