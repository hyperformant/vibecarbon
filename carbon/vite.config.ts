import path from 'node:path';
import mdx from '@mdx-js/rollup';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import rehypeAutolinkHeadings from 'rehype-autolink-headings';
import rehypeSlug from 'rehype-slug';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkMdxFrontmatter from 'remark-mdx-frontmatter';
import { createLogger, defineConfig } from 'vite';
import { readEnvFiles } from './scripts/lib/dotenv.js';
import { isViteUrlBannerLine } from './scripts/lib/vite-log-filter.js';
import { applyClientSettings, clientSettingsFromEnv } from './src/server/lib/client-settings.ts';

// Calculate ports based on offset and overrides
function getPort(envVarName: string, defaultPort: number, offset: number): number {
  const override = process.env[envVarName];
  if (override) return Number.parseInt(override, 10);
  return defaultPort + offset;
}

export default defineConfig(({ mode }) => {
  // Read env from project root (where .env/.env.local live). Shell wins over
  // the files; Vite still loads import.meta.env.VITE_* itself for the client.
  // Config-side read only: .env and .env.local, no .env.[mode] files — the
  // template ships none; import.meta.env.VITE_* still honours them via Vite's
  // own loader.
  const env = { ...readEnvFiles(path.resolve(import.meta.dirname)), ...process.env };

  const portOffset = Number.parseInt(env.DEV_PORT_OFFSET || '0', 10);
  const vitePort = getPort('DEV_VITE_PORT', 5173, portOffset);
  const apiPort = getPort('DEV_API_PORT', 3000, portOffset);
  const traefikPort = getPort('DEV_TRAEFIK_PORT', 80, portOffset);
  // The admin panels live at /admin/<name> on the app's origin in every mode;
  // in dev, Traefik serves them, so Vite hands those paths to it.
  const adminPanels = Object.fromEntries(
    ['/admin/traefik', '/admin/grafana', '/admin/n8n', '/admin/metabase'].map((p) => [
      p,
      { target: `http://localhost:${traefikPort}`, ws: true },
    ])
  );

  // Dev serves index.html itself, so it fills in the per-environment values
  // the production server fills in, with the same function
  // (src/server/lib/client-settings.ts). SITE_URL in .env names the default
  // port; DEV_PORT_OFFSET moves Vite, so the dev origin follows it.
  const devSettings = clientSettingsFromEnv({
    ...env,
    SITE_URL: portOffset !== 0 ? `http://localhost:${vitePort}` : env.SITE_URL,
  });

  const logger = createLogger();
  const baseInfo = logger.info.bind(logger);
  // Our dev.js banner is the single source of truth for service URLs; drop
  // Vite's redundant Local/Network/"press h" lines but keep readiness, HMR,
  // warnings, and errors.
  logger.info = (msg, options) => {
    if (isViteUrlBannerLine(msg)) return;
    baseInfo(msg, options);
  };

  return {
    customLogger: logger,

    plugins: [
      mdx({
        remarkPlugins: [remarkFrontmatter, remarkGfm, remarkMdxFrontmatter],
        rehypePlugins: [rehypeSlug, [rehypeAutolinkHeadings, { behavior: 'wrap' }]],
      }),
      react(),
      tailwindcss(),
      {
        name: 'client-settings',
        apply: 'serve',
        transformIndexHtml: (html) => applyClientSettings(html, devSettings),
      },
    ],

    root: 'src/client',
    envDir: '../..',

    build: {
      outDir: '../../dist/client',
      emptyOutDir: true,
      // Security: Explicitly disable source maps in production builds
      // Using mode check since NODE_ENV may not be set during Vite build
      sourcemap: mode === 'development',
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (
              id.includes('node_modules/react-dom/') ||
              id.includes('node_modules/react/') ||
              id.includes('node_modules/react-router')
            )
              return 'vendor-react';
            if (id.includes('node_modules/@tanstack/react-query')) return 'vendor-query';
            // DO NOT split recharts into its own chunk. With rolldown-vite (Vite 8 +
            // rolldown 1.x), splitting a CJS-React consumer causes rolldown to bundle
            // a *second* copy of React inside that chunk to satisfy the CJS interop
            // for `import * as React from 'react'`. The main entry then imports its
            // React namespace (X.lazy, X.useState) from the recharts chunk while
            // page chunks still import from vendor-react — two Reacts in one app.
            // React.lazy elements created by one and rendered by the other resolve
            // to {} and React throws minified #306 ("Lazy element type must resolve
            // to a class or function") on first render → ErrorBoundary catches →
            // white screen. Verified 2026-05-26 against rolldown 1.0.1 by patching
            // the deployed vendor-react and dumping the failing lazy's payload.
            // Leave recharts in the default chunk so React stays single-copy.
            // if (id.includes('node_modules/recharts')) return 'vendor-charts';
            if (id.includes('node_modules/framer-motion')) return 'vendor-motion';
            if (
              id.includes('node_modules/cmdk') ||
              id.includes('node_modules/vaul') ||
              id.includes('node_modules/sonner') ||
              id.includes('node_modules/embla-carousel-react')
            )
              return 'vendor-ui';
          },
        },
      },
    },

    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, './src/client'),
        '@shared': path.resolve(import.meta.dirname, './src/shared'),
        '@content': path.resolve(import.meta.dirname, './content'),
      },
    },

    server: {
      port: vitePort,
      // dev.js prints the URLs, so Vite must fail on a busy port, not move to the next one.
      strictPort: true,
      // Listen on all interfaces so Docker containers can reach Vite via host.docker.internal
      // This enables accessing the app at http://app.localhost through Traefik
      host: true,
      proxy: {
        ...adminPanels,
        '/api': {
          target: `http://localhost:${apiPort}`,
          changeOrigin: true,
          // Let React Router handle /api/docs — don't proxy it to the backend
          bypass(req) {
            if (req.url === '/api/docs') return req.url;
          },
        },
      },
    },
  };
});
