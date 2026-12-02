import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ConfigEnv, Plugin, UserConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * `vite` dev serves index.html itself, so it fills in the per-environment
 * values with the same function the production server uses
 * (src/server/lib/client-settings.ts). Without it, dev pages carry the bare
 * tokens.
 */
const indexHtml = readFileSync(resolve(import.meta.dirname, '../../../src/client/index.html'), 'utf-8');

async function devPlugin(): Promise<Plugin> {
  const { default: config } = await import('../../../vite.config');
  const resolved = (config as (env: ConfigEnv) => UserConfig)({
    mode: 'development',
    command: 'serve',
  });
  const plugin = (resolved.plugins as Plugin[]).find((p) => p?.name === 'client-settings');
  if (!plugin) throw new Error('vite.config.ts has no client-settings plugin');
  return plugin;
}

describe('vite dev fills in the client settings', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('fills the origin and the analytics tag into the index.html it serves', async () => {
    vi.stubEnv('SITE_URL', 'http://localhost:5173');
    vi.stubEnv('DEV_PORT_OFFSET', '0');
    vi.stubEnv('PLAUSIBLE_DOMAIN', 'dev.example.com');
    const plugin = await devPlugin();
    expect(plugin.apply).toBe('serve');
    const html = (plugin.transformIndexHtml as (html: string) => string)(indexHtml);
    expect(html).toContain('<meta property="og:url" content="http://localhost:5173" />');
    expect(html).toContain('data-domain="dev.example.com"');
    expect(html).not.toContain('%SITE_URL%');
    expect(html).not.toContain('%ANALYTICS%');
  });

  it('follows DEV_PORT_OFFSET to the port Vite moved to', async () => {
    vi.stubEnv('SITE_URL', 'http://localhost:5173');
    vi.stubEnv('DEV_PORT_OFFSET', '10');
    vi.stubEnv('DEV_VITE_PORT', '');
    const plugin = await devPlugin();
    const html = (plugin.transformIndexHtml as (html: string) => string)(indexHtml);
    expect(html).toContain('content="http://localhost:5183"');
  });
});
