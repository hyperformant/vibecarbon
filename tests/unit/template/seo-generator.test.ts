/**
 * Guards for the template's AI-search/SEO pipeline.
 * carbon/scripts/generate-seo.ts writes llms{,-full}.txt, markdown mirrors and
 * dist/seo/route-meta.json; carbon/src/server/lib/seo.ts splices that manifest
 * into the SPA shell at runtime. A missing manifest is logged once and the
 * plain shell served, invisible to crawlers, so these pin: (1) the generator
 * runs in `build:client`; (2) it writes where seo.ts reads; (3) every sitemap
 * route has route metadata. Source-level on purpose: the real build is
 * tests/integration/template/lint-build.test.ts, too slow to be the only check.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const CARBON = join(import.meta.dirname, '../../../carbon');
const read = (relPath: string) => readFileSync(join(CARBON, relPath), 'utf-8');

const seoScript = read('scripts/generate-seo.ts');
const sitemapScript = read('scripts/generate-sitemap.ts');
const rssScript = read('scripts/generate-rss.ts');
const seoContent = read('scripts/lib/seo-content.ts');
const seoLib = read('src/server/lib/seo.ts');
const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };

/** Same parse as sitemap-rss.test.ts — the script is the single source of truth. */
function publicRoutes(): string[] {
  const block = sitemapScript.match(/const PUBLIC_ROUTES = \[([\s\S]*?)\];/);
  if (!block) throw new Error('PUBLIC_ROUTES declaration not found in generate-sitemap.ts');
  return Array.from(block[1].matchAll(/'([^']+)'/g), (m) => m[1]);
}

/**
 * Routes generate-seo.ts emits metadata for without reading content/: the
 * `routes['/x'] = {...}` literals plus the legal path aliases (/privacy,
 * /terms), which are keyed off MDX slugs rather than written as literals.
 */
function staticSeoRoutes(): string[] {
  const literals = Array.from(seoScript.matchAll(/routes\['([^']+)'\]\s*=/g), (m) => m[1]);
  const aliasBlock = seoScript.match(/legalAliases: Record<string, string> = \{([\s\S]*?)\}/);
  const aliases = aliasBlock
    ? Array.from(aliasBlock[1].matchAll(/:\s*'([^']+)'/g), (m) => m[1])
    : [];
  return [...literals, ...aliases];
}

describe('SEO generator wiring', () => {
  it('runs generate-seo.ts as part of build:client', () => {
    expect(pkg.scripts['build:client']).toContain('scripts/generate-seo.ts');
  });

  it('runs generate-seo.ts after vite build, which creates the dist it writes into', () => {
    const build = pkg.scripts['build:client'];
    expect(build.indexOf('vite build')).toBeLessThan(build.indexOf('scripts/generate-seo.ts'));
  });

  it('writes the manifest to the path the server reads by default', () => {
    // A mismatch here is invisible at build time and degrades to the plain
    // shell at runtime — createSeoShell swallows a missing manifest by design.
    expect(seoScript).toContain(`resolve(__dirname, '../dist/seo')`);
    expect(seoScript).toContain(`'route-meta.json'`);
    expect(seoLib).toContain(`manifestPath = './dist/seo/route-meta.json'`);
  });

  it('writes the llms.txt artifacts alongside the shell the server reads', () => {
    expect(seoScript).toContain(`resolve(__dirname, '../dist/client')`);
    expect(seoScript).toContain(`'llms.txt'`);
    expect(seoScript).toContain(`'llms-full.txt'`);
    expect(seoLib).toContain(`shellPath = './dist/client/index.html'`);
  });
});

describe('generators leave the public origin to the server', () => {
  // One image serves every environment of a project, so no generator may
  // bake an origin: each writes the token the server fills in from its own
  // SITE_URL (carbon/src/server/lib/client-settings.ts). Baked, the sitemap,
  // RSS, llms.txt and canonical links of every environment named one domain.
  // tests/integration/template/lint-build.test.ts checks the built files.
  it('every generator takes its site URL from the token, never from the env', () => {
    expect(seoContent).not.toMatch(/loadSiteUrl|SITE_URL/);
    for (const [name, src] of [
      ['generate-seo.ts', seoScript],
      ['generate-sitemap.ts', sitemapScript],
      ['generate-rss.ts', rssScript],
    ] as const) {
      expect(src, `${name} must import SITE_URL_TOKEN`).toMatch(
        /import \{ SITE_URL_TOKEN \} from '\.\.\/src\/server\/lib\/client-settings'/,
      );
      expect(src, `${name} must use the token as its site URL`).toContain(
        'const siteUrl = SITE_URL_TOKEN;',
      );
      expect(src, `${name} must not read an origin from the env`).not.toMatch(
        /getEnvValue\('(VITE_PUBLIC_URL|SITE_URL)'\)/,
      );
    }
  });

  it('the RSS channel title uses the display-name resolution, not the package name', () => {
    // package.json `name` is the npm slug (kebab-case project id), never the
    // human-facing brand. The display name lives in PROJECT_DISPLAY_NAME /
    // the index.html <title>, the chain the shared loadSiteName resolves for
    // generate-seo.ts too.
    expect(rssScript).toContain('loadSiteName(');
    expect(seoContent).toMatch(/export function loadSiteName\([\s\S]*?PROJECT_DISPLAY_NAME/);
  });
});

describe('SEO route metadata parity', () => {
  it('emits metadata for every route the sitemap advertises', () => {
    const covered = new Set(staticSeoRoutes());
    const missing = publicRoutes().filter((route) => !covered.has(route));
    expect(
      missing,
      `generate-sitemap.ts advertises ${missing.join(', ')} but generate-seo.ts emits no route ` +
        'metadata for them, so a crawler following the sitemap gets the generic SPA shell. Add ' +
        "the matching routes['<path>'] entries to buildRouteMeta().",
    ).toEqual([]);
  });
});
