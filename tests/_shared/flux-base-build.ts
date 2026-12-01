/**
 * The k8s/base Flux builds, for tests: the template's base as `vibecarbon
 * create` lays it down, the add-ons `vibecarbon add` wires into it, the
 * patches the template's Flux cluster file applies, and `kubectl kustomize`
 * of the lot. Used by the Flux placeholder census and the GitOps deploy's
 * split of k8s/base between Flux and the CLI.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { dump, loadAll } from 'js-yaml';
import { PLACEHOLDERS, SECRET_PLACEHOLDERS } from '../../src/create.js';
import { addKustomizationEntry } from '../../src/lib/template-edits.js';
import { REPO_ROOT, sourceFiles } from './source-files.js';
import { createTempDir } from './temp-dir.js';

const BASE = join(REPO_ROOT, 'carbon/k8s/base');
const SERVICES = join(REPO_ROOT, 'services');

// biome-ignore lint/suspicious/noExplicitAny: parsed YAML
export type Doc = any;

/** Copy base as `vibecarbon create` lays it down (non-secret placeholders filled). */
function createdBase(into: string) {
  const fill = Object.keys(PLACEHOLDERS).filter((k) => !SECRET_PLACEHOLDERS.has(k));
  for (const src of sourceFiles(BASE)) {
    let text = readFileSync(src, 'utf-8');
    for (const key of fill) text = text.replaceAll(`{{${key}}}`, `created-${key.toLowerCase()}`);
    const dest = join(into, 'base', relative(BASE, src));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text);
  }
}

/**
 * Every add-on `vibecarbon add` wires into k8s/base (it declares a
 * kustomization entry), with the directory it lands in under base/.
 */
export const BASE_ADDONS = readdirSync(SERVICES).flatMap((name) => {
  const manifest = join(SERVICES, name, 'manifest.json');
  let parsed: Doc;
  try {
    parsed = JSON.parse(readFileSync(manifest, 'utf-8'));
  } catch {
    return [];
  }
  const into: string | undefined = parsed.files?.['k8s/'];
  const entry: string | undefined = parsed.kustomization?.entry;
  return into && entry ? [{ name, entry, into: relative('k8s/base', into) }] : [];
});

/**
 * Install those add-ons into a created base the way `add` does: their k8s
 * files copied (add fills none of the k8s tokens, the claims keep
 * {{K8S_STORAGE_CLASS}} for the deploy) and each entry listed.
 */
function addBaseAddons(into: string) {
  const kustomization = join(into, 'base', 'kustomization.yaml');
  for (const { name, entry, into: sub } of BASE_ADDONS) {
    const from = join(SERVICES, name, 'k8s');
    for (const src of sourceFiles(from)) {
      const dest = join(into, 'base', sub, relative(from, src));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, readFileSync(src, 'utf-8'));
    }
    writeFileSync(
      kustomization,
      addKustomizationEntry(readFileSync(kustomization, 'utf-8'), entry),
    );
  }
}

export function fluxBasePatches(cluster: string): Doc[] {
  const file = join(REPO_ROOT, `carbon/k8s/flux/clusters/${cluster}/vibecarbon.yaml`);
  const ks = (loadAll(readFileSync(file, 'utf-8')) as Doc[]).find(
    (d) => d?.kind === 'Kustomization' && d.metadata?.name === 'vibecarbon-base',
  );
  return ks?.spec?.patches ?? [];
}

/**
 * `kubectl kustomize` of the created base (with every base add-on when
 * `addons`) with `patches` applied; returns stdout.
 */
export function fluxBuild(patches: Doc[], { addons = false } = {}): string {
  const dir = createTempDir('vc-flux-census-');
  createdBase(dir);
  if (addons) addBaseAddons(dir);
  writeFileSync(
    join(dir, 'kustomization.yaml'),
    dump({
      apiVersion: 'kustomize.config.k8s.io/v1beta1',
      kind: 'Kustomization',
      resources: ['base'],
      ...(patches.length ? { patches } : {}),
    }),
  );
  const res = spawnSync('kubectl', ['kustomize', dir], { encoding: 'utf-8' });
  if (res.status !== 0) throw new Error(`kustomize build failed:\n${res.stderr}`);
  return res.stdout;
}
