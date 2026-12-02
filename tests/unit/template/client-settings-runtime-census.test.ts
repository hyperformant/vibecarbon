/**
 * Values that differ between a project's environments reach the browser at
 * request time, never through a build-time VITE_* value (docs/history.md,
 * 2026-12-02). One app image runs in every environment (the GitOps build makes
 * one per push), so a baked value is right in at most one of them: with two
 * environments on two domains, both showed the last-configured domain in
 * their link previews. The server fills them into index.html and the SEO
 * files from its own env (carbon/src/server/lib/client-settings.ts).
 *
 * Two censuses:
 *   (a) the retired build-time names appear nowhere in the template or the
 *       CLI, so nothing seeds, passes or reads them again;
 *   (b) every VITE_* value the client reads is listed below with the reason it
 *       is the same in every environment of a project. A new read fails here
 *       until someone decides that, and a per-environment value belongs in
 *       client-settings.ts instead.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';

const RETIRED = ['VITE_PUBLIC_URL', 'VITE_PLAUSIBLE_DOMAIN', 'VITE_PLAUSIBLE_SCRIPT_URL'];

/** VITE_* values the client may read: each is the same in every environment of a project. */
const PROJECT_WIDE: Record<string, string> = {
  VITE_PROJECT_NAME: 'the project slug, the same everywhere',
  VITE_PROJECT_DISPLAY_NAME: 'the brand name, the same everywhere',
  VITE_GITHUB_REPO_URL: 'the project repo behind the stars button',
  VITE_ADMIN_EMAIL: 'the legal-page contact; falls back to the create-time ADMIN_EMAIL',
  VITE_APP_VERSION: 'never a build arg: the 0.1.0 fallback in every image',
  VITE_ENVIRONMENT: 'never a build arg: MODE (production) in every image',
  VITE_ROUTING_MODE: 'never set by the CLI: subdomain in every image',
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
  });
});
