import { describe, expect, it } from 'vitest';
import { checkClientSettings, clientSettingsProblems } from '../../e2e/checks/client-settings.js';

// What the deployed app serves once it has filled in its own origin
// (carbon/src/server/lib/client-settings.ts).
const O = 'https://app.example.com';
const served = {
  home: `<head><meta property="og:url" content="${O}" /><script defer data-domain="x"></script></head>`,
  sitemap: `<urlset><url><loc>${O}</loc></url><url><loc>${O}/pricing</loc></url></urlset>`,
  robots: `User-agent: *\nAllow: /\n\nSitemap: ${O}/sitemap.xml\n`,
};

describe('clientSettingsProblems', () => {
  it('finds nothing wrong with pages that carry the environment origin', () => {
    expect(clientSettingsProblems(O, served)).toEqual([]);
  });

  it("names another environment's origin wherever it is served", () => {
    const other = 'https://staging.example.com';
    const pages = {
      home: served.home.replaceAll(O, other),
      sitemap: served.sitemap.replaceAll(O, other),
      robots: served.robots.replaceAll(O, other),
    };
    expect(clientSettingsProblems(O, pages)).toEqual([
      `/ has og:url "${other}", not ${O}`,
      `/sitemap.xml names ${other}, not ${O}`,
      `/robots.txt does not name ${O}/sitemap.xml`,
    ]);
  });

  it('names every token served unfilled', () => {
    const pages = {
      home: '<meta property="og:url" content="%SITE_URL%" /><!-- %ANALYTICS% -->',
      sitemap: '<loc>%SITE_URL%/pricing</loc>',
      robots: 'Sitemap: %SITE_URL%/sitemap.xml',
    };
    expect(clientSettingsProblems(O, pages)).toEqual(
      expect.arrayContaining([
        '/ serves %SITE_URL% unfilled',
        '/ serves %ANALYTICS% unfilled',
        '/sitemap.xml serves %SITE_URL% unfilled',
        '/robots.txt serves %SITE_URL% unfilled',
      ]),
    );
  });

  it('a missing og:url or an empty sitemap is a problem, not a pass', () => {
    expect(clientSettingsProblems(O, { ...served, home: '<head></head>' })).toEqual([
      `/ has og:url missing, not ${O}`,
    ]);
    expect(clientSettingsProblems(O, { ...served, sitemap: '<urlset></urlset>' })).toEqual([
      '/sitemap.xml has no <loc>',
    ]);
  });

  it('a host that only starts with the origin is another origin', () => {
    const sitemap = `<loc>${O}.evil.test/x</loc>`;
    expect(clientSettingsProblems(O, { ...served, sitemap })).toEqual([
      `/sitemap.xml names ${O}.evil.test/x, not ${O}`,
    ]);
  });
});

describe('checkClientSettings', () => {
  const deploy = async (url: string) => {
    const body = { [`${O}/`]: served.home, [`${O}/sitemap.xml`]: served.sitemap }[url];
    if (body) return new Response(body);
    if (url === `${O}/robots.txt`) return new Response(served.robots);
    return new Response('not found', { status: 404 });
  };

  it('passes on the served pages of the domain', async () => {
    const r = await checkClientSettings('app.example.com', {
      fetcher: deploy,
      sleep: async () => {},
    });
    expect(r).toMatchObject({ checkName: 'client_settings_origin', status: 'pass' });
  });

  it('reports a skip, never a pass, without a domain', async () => {
    const r = await checkClientSettings('', { fetcher: deploy });
    expect(r.status).toBe('skip');
  });

  it('fails with the path that never answered', async () => {
    const r = await checkClientSettings('app.example.com', {
      fetcher: async (url) =>
        url.endsWith('/robots.txt') ? new Response('', { status: 500 }) : deploy(url),
      sleep: async () => {},
    });
    expect(r).toMatchObject({ status: 'fail', errorMessage: 'GET /robots.txt answered HTTP 500' });
  });
});
