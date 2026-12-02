import { describe, expect, it } from 'vitest';
import {
  ANALYTICS_MARKER,
  applyClientSettings,
  clientSettingsFromEnv,
} from '@server/lib/client-settings';

// The shape of the built index.html: the tokens the server fills in.
const SHELL = `<head>
    <meta property="og:url" content="%SITE_URL%" />
    <meta property="og:image" content="%SITE_URL%/og-image.png" />
    <meta name="twitter:image" content="%SITE_URL%/og-image.png" />
    <link rel="alternate" type="application/rss+xml" href="/rss.xml" />
    ${ANALYTICS_MARKER}
  </head>`;

describe('clientSettingsFromEnv', () => {
  it('takes the origin of SITE_URL, without path or trailing slash', () => {
    expect(clientSettingsFromEnv({ SITE_URL: 'https://App.example.com/x/' }).siteUrl).toBe(
      'https://app.example.com'
    );
  });

  it('leaves the origin unset when SITE_URL is missing, blank or not http(s)', () => {
    for (const SITE_URL of [undefined, '', '  ', 'not a url', 'javascript:alert(1)']) {
      expect(clientSettingsFromEnv({ SITE_URL }).siteUrl, String(SITE_URL)).toBeNull();
    }
  });

  it('turns analytics on with a domain, on Plausible Cloud by default', () => {
    expect(clientSettingsFromEnv({ PLAUSIBLE_DOMAIN: 'example.com' }).plausible).toEqual({
      domain: 'example.com',
      scriptUrl: 'https://plausible.io/js/script.js',
      origin: 'https://plausible.io',
    });
  });

  it('derives the CSP origin from a self-hosted script URL', () => {
    const { plausible } = clientSettingsFromEnv({
      PLAUSIBLE_DOMAIN: 'example.com',
      PLAUSIBLE_SCRIPT_URL: 'https://stats.example.com:8443/js/script.js',
    });
    expect(plausible?.origin).toBe('https://stats.example.com:8443');
  });

  it('keeps analytics off without a domain, or with a script URL that is not http(s)', () => {
    expect(clientSettingsFromEnv({ PLAUSIBLE_DOMAIN: '' }).plausible).toBeNull();
    expect(clientSettingsFromEnv({ PLAUSIBLE_SCRIPT_URL: 'https://p.example/s.js' }).plausible).toBeNull();
    for (const PLAUSIBLE_SCRIPT_URL of ['not a url', 'javascript:alert(1)', 'data:text/javascript,1']) {
      expect(
        clientSettingsFromEnv({ PLAUSIBLE_DOMAIN: 'example.com', PLAUSIBLE_SCRIPT_URL }).plausible,
        PLAUSIBLE_SCRIPT_URL
      ).toBeNull();
    }
  });
});

describe('applyClientSettings', () => {
  it('fills the origin and renders the analytics tag', () => {
    const out = applyClientSettings(
      SHELL,
      clientSettingsFromEnv({ SITE_URL: 'https://app.example.com', PLAUSIBLE_DOMAIN: 'app.example.com' })
    );
    expect(out).toContain('<meta property="og:url" content="https://app.example.com" />');
    expect(out).toContain('<meta property="og:image" content="https://app.example.com/og-image.png" />');
    expect(out).toContain('<meta name="twitter:image" content="https://app.example.com/og-image.png" />');
    expect(out).toContain(
      '<script defer data-domain="app.example.com" src="https://plausible.io/js/script.js"></script>'
    );
    expect(out).not.toContain('%');
  });

  it('HTML-escapes every value', () => {
    const out = applyClientSettings(SHELL, {
      siteUrl: 'https://a"b&c.example',
      plausible: {
        domain: '"><script>alert(1)</script>',
        scriptUrl: 'https://p.example/s.js?a=1&b="x"',
        origin: 'https://p.example',
      },
    });
    expect(out).toContain('content="https://a&quot;b&amp;c.example"');
    expect(out).toContain('data-domain="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
    expect(out).toContain('src="https://p.example/s.js?a=1&amp;b=&quot;x&quot;"');
    expect(out).not.toContain('<script>alert(1)');
  });

  it('keeps literal $-patterns in values', () => {
    const out = applyClientSettings(SHELL, {
      siteUrl: null,
      plausible: { domain: "$1$&$`$'", scriptUrl: 'https://p.example/s.js', origin: 'https://p.example' },
    });
    expect(out).toContain('data-domain="$1$&amp;$`$&#39;"');
  });

  it('drops the tags of unset values and never renders a token or undefined', () => {
    const out = applyClientSettings(SHELL, clientSettingsFromEnv({}));
    expect(out).not.toContain('og:url');
    expect(out).not.toContain('og:image');
    expect(out).not.toContain('twitter:image');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('%');
    expect(out).not.toContain('undefined');
    // Everything else stays.
    expect(out).toContain('<link rel="alternate" type="application/rss+xml" href="/rss.xml" />');
  });

  it('fills a generated file that names the origin, and leaves paths when it is unset', () => {
    const sitemap = '<loc>%SITE_URL%/blog</loc>\nSitemap: %SITE_URL%/sitemap.xml';
    expect(applyClientSettings(sitemap, clientSettingsFromEnv({ SITE_URL: 'https://a.example' }))).toBe(
      '<loc>https://a.example/blog</loc>\nSitemap: https://a.example/sitemap.xml'
    );
    expect(applyClientSettings(sitemap, clientSettingsFromEnv({}))).toBe(
      '<loc>/blog</loc>\nSitemap: /sitemap.xml'
    );
  });
});
