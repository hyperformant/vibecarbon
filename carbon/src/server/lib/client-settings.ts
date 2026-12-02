/**
 * Per-environment client settings: values that differ between this project's
 * environments (its public origin, its Plausible analytics) and still have to
 * reach the browser.
 *
 * One app image runs in every environment, so these are never build-time
 * `VITE_*` values: Vite would bake one environment's value into the bundle
 * that every environment serves. The build leaves tokens instead, and the
 * running server fills them from its own environment (SITE_URL,
 * PLAUSIBLE_DOMAIN, PLAUSIBLE_SCRIPT_URL) when it serves the page:
 *
 * - `%SITE_URL%`: the public origin, in index.html's og:url / og:image /
 *   twitter:image tags and in what scripts/generate-*.ts write (sitemap,
 *   robots.txt, RSS, llms.txt, the SEO route manifest).
 * - `<!-- %ANALYTICS% -->`: where the Plausible script tag goes.
 *
 * The server applies this in lib/seo.ts; `vite` dev applies the same function
 * to the index.html it serves (vite.config.ts). Pure, so both can import it.
 */

import { escapeHtml } from './html.ts';

/** The public-origin token the build leaves for the server to fill. */
export const SITE_URL_TOKEN = '%SITE_URL%';

/** Where index.html gets the analytics script tag. */
export const ANALYTICS_MARKER = '<!-- %ANALYTICS% -->';

const PLAUSIBLE_CLOUD_SCRIPT = 'https://plausible.io/js/script.js';

export interface ClientSettings {
  /** The public origin (no path, no trailing slash), or null when unset. */
  siteUrl: string | null;
  /** Plausible, or null while analytics is off. */
  plausible: { domain: string; scriptUrl: string; origin: string } | null;
}

/** An http(s) URL, or null when it is missing or unparseable. */
function httpUrl(value: string | undefined): URL | null {
  if (!value?.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/** The settings an environment holds. Analytics is on only with a domain and a usable script URL. */
export function clientSettingsFromEnv(env: Record<string, string | undefined>): ClientSettings {
  const domain = env.PLAUSIBLE_DOMAIN?.trim();
  const script = httpUrl(env.PLAUSIBLE_SCRIPT_URL || PLAUSIBLE_CLOUD_SCRIPT);
  return {
    siteUrl: httpUrl(env.SITE_URL)?.origin ?? null,
    plausible: domain && script ? { domain, scriptUrl: script.href, origin: script.origin } : null,
  };
}

/**
 * Fill the tokens in `text` (index.html, or a generated file that names the
 * origin). Every value is HTML-escaped. An unset origin drops the meta tags
 * that carry it and leaves the rest as paths; analytics off drops the tag.
 */
export function applyClientSettings(text: string, settings: ClientSettings): string {
  const { siteUrl, plausible } = settings;
  let out = siteUrl ? text : text.replace(/[ \t]*<meta [^>]*%SITE_URL%[^>]*>\r?\n?/g, '');
  out = out.split(SITE_URL_TOKEN).join(siteUrl ? escapeHtml(siteUrl) : '');
  const tag = plausible
    ? `<script defer data-domain="${escapeHtml(plausible.domain)}" src="${escapeHtml(plausible.scriptUrl)}"></script>`
    : '';
  return out.split(ANALYTICS_MARKER).join(tag);
}
