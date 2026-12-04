import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// generateSitemap and generateRss are module-private in carbon/scripts and run
// at import, so no unit test can call them; the built sitemap is checked in
// tests/integration/template/lint-build.test.ts.

const SITEMAP_SCRIPT = join(import.meta.dirname, '../../../carbon/scripts/generate-sitemap.ts');

/**
 * Read the route list out of the template script instead of re-declaring it.
 *
 * A local copy silently rotted: the script grew /pricing, /contact, /privacy
 * and /terms while this file kept asserting a 6-entry list, so every sitemap
 * assertion below stayed green against routes the template no longer had.
 * Parsing the declaration means the same drift now shows up as a real diff in
 * what these tests exercise — and `covers the routes the app actually serves`
 * below fails loudly if a route is dropped from the script.
 */
function readPublicRoutes(): string[] {
  const source = readFileSync(SITEMAP_SCRIPT, 'utf-8');
  const block = source.match(/const PUBLIC_ROUTES = \[([\s\S]*?)\];/);
  if (!block) {
    throw new Error(
      `Could not find the PUBLIC_ROUTES declaration in ${SITEMAP_SCRIPT}. These tests parse ` +
        'it from source so the list cannot drift; update this parser if the declaration moved.',
    );
  }
  return Array.from(block[1].matchAll(/'([^']+)'/g), (m) => m[1]);
}

const PUBLIC_ROUTES = readPublicRoutes();

// ============================================================================
// RSS FUNCTIONS (mirror generate-rss.ts)
// ============================================================================

function parseFrontmatter(content: string): Record<string, string> {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return {};
  const fm: Record<string, string> = {};
  for (const line of match[1].split('\n')) {
    const [key, ...rest] = line.split(':');
    if (key && rest.length) {
      fm[key.trim()] = rest
        .join(':')
        .trim()
        .replace(/^["']|["']$/g, '');
    }
  }
  return fm;
}

// ============================================================================
// TESTS
// ============================================================================

describe('Sitemap generation', () => {
  describe('PUBLIC_ROUTES', () => {
    it('parses a non-empty list of absolute paths out of the template script', () => {
      expect(PUBLIC_ROUTES.length).toBeGreaterThan(0);
      for (const route of PUBLIC_ROUTES) {
        expect(route.startsWith('/')).toBe(true);
      }
    });

    it('covers the routes the app actually serves', () => {
      // Two-way pin: adding a route to generate-sitemap.ts flows into every
      // assertion below automatically, while REMOVING one of these — which
      // would drop a live page from the sitemap — fails here instead of
      // passing silently. /login and /signup are deliberately absent: they
      // stay indexable but are not pages worth pointing crawlers at.
      expect(PUBLIC_ROUTES).toEqual([
        '/',
        '/pricing',
        '/contact',
        '/blog',
        '/changelog',
        '/docs',
        '/privacy',
        '/terms',
      ]);
    });
  });
});

describe('RSS generation', () => {
  describe('parseFrontmatter', () => {
    it('parses simple frontmatter', () => {
      const content = `---
title: Hello World
date: 2024-01-01
---
Content here`;
      const fm = parseFrontmatter(content);
      expect(fm.title).toBe('Hello World');
      expect(fm.date).toBe('2024-01-01');
    });

    it('strips quotes from values', () => {
      const content = `---
title: "Quoted Title"
author: 'Single Quoted'
---`;
      const fm = parseFrontmatter(content);
      expect(fm.title).toBe('Quoted Title');
      expect(fm.author).toBe('Single Quoted');
    });

    it('handles colons in values', () => {
      const content = `---
title: My Post: A Subtitle
date: 2024-01-01T10:00:00Z
---`;
      const fm = parseFrontmatter(content);
      expect(fm.title).toBe('My Post: A Subtitle');
      expect(fm.date).toBe('2024-01-01T10:00:00Z');
    });

    it('returns empty object for no frontmatter', () => {
      expect(parseFrontmatter('Just content, no frontmatter')).toEqual({});
    });

    it('returns empty object for empty content', () => {
      expect(parseFrontmatter('')).toEqual({});
    });

    it('ignores lines without values', () => {
      const content = `---
title: Hello
badline
date: 2024-01-01
---`;
      const fm = parseFrontmatter(content);
      expect(fm.title).toBe('Hello');
      expect(fm.date).toBe('2024-01-01');
      expect(Object.keys(fm)).toHaveLength(2);
    });
  });
});
