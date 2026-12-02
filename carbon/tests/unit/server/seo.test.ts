import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

// seo.ts imports logger (which pulls in env validation at import time) — mock
// it so this unit test is hermetic.
vi.mock('@server/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const { createSeoShell, createSiteUrlFiles, injectSeo, serveClient } = await import('@server/lib/seo');
const { clientSettingsFromEnv } = await import('@server/lib/client-settings');

// Mirrors the shape of the built dist/client/index.html: the tags injectSeo
// rewrites must already exist in the shell for the replacement to land.
const SHELL = `<!DOCTYPE html>
<html>
  <head>
    <title>My SaaS</title>
    <meta name="description" content="Default description" />
    <meta property="og:title" content="My SaaS" />
    <meta property="og:description" content="Default description" />
    <meta property="og:url" content="https://example.com" />
    <meta name="twitter:title" content="My SaaS" />
    <meta name="twitter:description" content="Default description" />
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>`;

describe('injectSeo', () => {
  it('replaces title and description metas', () => {
    const out = injectSeo(SHELL, {
      title: 'Getting Started | My SaaS',
      description: 'Set up your project in five minutes.',
    });
    expect(out).toContain('<title>Getting Started | My SaaS</title>');
    expect(out).toContain(
      '<meta name="description" content="Set up your project in five minutes." />'
    );
    expect(out).toContain('<meta property="og:title" content="Getting Started | My SaaS" />');
    expect(out).toContain(
      '<meta name="twitter:description" content="Set up your project in five minutes." />'
    );
    expect(out).not.toContain('Default description');
  });

  it('escapes metadata values so they cannot break out of attributes', () => {
    const out = injectSeo(SHELL, {
      title: 'A "quoted" <title>',
      description: 'desc with "quotes" & <tags>',
    });
    expect(out).toContain('<title>A &quot;quoted&quot; &lt;title&gt;</title>');
    expect(out).toContain('content="desc with &quot;quotes&quot; &amp; &lt;tags&gt;"');
    expect(out).not.toContain('content="desc with "');
  });

  it('adds canonical link and rewrites og:url', () => {
    const out = injectSeo(SHELL, {
      title: 't',
      description: 'd',
      canonical: 'https://example.com/docs/getting-started',
    });
    expect(out).toContain(
      '<link rel="canonical" href="https://example.com/docs/getting-started" />'
    );
    expect(out).toContain(
      '<meta property="og:url" content="https://example.com/docs/getting-started" />'
    );
  });

  it('injects JSON-LD with < escaped so data cannot close the script tag', () => {
    const out = injectSeo(SHELL, {
      title: 't',
      description: 'd',
      jsonLd: { '@type': 'TechArticle', headline: '</script><script>alert(1)</script>' },
    });
    expect(out).toContain('<script type="application/ld+json">');
    expect(out).not.toContain('</script><script>alert(1)');
    expect(out).toContain('\\u003c/script>\\u003cscript>');
  });

  it('injects content HTML into the root div', () => {
    const out = injectSeo(SHELL, {
      title: 't',
      description: 'd',
      html: '<main><h1>Hello</h1></main>',
    });
    expect(out).toContain('<div id="root"><noscript><main><h1>Hello</h1></main></noscript></div>');
  });

  // Regression: String.replace expands $-patterns ($1, $&, $`, $', $$) in
  // replacement STRINGS after escaping has run; injectSeo must use replacement
  // functions so dollar signs in benign content survive verbatim.
  it('preserves literal $-patterns in escaped metadata', () => {
    const out = injectSeo(SHELL, {
      title: 'Price $1 $$ $& end',
      description: "Plans start at $1 per month, $` and $' included.",
    });
    expect(out).toContain('<title>Price $1 $$ $&amp; end</title>');
    expect(out).toContain('content="Plans start at $1 per month, $` and $&#39; included."');
  });

  it('preserves literal $-patterns in JSON-LD and content HTML', () => {
    const out = injectSeo(SHELL, {
      title: 't',
      description: 'd',
      jsonLd: { code: 'DO $$ BEGIN END $$; with $` inside' },
      html: "<pre>DO $$ BEGIN END $$;</pre> tail $' marker",
    });
    expect(out).toContain('"code":"DO $$ BEGIN END $$; with $` inside"');
    expect(out).toContain(
      "<div id=\"root\"><noscript><pre>DO $$ BEGIN END $$;</pre> tail $' marker</noscript></div>"
    );
  });
});

describe('createSeoShell', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function setup(opts: { manifest?: object | null; shell?: boolean } = {}) {
    dir = mkdtempSync(join(tmpdir(), 'seo-test-'));
    const shellPath = join(dir, 'index.html');
    const manifestPath = join(dir, 'route-meta.json');
    if (opts.shell !== false) writeFileSync(shellPath, SHELL);
    if (opts.manifest !== null) {
      writeFileSync(
        manifestPath,
        JSON.stringify(
          opts.manifest ?? {
            routes: {
              '/docs/getting-started': {
                title: 'Getting Started | My SaaS',
                description: 'Docs',
              },
            },
          }
        )
      );
    }
    return createSeoShell(shellPath, manifestPath);
  }

  it('injects metadata for known routes', () => {
    const shell = setup();
    expect(shell.render('/docs/getting-started')).toContain(
      '<title>Getting Started | My SaaS</title>'
    );
  });

  it('normalizes trailing slashes', () => {
    const shell = setup();
    expect(shell.render('/docs/getting-started/')).toContain(
      '<title>Getting Started | My SaaS</title>'
    );
  });

  it('renders the plain shell for routes without metadata', () => {
    const shell = setup();
    expect(shell.render('/dashboard')).toBe(SHELL);
  });

  it('serves the plain shell when the manifest is missing', () => {
    const shell = setup({ manifest: null });
    expect(shell.render('/docs/getting-started')).toBe(SHELL);
  });

  it('returns null when the shell itself is unreadable', () => {
    const shell = setup({ shell: false });
    expect(shell.render('/')).toBeNull();
  });

  describe('handler', () => {
    function mount(shell: ReturnType<typeof setup>) {
      const app = new Hono();
      app.get('/*', shell.handler);
      return app;
    }

    it('serves the injected shell with an ETag and no-cache', async () => {
      const app = mount(setup());
      const res = await app.request('/docs/getting-started');
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('<title>Getting Started | My SaaS</title>');
      expect(res.headers.get('Cache-Control')).toBe('no-cache');
      expect(res.headers.get('ETag')).toMatch(/^"[^"]+"$/);
    });

    it('returns 304 with no body when If-None-Match matches', async () => {
      const app = mount(setup());
      const first = await app.request('/docs/getting-started');
      const etag = first.headers.get('ETag') as string;
      const res = await app.request('/docs/getting-started', {
        headers: { 'If-None-Match': etag },
      });
      expect(res.status).toBe(304);
      expect(await res.text()).toBe('');
      expect(res.headers.get('ETag')).toBe(etag);
    });

    it('matches If-None-Match lists and the * wildcard', async () => {
      const app = mount(setup());
      const etag = (await app.request('/docs/getting-started')).headers.get('ETag') as string;
      const listed = await app.request('/docs/getting-started', {
        headers: { 'If-None-Match': `"stale", ${etag}` },
      });
      expect(listed.status).toBe(304);
      const wildcard = await app.request('/docs/getting-started', {
        headers: { 'If-None-Match': '*' },
      });
      expect(wildcard.status).toBe(304);
    });

    it('serves 200 when If-None-Match does not match', async () => {
      const app = mount(setup());
      const res = await app.request('/docs/getting-started', {
        headers: { 'If-None-Match': '"something-stale"' },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('<title>Getting Started | My SaaS</title>');
    });

    it('gives the same route a stable ETag and distinct routes distinct ETags', async () => {
      const app = mount(setup());
      const a = (await app.request('/docs/getting-started')).headers.get('ETag');
      const b = (await app.request('/docs/getting-started')).headers.get('ETag');
      const plain = (await app.request('/dashboard')).headers.get('ETag');
      expect(a).toBe(b);
      expect(plain).toMatch(/^"[^"]+"$/);
      expect(plain).not.toBe(a);
    });

    it('404s paths that are neither manifest routes nor private routes', async () => {
      const app = mount(setup());
      for (const path of ['/no-such-page', '/docs/no-such-doc', '/blog/old-slug/']) {
        const res = await app.request(path);
        expect(res.status, path).toBe(404);
        // Still the SPA shell, so the client renders its NotFound page.
        expect(await res.text()).toBe(SHELL);
        expect(res.headers.get('ETag')).toBeNull();
      }
    });

    it('serves private routes 200 with X-Robots-Tag: noindex', async () => {
      const app = mount(setup());
      for (const path of ['/dashboard', '/settings/profile', '/admin', '/admin/users/']) {
        const res = await app.request(path);
        expect(res.status, path).toBe(200);
        expect(res.headers.get('X-Robots-Tag'), path).toBe('noindex');
      }
    });

    it('leaves manifest routes indexable', async () => {
      const app = mount(setup());
      const res = await app.request('/docs/getting-started');
      expect(res.headers.get('X-Robots-Tag')).toBeNull();
    });

    it('serves every route 200 when the manifest is missing (broken build never 404s the site)', async () => {
      const app = mount(setup({ manifest: null }));
      const res = await app.request('/docs/getting-started');
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Robots-Tag')).toBeNull();
    });

    it('404s when the shell itself is unreadable', async () => {
      const app = mount(setup({ shell: false }));
      const res = await app.request('/');
      expect(res.status).toBe(404);
    });
  });
});

// One image runs in every environment of a project, so the page has to differ
// by the server's environment, not by the build (lib/client-settings.ts).
describe('client settings at request time', () => {
  // What the build writes: tokens where the per-environment values go.
  const BUILT = `<!DOCTYPE html>
<html>
  <head>
    <title>My SaaS</title>
    <meta name="description" content="Default description" />
    <meta property="og:title" content="My SaaS" />
    <meta property="og:description" content="Default description" />
    <meta property="og:url" content="%SITE_URL%" />
    <meta property="og:image" content="%SITE_URL%/og-image.png" />
    <meta name="twitter:title" content="My SaaS" />
    <meta name="twitter:description" content="Default description" />
    <!-- %ANALYTICS% -->
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>`;
  const MANIFEST = {
    routes: {
      '/docs/getting-started': {
        title: 'Getting Started',
        description: 'Docs',
        canonical: '%SITE_URL%/docs/getting-started',
        jsonLd: { '@type': 'TechArticle', url: '%SITE_URL%/docs/getting-started' },
      },
    },
  };
  const STAGING = clientSettingsFromEnv({ SITE_URL: 'https://staging.example.com' });
  const PRODUCTION = clientSettingsFromEnv({
    SITE_URL: 'https://example.com',
    PLAUSIBLE_DOMAIN: 'example.com',
  });
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function build() {
    dir = mkdtempSync(join(tmpdir(), 'seo-env-test-'));
    writeFileSync(join(dir, 'index.html'), BUILT);
    writeFileSync(join(dir, 'route-meta.json'), JSON.stringify(MANIFEST));
    writeFileSync(join(dir, 'sitemap.xml'), '<loc>%SITE_URL%/pricing</loc>');
    return {
      shell: (settings: typeof STAGING) =>
        createSeoShell(join(dir, 'index.html'), join(dir, 'route-meta.json'), [], settings),
      files: (settings: typeof STAGING) => {
        const app = new Hono();
        app.get('/*', createSiteUrlFiles(dir, settings), (c) => c.text('next', 418));
        return app;
      },
    };
  }

  it('serves one built index.html differently under two environments', () => {
    const built = build();
    const staging = built.shell(STAGING).render('/') as string;
    const production = built.shell(PRODUCTION).render('/') as string;
    expect(staging).toContain('<meta property="og:url" content="https://staging.example.com" />');
    expect(staging).not.toContain('<script');
    expect(production).toContain('<meta property="og:url" content="https://example.com" />');
    expect(production).toContain(
      '<script defer data-domain="example.com" src="https://plausible.io/js/script.js"></script>'
    );
    for (const html of [staging, production]) expect(html).not.toContain('%');
  });

  it("fills the origin in a route's canonical, og:url and JSON-LD", () => {
    const html = build().shell(PRODUCTION).render('/docs/getting-started') as string;
    expect(html).toContain('<link rel="canonical" href="https://example.com/docs/getting-started" />');
    expect(html).toContain('<meta property="og:url" content="https://example.com/docs/getting-started" />');
    expect(html).toContain('"url":"https://example.com/docs/getting-started"');
    expect(html).not.toContain('%SITE_URL%');
  });

  it('gives each environment its own ETag', async () => {
    const built = build();
    const etag = async (settings: typeof STAGING) => {
      const app = new Hono();
      app.get('/*', built.shell(settings).handler);
      return (await app.request('/docs/getting-started')).headers.get('ETag');
    };
    expect(await etag(STAGING)).not.toBe(await etag(PRODUCTION));
  });

  it('serves the sitemap with the origin filled in, as XML', async () => {
    const built = build();
    const res = await built.files(STAGING).request('/sitemap.xml');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/xml; charset=utf-8');
    expect(await res.text()).toBe('<loc>https://staging.example.com/pricing</loc>');
    expect(await (await built.files(PRODUCTION).request('/sitemap.xml')).text()).toBe(
      '<loc>https://example.com/pricing</loc>'
    );
  });

  // What src/server/index.ts runs in production: the routes in their order.
  // The static middleware would serve the build's tokens as they are, so the
  // filled routes must come first.
  it('the production routes serve every page and file filled in', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'seo-dist-test-'));
    try {
      mkdirSync(join(dist, 'client', 'assets'), { recursive: true });
      mkdirSync(join(dist, 'seo'));
      writeFileSync(join(dist, 'client', 'index.html'), BUILT);
      writeFileSync(join(dist, 'client', 'robots.txt'), 'Sitemap: %SITE_URL%/sitemap.xml');
      writeFileSync(join(dist, 'client', 'assets', 'app.js'), 'ok');
      const home = { title: 'Home', description: 'Home', canonical: '%SITE_URL%' };
      const manifest = { routes: { ...MANIFEST.routes, '/': home } };
      writeFileSync(join(dist, 'seo', 'route-meta.json'), JSON.stringify(manifest));
      const app = new Hono();
      serveClient(app, dist, PRODUCTION);
      const page = async (path: string) => {
        const res = await app.request(path);
        return { status: res.status, body: await res.text() };
      };
      // The home page, a manifest route, a private page and an unknown path
      // (a real 404, still the filled shell).
      for (const [path, code] of [
        ['/', 200],
        ['/docs/getting-started', 200],
        ['/reset-password', 200],
        ['/no/such/page', 404],
      ] as const) {
        const { status, body } = await page(path);
        expect(status, path).toBe(code);
        expect(body, path).toContain('content="https://example.com');
        expect(body, path).toContain('data-domain="example.com"');
        expect(body, path).not.toContain('%');
      }
      expect(await page('/robots.txt')).toEqual({
        status: 200,
        body: 'Sitemap: https://example.com/sitemap.xml',
      });
      expect(await page('/assets/app.js')).toEqual({ status: 200, body: 'ok' });
      // The built file itself is never served with its tokens.
      const raw = await app.request('/index.html');
      expect(raw.status).toBe(301);
      expect(raw.headers.get('Location')).toBe('/');
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });

  it('src/server/index.ts registers those routes in production', () => {
    const index = readFileSync(join(import.meta.dirname, '../../../src/server/index.ts'), 'utf-8');
    expect(index).toMatch(
      /\nif \(process\.env\.NODE_ENV === 'production'\) \{[^}]*\n {2}serveClient\(app\);\n\} else \{/
    );
  });

  it('passes on a file the build did not write, and any path it does not own', async () => {
    const app = build().files(PRODUCTION);
    expect((await app.request('/rss.xml')).status).toBe(418);
    writeFileSync(join(dir, 'other.xml'), '%SITE_URL%');
    expect((await app.request('/other.xml')).status).toBe(418);
  });
});
