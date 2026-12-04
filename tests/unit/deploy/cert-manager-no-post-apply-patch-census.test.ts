/**
 * Census: nothing changes a cert-manager Deployment after its apply.
 *
 * Every setting renders into the one apply (render-cert-manager.mjs), so a
 * re-apply is a no-op; a later in-place change rolls the controller, which
 * can miss a restored Secret/vibecarbon-tls and issue a new certificate.
 * Why: docs/decisions/2026-10-31-certificates-are-reused-and-first-issuance-does-not-block.md
 *
 * Walks src/ and the template's deploy surfaces: a kubectl argv (JS) or line
 * (shell, YAML) that mutates in place and names the cert-manager namespace
 * or a Deployment of it fails. Comments may describe the history.
 *
 * The upstream `releases/download/.../cert-manager.yaml` is named only in
 * render-cert-manager.mjs, comments included: elsewhere it is a bare apply
 * in waiting.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';

const ROOTS = [
  'src',
  'carbon/scripts',
  'carbon/.github/workflows',
  'carbon/cloud-init',
  'carbon/k8s',
  '.github/workflows',
];
const SKIP = new Set(['node_modules', 'dist', 'coverage']);
const EXTS = ['.js', '.mjs', '.ts', '.sh', '.yaml', '.yml'];

const MUTATE = /^(patch|set|edit|label|annotate|scale|restart|replace)$/;
const CERT_MANAGER = /^cert-manager(-cainjector|-webhook)?$/;

/** A root that is absent holds no files. */
function files(dir: string): string[] {
  return existsSync(dir) ? sourceFiles(dir, { exts: EXTS, skip: SKIP }) : [];
}

const stripComments = (text: string) =>
  text
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*|#)/.test(line))
    .join('\n');

/** JS: innermost array literals whose string elements mutate a cert-manager object. */
function jsOffenders(text: string): string[] {
  const hits: string[] = [];
  for (const [array] of stripComments(text).matchAll(/\[[^[\]]*\]/g)) {
    const strings = [...array.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`\n]*)`/g)].map(
      (m) => m[1] ?? m[2] ?? m[3],
    );
    if (strings.some((s) => MUTATE.test(s)) && strings.some((s) => CERT_MANAGER.test(s))) {
      hits.push(array.replace(/\s+/g, ' '));
    }
  }
  return hits;
}

/** Shell and YAML: one kubectl line that mutates in place in or on cert-manager. */
function shellOffenders(text: string): string[] {
  return stripComments(text)
    .split('\n')
    .filter((line) => {
      if (!/\bkubectl\b/.test(line)) return false;
      const words = line.split(/\s+/);
      return (
        words.some((w) => MUTATE.test(w)) &&
        words.some((w) => CERT_MANAGER.test(w.replace(/^(deploy(ment)?\/|--namespace=)/, '')))
      );
    })
    .map((line) => line.trim());
}

describe('cert-manager Deployments are never changed after their apply', () => {
  it('no code path patches, sets, restarts or scales a cert-manager Deployment', () => {
    const hits: string[] = [];
    for (const root of ROOTS) {
      for (const path of files(join(REPO_ROOT, root))) {
        const text = readFileSync(path, 'utf-8');
        const found = /\.(m?js|ts)$/.test(path) ? jsOffenders(text) : shellOffenders(text);
        for (const hit of found) hits.push(`${relative(REPO_ROOT, path)}: ${hit}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('the retired test-and-set is gone by name', () => {
    const k3s = readRepoFile('src/lib/deploy/k8s/k3s.js');
    expect(k3s).not.toMatch(/ensureCertManagerControllerFlags/);
  });
});

/** The upstream release manifest URL: a bare apply of it bypasses the render. */
const UPSTREAM_MANIFEST = /releases\/download\/[^\s'"`]*cert-manager\.yaml/;
const RENDERER = 'src/lib/deploy/renderers/render-cert-manager.mjs';
const URL_ROOTS = ['src', 'carbon', 'scripts', '.github'];

/** Lines naming the upstream manifest URL. */
function upstreamManifestLines(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => UPSTREAM_MANIFEST.test(line))
    .map((line) => line.trim());
}

function everyFile(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return sourceFiles(dir, { skip: [...SKIP, '.git'] }).filter(
    (path) => statSync(path).size < 2_000_000,
  );
}

describe('the upstream cert-manager manifest is named only by the renderer', () => {
  it('no deploy surface outside render-cert-manager.mjs names releases/download/.../cert-manager.yaml', () => {
    const hits: string[] = [];
    for (const root of URL_ROOTS) {
      for (const path of everyFile(join(REPO_ROOT, root))) {
        const rel = relative(REPO_ROOT, path);
        if (rel === RENDERER) continue;
        for (const line of upstreamManifestLines(readFileSync(path, 'utf-8'))) {
          hits.push(`${rel}: ${line}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('the renderer does name it (the exemption is live)', () => {
    expect(upstreamManifestLines(readRepoFile(RENDERER))).not.toEqual([]);
  });

  it('bites: the retired workflow line and the retired JS constant', () => {
    expect(
      upstreamManifestLines(
        '          kubectl apply -f https://github.com/cert-manager/cert-manager/releases/download/v1.21.3/cert-manager.yaml',
      ),
    ).toHaveLength(1);
    expect(
      upstreamManifestLines(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the retired source text, verbatim
        'const CERT_MANAGER_URL = `https://github.com/cert-manager/cert-manager/releases/download/${CERT_MANAGER_VERSION}/cert-manager.yaml`;',
      ),
    ).toHaveLength(1);
    expect(
      upstreamManifestLines(
        '# cert-manager URL: https://github.com/cert-manager/cert-manager/releases/download/v1.21.3/cert-manager.yaml',
      ),
    ).toHaveLength(1);
    expect(upstreamManifestLines('kubectl apply -k "$RUNNER_TEMP/cert-manager"')).toEqual([]);
  });
});

describe('the detectors catch the shapes this census retired', () => {
  it('the json patch of the controller args', () => {
    const old = `await kubectl(
      [
        '-n',
        'cert-manager',
        'patch',
        'deployment',
        'cert-manager',
        '--type=json',
        '-p',
        JSON.stringify(ops),
      ],
      { env },
    );`;
    expect(jsOffenders(old)).toHaveLength(1);
  });

  it('the control-plane pin over a loop variable', () => {
    const old = `for (const certDeploy of ['cert-manager', 'cert-manager-cainjector', 'cert-manager-webhook']) {
      await runKubectlWithRetry(
        ['-n', 'cert-manager', 'patch', 'deployment', certDeploy, '--type=strategic', '-p', pin],
        { env },
      );
    }`;
    expect(jsOffenders(old)).toHaveLength(1);
  });

  it('shell forms', () => {
    expect(
      shellOffenders('  kubectl -n cert-manager rollout restart deployment/cert-manager'),
    ).toHaveLength(1);
    expect(shellOffenders('kubectl patch deploy/cert-manager-webhook -p "{}"')).toHaveLength(1);
    expect(shellOffenders('kubectl apply -k "$RUNNER_TEMP/cert-manager"')).toHaveLength(0);
    expect(
      shellOffenders(
        'kubectl -n cert-manager wait --for=condition=available deployment/cert-manager',
      ),
    ).toHaveLength(0);
  });

  it('a read or a wait is not an offender', () => {
    expect(
      jsOffenders("['-n', 'cert-manager', 'get', 'deployment', 'cert-manager', '-o', 'json']"),
    ).toEqual([]);
  });
});
