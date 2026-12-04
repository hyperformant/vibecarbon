/**
 * Values that differ between a project's environments reach the browser at
 * request time, never through a build-time VITE_* value (docs/decisions/2026-12-02-per-environment-client-settings-are-runtime-values.md). One app image runs in every environment (the GitOps build makes
 * one per push), so a baked value is right in at most one of them: with two
 * environments on two domains, both showed the last-configured domain in
 * their link previews. The server fills them into index.html and the SEO
 * files from its own env (carbon/src/server/lib/client-settings.ts).
 *
 * The same holds between compose and k8s: one image serves both, so the build
 * cannot say how a deployment routes its admin panels. The routing mode was a
 * build arg nothing passed, so every k8s deployment linked to subdomains it
 * does not route.
 *
 * Four censuses:
 *   (a) the retired build-time names appear nowhere in the template or the
 *       CLI, so nothing seeds, passes or reads them again;
 *   (b) every VITE_* value the client reads is listed below with the reason it
 *       is the same in every environment of a project. A new read fails here
 *       until someone decides that, and a per-environment value belongs in
 *       client-settings.ts instead. A read by a computed name fails too: (b)
 *       cannot see what it names, which is how the add-on flags got past it;
 *   (c) no add-on flag is a build-time value. Which add-ons are on differs
 *       between environments like the origin does, and a GitOps build passed
 *       none of the flags a compose build baked in, so one project's images
 *       disagreed about the admin links. The app server reads <NAME>_ENABLED
 *       from its own env and the admin pages ask it
 *       (carbon/src/server/routes/_internal/services-status.ts);
 *   (d) the image build takes exactly the VITE_* values listed below as build
 *       args, in the Dockerfile, the GitOps workflow and the compose files
 *       alike. A new one fails here until someone decides it is the same in
 *       every environment and mode of a project; one that is not is answered
 *       by the server at request time.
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
