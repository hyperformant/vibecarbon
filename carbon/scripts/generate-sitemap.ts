/**
 * Build-time sitemap generator.
 *
 * Run: npx tsx scripts/generate-sitemap.ts
 *
 * Outputs sitemap.xml to dist/client/, with the public origin left as the
 * token the server fills in for each environment (src/server/lib/client-settings.ts).
 * Includes static routes and dynamic blog post routes.
 *
 * <lastmod> is only written when the build actually knows when a page last
 * changed: a content page's frontmatter `updated` (or `date`), and for the
 * blog and changelog indexes, their newest entry. Pages without one omit the
 * tag. Stamping every URL with the build date tells search engines that
 * every page changes on every deploy, and they learn to ignore the field.
 */

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDraft, parseFrontmatter } from './lib/seo-content';
import { SITE_URL_TOKEN } from '../src/server/lib/client-settings';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Public routes listed in the sitemap. /login and /signup stay indexable
// (see scripts/generate-seo.ts) but are left out: they never rank, and a
// sitemap should point crawlers at the pages worth crawling.
const PUBLIC_ROUTES = [
  '/',
  '/pricing',
  '/contact',
  '/blog',
  '/changelog',
  '/docs',
  '/privacy',
  '/terms',
];

interface SitemapEntry {
  route: string;
  lastmod?: string;
}

/** A frontmatter `updated` or `date` as YYYY-MM-DD, or undefined when absent or malformed. */
function lastModified(fm: Record<string, string>): string | undefined {
  const value = fm.updated || fm.date;
  return value && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : undefined;
}

/** Published (non-draft) pages in a content directory, routed under `prefix`. */
function getPublishedPages(dir: string, prefix: string): SitemapEntry[] {
  try {
    const contentDir = resolve(__dirname, '..', dir);
    return readdirSync(contentDir)
      .filter((f) => f.endsWith('.mdx'))
      .map((f) => ({ f, fm: parseFrontmatter(readFileSync(resolve(contentDir, f), 'utf-8')).fm }))
      .filter(({ fm }) => !isDraft(fm))
      .map(({ f, fm }) => ({ route: `${prefix}/${f.replace('.mdx', '')}`, lastmod: lastModified(fm) }));
  } catch {
    return [];
  }
}

/** Newest lastmod among `entries`, for the index page that lists them. */
const newest = (entries: SitemapEntry[]): string | undefined =>
  entries.map((e) => e.lastmod).filter(Boolean).sort().at(-1);

const blogPages = getPublishedPages('content/blog', '/blog');
const changelogPages = getPublishedPages('content/changelog', '/changelog');
const docsPages = getPublishedPages('content/docs', '/docs');

function generateSitemap(siteUrl: string): string {
  const indexLastmod: Record<string, string | undefined> = {
    '/blog': newest(blogPages),
    '/changelog': newest(changelogPages),
  };
  const entries: SitemapEntry[] = [
    ...PUBLIC_ROUTES.map((route) => ({ route, lastmod: indexLastmod[route] })),
    ...blogPages,
    ...changelogPages,
    ...docsPages,
  ];

  const urls = entries
    .map(({ route, lastmod }) =>
      [
        '  <url>',
        `    <loc>${siteUrl}${route === '/' ? '' : route}</loc>`,
        ...(lastmod ? [`    <lastmod>${lastmod}</lastmod>`] : []),
        '  </url>',
      ].join('\n')
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

// The server fills in each environment's origin (src/server/lib/client-settings.ts).
const siteUrl = SITE_URL_TOKEN;
const sitemap = generateSitemap(siteUrl);

const outDir = resolve(__dirname, '../dist/client');
mkdirSync(outDir, { recursive: true });
writeFileSync(resolve(outDir, 'sitemap.xml'), sitemap);

// robots.txt is a static public/ file (Vite copies it verbatim, so its
// `Sitemap:` line still carries the create-time {{SITE_URL}}, localhost).
// Point it at the token the server fills in.
try {
  const robotsPath = resolve(outDir, 'robots.txt');
  const robots = readFileSync(robotsPath, 'utf-8');
  const fixed = robots.replace(/^Sitemap:.*$/m, `Sitemap: ${siteUrl}/sitemap.xml`);
  if (fixed !== robots) writeFileSync(robotsPath, fixed);
} catch {
  // No robots.txt in dist — nothing to fix.
}

const totalUrls = PUBLIC_ROUTES.length + blogPages.length + changelogPages.length + docsPages.length;
console.log(
  `Sitemap generated with ${totalUrls} URLs (${blogPages.length} blog, ${changelogPages.length} changelog, ${docsPages.length} docs) → dist/client/sitemap.xml`
);
