/**
 * A generated app's `/` is the generic page built from the generic sections,
 * and Carbon8's own marketing page stays in the library at `/carbon8`.
 * Why: docs/decisions/2026-12-08-a-generated-app-s-home-page-is-generic.md
 *
 * Kept in this repo, not in the template: a generated project replaces its
 * home page, and a test that shipped with it would fail on that edit.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const CLIENT = join(__dirname, '../../../carbon/src/client');
const app = readFileSync(join(CLIENT, 'App.tsx'), 'utf8');
const home = readFileSync(join(CLIENT, 'pages/Home.tsx'), 'utf8');
const en = JSON.parse(readFileSync(join(CLIENT, 'locales/en.json'), 'utf8'));

describe("the template's home page", () => {
  it('serves the generic page at / and the Carbon8 page at /carbon8', () => {
    expect(app).toContain("import Home from './pages/Home';");
    expect(app).toContain('<Route path="/" element={<Home />} />');
    expect(app).toContain("lazy(() => import('./pages/Carbon8Home'))");
    expect(app).toContain('<Route path="/carbon8" element={<Carbon8Home />} />');
  });

  it('builds the generic page from the generic sections, the nav and the SEO tag only', () => {
    const components = [...home.matchAll(/from '([^']+)'/g)]
      .map((m) => m[1])
      .filter((path) => path.includes('components/'));
    expect(components.length).toBeGreaterThanOrEqual(6);
    for (const path of components) {
      expect(path).toMatch(
        /^@\/components\/(sections\/(cta|faq|features|footer|hero|pricing)|Nav|SEO)$/,
      );
    }
    expect(home).not.toMatch(/\blanding\./);
  });

  it('keeps Carbon8 out of the copy the generic page and the shared footer render', () => {
    const copy = JSON.stringify({ home: en.home, footer: en.footer });
    expect(copy.length).toBeGreaterThan(1000);
    expect(copy).not.toMatch(/carbon8/i);
  });
});
