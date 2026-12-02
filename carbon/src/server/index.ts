import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createMiddleware } from 'hono/factory';
import { secureHeaders } from 'hono/secure-headers';
import { timeout } from 'hono/timeout';
import { auth } from './auth';
import { pool } from './db/client';
import { startDatabase } from './db/startup';
import { startHostMaintenanceEmails } from './jobs/host-maintenance-email';
import { clientSettingsFromEnv } from './lib/client-settings';
import { buildConnectSrc } from './lib/csp';
import { isApiDocsEnabled } from './lib/docs-settings';
import { env } from './lib/env';
import { handleAppError } from './lib/errors';
import { logger } from './lib/logger';
import { createRateLimiter } from './lib/rate-limiter';
import { createSeoShell, createSiteUrlFiles, SITE_URL_FILES } from './lib/seo';
import { accessLog } from './middleware/access-log';
import { applyAuthRateLimits } from './middleware/auth-rate-limits';
import { apiCors } from './middleware/cors';
import { crawlerTracking } from './middleware/crawler-tracking';
import { csrfProtection } from './middleware/csrf';
import { migrationsGate } from './middleware/migrations-gate';
import { sessionMiddleware } from './middleware/session';
import { servicesStatusRoutes } from './routes/_internal/services-status';
import { verifyRoleRoutes } from './routes/_internal/verify-role';
import { healthRoutes } from './routes/health';
import { v1Routes } from './routes/v1';
import { adminContactRoutes } from './routes/v1/admin/contact';
import { crawlerRoutes } from './routes/v1/admin/crawlers';
import { hostMaintenanceRoutes } from './routes/v1/admin/host-maintenance';
import { jobsRoutes } from './routes/v1/admin/jobs';
import { adminNewsletterRoutes } from './routes/v1/admin/newsletter';
import { authRoutes } from './routes/v1/auth';
import { billingRoutes } from './routes/v1/billing';
import { contactRoutes } from './routes/v1/contact';
import { fileReadRoutes, filesRoutes } from './routes/v1/files';
import { newsletterRoutes } from './routes/v1/newsletter';
import { performanceRoutes } from './routes/v1/performance';
import { statsRoutes } from './routes/v1/stats';
import { themeRoutes } from './routes/v1/theme';
import { billingWebhookRoutes } from './routes/webhooks/billing';
import type { HonoVariables } from './types';

const app = new Hono<{ Variables: HonoVariables }>();

// Anything a route throws without catching: generic 500 for the client, the
// error (database params stripped) for the log. Hono's default handler would
// console.error the raw error, and a Drizzle error's message carries every
// bound value of the failed query.
app.onError(handleAppError);

// ============================================================================
// SECURITY MIDDLEWARE
// ============================================================================

// Analytics (Plausible) CSP allowance. `configure analytics` sets
// PLAUSIBLE_* in .env; the tag the server renders into index.html
// (lib/client-settings.ts) can only load its script and POST /api/event if
// the CSP allows that origin. Derived from the configured script URL so
// Plausible Cloud and self-hosted instances both work, and from the same
// settings that render the tag, so an unconfigured project opens nothing.
// Without this the tag renders and every pageview is silently blocked
// (vibecarbon.com, 2026-08-23: 0 visitors under a perfectly rendered tag).
const plausibleOrigin = clientSettingsFromEnv(process.env).plausible?.origin ?? null;

// Security headers (X-Content-Type-Options, X-Frame-Options, etc.)
app.use(
  '*',
  secureHeaders({
    contentSecurityPolicy:
      process.env.NODE_ENV === 'production'
        ? {
            defaultSrc: ["'self'"],
            scriptSrc: [
              "'self'",
              "'unsafe-inline'",
              'https://static.cloudflareinsights.com',
              ...(plausibleOrigin ? [plausibleOrigin] : []),
            ],
            styleSrc: ["'self'", "'unsafe-inline'"],
            imgSrc: ["'self'", 'data:', 'https:'],
            // 'self' + SITE_URL, analytics, and the S3 endpoint origin (the
            // browser PUTs uploads straight to the presigned URL).
            connectSrc: buildConnectSrc({
              siteUrl: env.SITE_URL,
              s3Endpoint: env.S3_ENDPOINT,
              plausibleOrigin,
            }),
            fontSrc: ["'self'", 'data:'],
            objectSrc: ["'none'"],
            frameAncestors: ["'none'"],
          }
        : undefined,
    // HSTS: Force HTTPS for 1 year, include subdomains (production only)
    strictTransportSecurity:
      process.env.NODE_ENV === 'production' ? 'max-age=31536000; includeSubDomains' : false,
    xFrameOptions: 'DENY',
    xContentTypeOptions: 'nosniff',
    referrerPolicy: 'strict-origin-when-cross-origin',
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: 'same-origin',
  })
);

// Request timeout (30 seconds)
app.use('*', timeout(30000));

// Request logging
app.use('*', accessLog());

// Nothing but /api/health is served until the database migrations are
// applied (db/startup.ts verifyMigrationsAtStartup). Before every middleware that
// touches the database (crawler tracking, sessions).
app.use('*', migrationsGate());

// AI Visibility: record AI/search-crawler document fetches (fire-and-forget,
// never awaited). Deliberately registered here — on '*' and BEFORE the /api/*
// limiters — because crawlers fetch '/', '/docs/*', '/llms.txt' and the .md
// mirrors, never the API. The middleware itself filters out API/asset paths.
app.use('*', crawlerTracking);

// Rate limiting for API routes (100 requests per minute per IP)
app.use('/api/v1/*', createRateLimiter({ windowMs: 60 * 1000, max: 100 }));
// Both the exact liveness path AND the sub-paths: `/api/health` is an EXACT
// Hono match, so a bare `/api/health` rule would leave `/api/health/ready`
// (which does a DB round-trip) unlimited — an unauthenticated DB-amplification
// vector. Cover the bare path and the glob.
app.use('/api/health', createRateLimiter({ windowMs: 60 * 1000, max: 100 }));
app.use('/api/health/*', createRateLimiter({ windowMs: 60 * 1000, max: 100 }));

// Auth endpoints: a general budget plus strict per-IP caps on sign-in,
// sign-up, password reset, verification email and second factor (see
// middleware/auth-rate-limits.ts for each cap and why).
applyAuthRateLimits(app);

// Rate limiting for internal endpoints (higher threshold for infrastructure)
// These are called by Traefik for auth verification on each request
app.use('/api/_internal/*', createRateLimiter({ windowMs: 60 * 1000, max: 1000 }));

// Rate limiting for webhooks (higher threshold for external services)
// Stripe may send bursts of events (e.g., during subscription changes)
app.use('/api/webhooks/*', createRateLimiter({ windowMs: 60 * 1000, max: 500 }));

// CORS for SPA - restrict to allowed origins
app.use('/api/*', apiCors());

// Request body size limit. bodyLimit enforces the cap while READING the stream,
// not just by trusting the Content-Length header (which a client can under-state
// or omit with chunked transfer-encoding to smuggle an oversized body past a
// header-only check).
app.use(
  '/api/*',
  bodyLimit({
    maxSize: 10 * 1024 * 1024, // 10MB
    onError: (c) => c.json({ error: 'Request body too large' }, 413),
  })
);

// CSRF origin check on cookie-authenticated mutating requests, every content
// type (see middleware/csrf.ts; skips /api/auth, /api/webhooks, /api/_internal/verify-role).
app.use('/api/*', csrfProtection());

// Auth endpoints (sign-up, sign-in, sign-out, sessions, OAuth callbacks,
// email verification, password reset, magic link, admin plugin). Mounted
// before the session middleware: Better Auth reads its own cookies.
app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw));

// Session middleware: put the signed-in user (or null) on the context.
app.use('/api/*', sessionMiddleware);

// ============================================================================
// ROUTES
// ============================================================================

// Health check (public, used by load balancers)
app.route('/api/health', healthRoutes);

// Internal endpoints (for infrastructure, e.g., Traefik ForwardAuth)
// Rate-limited at higher threshold (1000/min) to allow infrastructure calls
app.route('/api/_internal/verify-role', verifyRoleRoutes);
app.route('/api/_internal/services/status', servicesStatusRoutes);

// Versioned API endpoints (authenticated)
app.route('/api/v1', v1Routes);
app.route('/api/v1/auth', authRoutes);
app.route('/api/v1/billing', billingRoutes);
app.route('/api/v1/admin/theme', themeRoutes);
app.route('/api/v1/admin/stats', statsRoutes);
app.route('/api/v1/admin/performance', performanceRoutes);

app.route('/api/v1/admin/jobs', jobsRoutes);
app.route('/api/v1/admin/host-maintenance', hostMaintenanceRoutes);
app.route('/api/v1/admin/crawlers', crawlerRoutes);
app.route('/api/v1/admin/contact', adminContactRoutes);
app.route('/api/v1/admin/newsletter', adminNewsletterRoutes);
app.route('/api/v1/contact', contactRoutes);
app.route('/api/v1/newsletter', newsletterRoutes);
app.route('/api/v1/files', filesRoutes);
app.route('/api/files', fileReadRoutes);

// Webhooks (no auth required, signature verified internally)
// Note: Must receive raw body for signature verification
app.route('/api/webhooks/billing', billingWebhookRoutes);

// Backwards compatibility: redirect old /api/* to /api/v1/*
app.get('/api/me', (c) => c.redirect('/api/v1/me', 301));
app.get('/api/organizations', (c) => c.redirect('/api/v1/organizations', 301));
app.post('/api/organizations', (c) => c.redirect('/api/v1/organizations', 307));

// ============================================================================
// API DOCUMENTATION
// ============================================================================

// Calculate API port for OpenAPI spec
const portOffset = Number.parseInt(process.env.DEV_PORT_OFFSET || '0', 10);
const apiPort = process.env.DEV_API_PORT || String(3000 + portOffset);

// OpenAPI spec
const openApiSpec = {
  openapi: '3.0.0',
  info: {
    title: '{{PROJECT_DISPLAY_NAME}} API',
    version: '1.0.0',
    description: 'API documentation for {{PROJECT_DISPLAY_NAME}}',
  },
  servers: [{ url: `http://localhost:${apiPort}`, description: 'Development server' }],
  paths: {
    '/api/health': {
      get: {
        summary: 'Health check',
        tags: ['Health'],
        responses: {
          '200': {
            description: 'Service is healthy',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string', example: 'ok' },
                    timestamp: { type: 'string', format: 'date-time' },
                    adminReady: {
                      type: 'boolean',
                      description: 'Whether the ADMIN_EMAIL super admin exists and can sign in',
                    },
                    adminStatus: {
                      type: 'string',
                      enum: ['pending', 'ready', 'skipped', 'refused', 'failed'],
                    },
                    migrationStatus: {
                      type: 'string',
                      enum: ['pending', 'applied', 'failed'],
                      description: 'Whether the database migrations are applied',
                    },
                    migrationError: {
                      type: 'string',
                      description: 'SQLSTATE of a failed migration (the app log has the error)',
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/v1/me': {
      get: {
        summary: 'Get current user',
        tags: ['User'],
        security: [{ sessionCookie: [] }],
        responses: {
          '200': { description: 'User info with memberships and role' },
          '401': { description: 'Unauthorized' },
        },
      },
    },
    '/api/v1/organizations': {
      get: {
        summary: 'List organizations',
        tags: ['Organizations'],
        security: [{ sessionCookie: [] }],
        responses: {
          '200': { description: 'List of organizations' },
          '401': { description: 'Unauthorized' },
        },
      },
      post: {
        summary: 'Create organization',
        tags: ['Organizations'],
        security: [{ sessionCookie: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'slug'],
                properties: {
                  name: { type: 'string' },
                  slug: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Organization created' },
          '400': { description: 'Bad request' },
          '401': { description: 'Unauthorized' },
        },
      },
    },
    '/api/v1/organizations/{orgId}': {
      patch: {
        summary: 'Rename organization (owner or admin)',
        tags: ['Organizations'],
        security: [{ sessionCookie: [] }],
        parameters: [{ name: 'orgId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name'],
                properties: {
                  name: { type: 'string', maxLength: 100 },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Organization renamed' },
          '400': { description: 'Bad request' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Not an owner or admin' },
          '404': { description: 'Organization not found or access denied' },
        },
      },
    },
    '/api/v1/billing/checkout': {
      post: {
        summary: 'Create checkout session',
        tags: ['Billing'],
        security: [{ sessionCookie: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['priceId', 'type'],
                properties: {
                  priceId: { type: 'string' },
                  type: { type: 'string', enum: ['user', 'organization'] },
                  organizationId: { type: 'string', format: 'uuid' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Checkout session URL' },
          '401': { description: 'Unauthorized' },
        },
      },
    },
    '/api/v1/contact/submit': {
      post: {
        summary: 'Submit contact form',
        description: 'Public endpoint, rate-limited (5 per 15 minutes). Honeypot spam protection.',
        tags: ['Contact'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'email', 'subject', 'message'],
                properties: {
                  name: { type: 'string', maxLength: 200 },
                  email: { type: 'string', format: 'email' },
                  subject: { type: 'string', maxLength: 300 },
                  message: { type: 'string', minLength: 10, maxLength: 5000 },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Submission received' },
          '400': { description: 'Validation error' },
          '429': { description: 'Rate limit exceeded' },
        },
      },
    },
    '/api/v1/newsletter/subscribe': {
      post: {
        summary: 'Subscribe to newsletter',
        description:
          'Public endpoint, rate-limited. Uses double opt-in (sends confirmation email).',
        tags: ['Newsletter'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  name: { type: 'string', maxLength: 200 },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Subscription initiated; check email to confirm' },
          '400': { description: 'Validation error' },
        },
      },
    },
    '/api/v1/admin/jobs': {
      get: {
        summary: 'List background jobs',
        tags: ['Admin'],
        security: [{ sessionCookie: [] }],
        responses: {
          '200': { description: 'Job summaries and execution history' },
          '403': { description: 'Forbidden: requires super admin' },
        },
      },
    },
    '/api/v1/admin/host-maintenance': {
      get: {
        summary: 'Which servers need a restart',
        tags: ['Admin'],
        security: [{ sessionCookie: [] }],
        responses: {
          '200': { description: 'Restart state per server, as the host reporter published it' },
          '403': { description: 'Forbidden: requires super admin' },
          '503': { description: 'The restart state could not be read' },
        },
      },
    },
    '/api/v1/admin/contact': {
      get: {
        summary: 'List contact submissions',
        tags: ['Admin'],
        security: [{ sessionCookie: [] }],
        responses: {
          '200': { description: 'Paginated contact submissions' },
          '403': { description: 'Forbidden: requires super admin' },
        },
      },
    },
    '/api/v1/admin/newsletter': {
      get: {
        summary: 'List newsletter subscribers',
        tags: ['Admin'],
        security: [{ sessionCookie: [] }],
        responses: {
          '200': { description: 'Paginated subscriber list' },
          '403': { description: 'Forbidden: requires super admin' },
        },
      },
    },
    '/api/webhooks/billing': {
      post: {
        summary: 'Billing webhook handler',
        description:
          'Provider-agnostic webhook endpoint. Detects Stripe/Paddle/Polar from active provider. Signature verified internally.',
        tags: ['Webhooks'],
        responses: {
          '200': { description: 'Webhook processed' },
          '400': { description: 'Invalid signature or payload' },
        },
      },
    },
    '/api/_internal/verify-role': {
      get: {
        summary: 'Verify user role (ForwardAuth)',
        description:
          'Internal endpoint for Traefik ForwardAuth. Verifies the vc-admin-token cookie and checks the user role.',
        tags: ['Internal'],
        parameters: [
          {
            name: 'role',
            in: 'query',
            description: 'Required role (e.g., admin)',
            schema: { type: 'string' },
          },
          {
            name: 'roles',
            in: 'query',
            description: 'Comma-separated list of acceptable roles',
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': { description: 'User authenticated and has required role' },
          '401': { description: 'Not authenticated' },
          '403': { description: 'Authenticated but lacks required role' },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      // The session cookie the auth API sets on sign-in (auth/index.ts). Better
      // Auth prefixes it with __Secure- when SITE_URL is https. There is no
      // Bearer token: a script must sign in and send the cookie, plus a
      // matching Origin on writes (AGENTS.md "CSRF").
      sessionCookie: {
        type: 'apiKey',
        in: 'cookie',
        name: `${env.SITE_URL.startsWith('https://') ? '__Secure-' : ''}better-auth.session_token`,
      },
    },
  },
};

// The API documentation surface (spec + both viewers) is gated on a runtime
// setting a super admin can flip, so the check has to happen per request
// rather than at mount time. isApiDocsEnabled() is cached and fails open.
const requireApiDocsEnabled = createMiddleware(async (c, next) => {
  if (!(await isApiDocsEnabled())) {
    return c.notFound();
  }
  await next();
});

// Serve OpenAPI spec under /api so Vite proxy works
app.get('/api/openapi.json', requireApiDocsEnabled, (c) => c.json(openApiSpec));

// API docs (dev-only dependencies, conditionally loaded)
if (process.env.NODE_ENV !== 'production') {
  const [{ apiReference }, { swaggerUI }] = await Promise.all([
    import('@scalar/hono-api-reference'),
    import('@hono/swagger-ui'),
  ]);
  app.get(
    '/api/docs',
    requireApiDocsEnabled,
    apiReference({
      url: '/api/openapi.json',
      pageTitle: '{{PROJECT_DISPLAY_NAME}} API',
      theme: 'purple',
    })
  );
  app.get('/api/swagger', requireApiDocsEnabled, swaggerUI({ url: '/api/openapi.json' }));
}

// ============================================================================
// STATIC FILE SERVING (Production) / API Docs redirect (Development)
// ============================================================================

if (process.env.NODE_ENV === 'production') {
  // Serve the SPA shell with per-route title/meta, JSON-LD, and content HTML
  // spliced in (built by scripts/generate-seo.ts) so crawlers that don't
  // execute JS see real content; hydration replaces it for browsers.
  // The handler memoizes rendered HTML per route and serves content-hash
  // ETags, answering If-None-Match revalidations with 304 (pairs with the
  // no-cache policy below: cheap revalidation instead of re-download).
  const seoShell = createSeoShell();

  // Must come before the '/*' static middleware, whose directory-index
  // resolution would otherwise serve the raw index.html for '/'.
  app.get('/', seoShell.handler);

  // Sitemap, robots.txt, RSS and llms.txt name the public origin, which the
  // build leaves as a token: served with this environment's origin filled in.
  // Before the '/*' static middleware, which would serve the token as-is.
  const siteUrlFiles = createSiteUrlFiles();
  for (const path of SITE_URL_FILES) app.get(path, siteUrlFiles);

  // Static assets with cache headers
  app.use(
    '/assets/*',
    serveStatic({
      root: './dist/client',
      onFound: (_path, c) => {
        c.header('Cache-Control', 'public, immutable, max-age=31536000');
      },
    })
  );

  // Serve static files from dist/client. HTML (index.html for `/`) must NOT be
  // heuristically cached, or returning visitors keep loading a stale index that
  // references old hash-busted asset URLs after a deploy. `no-cache` still allows
  // 304 revalidation, so it's cheap — only the tiny HTML is re-checked.
  app.use(
    '/*',
    serveStatic({
      root: './dist/client',
      onFound: (path, c) => {
        if (path.endsWith('.html')) c.header('Cache-Control', 'no-cache');
        // hono's mime map has no `md` entry (falls through to octet-stream,
        // a download) — the llms.txt markdown mirrors should display as text.
        if (path.endsWith('.md')) c.header('Content-Type', 'text/markdown; charset=utf-8');
      },
    })
  );

  // SPA fallback - serve the (possibly SEO-injected) shell for client-side
  // routing (always revalidate).
  app.get('/*', seoShell.handler);
} else {
  // Development: redirect root to API docs (frontend served by Vite dev server).
  // With the API docs turned off there is nothing to redirect to, so say so
  // rather than bouncing the developer into a 404.
  app.get('/', async (c) => {
    if (!(await isApiDocsEnabled())) {
      return c.text('API documentation is disabled in admin settings.', 404);
    }
    return c.redirect('/api/docs');
  });
}

// ============================================================================
// SERVER STARTUP
// ============================================================================

const port = env.DEV_API_PORT ?? env.PORT + env.DEV_PORT_OFFSET;

// Login attempt cleanup is handled by pg_cron (db/migrations/0002_baseline_post.sql)

logger.info({ port }, 'Starting server');

const server = serve({
  fetch: app.fetch,
  port,
});

// Not awaited: the server must come up even while Postgres is still starting
// (readiness reports it down meanwhile, and the migrations gate answers 503).
// Once the database answers: wait until the migrate step has applied every
// migration (the app applies none: db/migrate-cli.ts runs them as the owner),
// confirm the connection role (the process exits if it does not bypass RLS,
// or, in production, is a superuser or owns a table), then ensure the
// ADMIN_EMAIL super admin exists (db/startup.ts startDatabase).
void startDatabase();

// Daily 09:00 UTC email to the super admins when servers need a restart.
const stopHostMaintenanceEmails = startHostMaintenanceEmails();

// Graceful shutdown handler - drain in-flight requests before exiting
let isShuttingDown = false;
const SHUTDOWN_TIMEOUT_MS = 10000;

const shutdown = (signal: string) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info({ signal }, 'Shutting down gracefully...');
  stopHostMaintenanceEmails();

  // Stop accepting new connections and wait for in-flight requests to finish
  server.close(() => {
    logger.info('All connections closed');
    pool.end().finally(() => process.exit(0));
  });

  // Force exit if draining takes too long
  setTimeout(() => {
    logger.warn('Shutdown timeout reached, forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

export default app;
