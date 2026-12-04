/**
 * Values that differ between a project's environments reach the browser at
 * request time from the server (carbon/src/server/lib/client-settings.ts),
 * never as a build-time VITE_* value: one image serves every environment,
 * compose and k8s alike.
 * Why: docs/decisions/2026-12-02-per-environment-client-settings-are-runtime-values.md
 *
 *   (a) the retired build-time names appear nowhere in the template or CLI;
 *   (b) every VITE_* the client reads is listed below with why it is the same
 *       in every environment; a read by computed name fails;
 *   (c) no add-on flag is build-time: the server reads <NAME>_ENABLED;
 *   (d) the image build takes exactly the listed VITE_* values as build args
 *       in the Dockerfile, the GitOps workflow and the compose files.
 */
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';

const RETIRED = [
  'VITE_PUBLIC_URL',
  'VITE_PLAUSIBLE_DOMAIN',
  'VITE_PLAUSIBLE_SCRIPT_URL',
  // Per mode and per environment: the services-status API answers both.
  'VITE_ROUTING_MODE',
  'VITE_ENVIRONMENT',
];

/** The VITE_* build args of the app image: project-wide values, the whole list. */
const BUILD_ARGS = ['VITE_GITHUB_REPO_URL', 'VITE_PROJECT_NAME'];

/** A build-time add-on flag, whatever the add-on. */
const BUILD_TIME_ADDON_FLAG = /VITE_[A-Z0-9_]*_ENABLED/;

/** VITE_* values the client may read: each is the same in every environment of a project. */
const PROJECT_WIDE: Record<string, string> = {
  VITE_PROJECT_NAME: 'the project slug, the same everywhere',
  VITE_PROJECT_DISPLAY_NAME: 'the brand name, the same everywhere',
  VITE_GITHUB_REPO_URL: 'the project repo behind the stars button',
  VITE_ADMIN_EMAIL: 'the legal-page contact; falls back to the create-time ADMIN_EMAIL',
  VITE_APP_VERSION: 'never a build arg: the 0.1.0 fallback in every image',
  VITE_DEV_PORT_OFFSET: 'local dev only (vibecarbon up); not a Dockerfile ARG',
};

/**
 * Text files of the template and the CLI. The extension list keeps out local
 * env files (`.env`, `.env.local`), which hold secrets: only the `.example`
 * copies are read.
 */
function textFiles(): string[] {
  const roots = [join(REPO_ROOT, 'carbon'), join(REPO_ROOT, 'src')];
  return sourceFiles(roots, {
    skip: ['node_modules', 'dist', 'package-lock.json'],
    relativeTo: REPO_ROOT,
  }).filter((rel) => /\.(m?[jt]sx?|json|ya?ml|mdx?|html|sh|example)$|Dockerfile$/.test(rel));
}

describe('per-environment client settings are runtime values', () => {
  it('(a) no template or CLI file names a retired build-time value', () => {
    const files = textFiles();
    expect(files).toContain('carbon/src/client/index.html');
    expect(files).toContain('carbon/vite.config.ts');
    expect(files).toContain('carbon/Dockerfile');
    expect(files).toContain('carbon/.env.example');
    const hits = files.flatMap((rel) => {
      const text = readRepoFile(rel);
      return RETIRED.filter((name) => text.includes(name)).map((name) => `${rel}: ${name}`);
    });
    expect(hits).toEqual([]);
  });

  it('index.html leaves no %VITE_*% token for the build to fill', () => {
    expect(readRepoFile('carbon/src/client/index.html')).not.toMatch(/%VITE_/);
  });

  it('(b) every VITE_* value the client or the Vite config reads is project-wide', () => {
    const files = [
      ...sourceFiles(join(REPO_ROOT, 'carbon/src/client'), { relativeTo: REPO_ROOT }),
      'carbon/vite.config.ts',
    ].filter((rel) => /\.(tsx?|html)$/.test(rel));
    const reads = new Set<string>();
    for (const rel of files) {
      for (const m of readRepoFile(rel).matchAll(/import\.meta\.env\.(VITE_[A-Z0-9_]+)/g)) {
        reads.add(m[1]);
      }
    }
    expect(reads.size, 'the scan found the client reads').toBeGreaterThan(3);
    const unlisted = [...reads].filter((name) => !(name in PROJECT_WIDE));
    expect(unlisted, 'a per-environment value goes in client-settings.ts').toEqual([]);
    const computed = files.filter((rel) => /import\.meta\.env\s*\[/.test(readRepoFile(rel)));
    expect(computed, 'a read by a computed name hides the value from this census').toEqual([]);
  });

  it('(c) no file but the history names a build-time add-on flag', () => {
    const roots = ['src', 'carbon', 'services', 'scripts', 'docs', 'tests', '.github'];
    // Every file, whatever its extension. Local env files hold secrets and are
    // never read: only their `.example` copies are.
    const files = sourceFiles(
      roots.map((root) => join(REPO_ROOT, root)),
      { skip: ['node_modules', 'dist', 'coverage', 'results'], relativeTo: REPO_ROOT },
    ).filter((rel) => !basename(rel).startsWith('.env') || rel.endsWith('.example'));
    for (const expected of [
      'src/add.js',
      'src/create.js',
      'carbon/Dockerfile',
      'carbon/.env.example',
      'carbon/scripts/dev-init.js',
      'carbon/src/client/lib/admin-services.ts',
      'carbon/.github/workflows/vibecarbon-build.yml',
      'tests/unit/deploy/compose-build-args.test.ts',
      'docs/history.md',
    ]) {
      expect(files, expected).toContain(expected);
    }
    const hits = files.filter(
      (rel) =>
        rel !== 'docs/history.md' &&
        !rel.startsWith('docs/decisions/') &&
        BUILD_TIME_ADDON_FLAG.test(readRepoFile(rel)),
    );
    expect(hits).toEqual([]);
  });

  it('(d) the image build takes only the listed project-wide VITE_* build args', () => {
    const names = (rel: string, pattern: RegExp) =>
      [...new Set([...readRepoFile(rel).matchAll(pattern)].map((m) => m[1]))].sort();
    const why = 'a value that differs per environment or mode is answered by the server';
    for (const name of BUILD_ARGS) expect(PROJECT_WIDE, name).toHaveProperty(name);
    expect(names('carbon/Dockerfile', /^ARG (VITE_[A-Z0-9_]+)/gm), why).toEqual(BUILD_ARGS);
    expect(names('carbon/Dockerfile', /^ENV (VITE_[A-Z0-9_]+)=/gm), why).toEqual(BUILD_ARGS);
    expect(
      names('carbon/.github/workflows/vibecarbon-build.yml', /^\s+(VITE_[A-Z0-9_]+)=/gm),
      why,
    ).toEqual(BUILD_ARGS);
    // Every compose file with a build section, the add-ons' included.
    const compose = sourceFiles([join(REPO_ROOT, 'carbon'), join(REPO_ROOT, 'services')], {
      skip: ['node_modules', 'dist'],
      relativeTo: REPO_ROOT,
    }).filter((rel) => /docker-compose[^/]*\.ya?ml$/.test(rel));
    expect(compose).toContain('carbon/docker-compose.yml');
    const composeArgs = [
      ...new Set(compose.flatMap((rel) => names(rel, /^\s+(VITE_[A-Z0-9_]+):/gm))),
    ].sort();
    expect(composeArgs, why).toEqual(BUILD_ARGS);
  });
});
