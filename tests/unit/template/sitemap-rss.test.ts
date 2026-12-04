import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseFrontmatter } from '../../../carbon/scripts/lib/seo-content.js';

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
// TESTS
// ============================================================================

describe('Sitemap generation', () => {
  describe('PUBLIC_ROUTES', () => {
    it('covers the routes the app actually serves', () => {
      // Removing one of these drops a live page from the sitemap. /login and
      // /signup are deliberately absent: they stay indexable but are not
      // pages worth pointing crawlers at.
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

// Simple parsing and the no-frontmatter case are covered in
// carbon/tests/unit/scripts/seo-content.test.ts.
describe('RSS generation', () => {
  describe('parseFrontmatter', () => {
    it('strips quotes from values', () => {
      const content = `---
title: "Quoted Title"
author: 'Single Quoted'
---`;
      const { fm } = parseFrontmatter(content);
      expect(fm.title).toBe('Quoted Title');
      expect(fm.author).toBe('Single Quoted');
    });

    it('handles colons in values', () => {
      const content = `---
title: My Post: A Subtitle
date: 2024-01-01T10:00:00Z
---`;
      const { fm } = parseFrontmatter(content);
      expect(fm.title).toBe('My Post: A Subtitle');
      expect(fm.date).toBe('2024-01-01T10:00:00Z');
    });

    it('ignores lines without values', () => {
      const content = `---
title: Hello
badline
date: 2024-01-01
---`;
      const { fm } = parseFrontmatter(content);
      expect(fm.title).toBe('Hello');
      expect(fm.date).toBe('2024-01-01');
      expect(Object.keys(fm)).toHaveLength(2);
    });
  });
});
