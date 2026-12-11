/**
 * Traefik loads the routes the deploy renders and routes through them.
 *
 * On servers Traefik reads no Docker API: every route is a file in
 * volumes/traefik/ (renderTraefikRoutes writes carbon8-routes.yml). If the
 * file does not load, a deploy finishes and every request answers 404.
 * `.github/workflows/docker-newest.yml` runs this on the newest docker-ce and
 * Compose, and with the Traefik ref the version channel is about to publish;
 * it also runs under `pnpm test:docker`.
 *
 * The prod compose files are resolved by the Compose under test, and
 * Traefik's file provider, web entry point and edge flags are taken from the
 * result, so what runs is what the deploy renders. The edge flags are checked
 * by what they do to a request: an aliasing header dropped, the refused
 * encoded characters answered with a 400, the rest and the query passed on.
 * The backend, its route file and the probe are this test's own. Nothing
 * publishes a port.
 *
 * The admin panels are proven over HTTPS on the apex, as a server serves
 * them: each at /admin/<name>, behind super-admin-auth (a stub app answers
 * verify-role), with the prefix stripped or kept as k8s does, and Traefik's
 * own dashboard and API under --api.basePath, so the app keeps all of /api.
 *
 * Every container and network here is named vctest-* and removed in afterAll.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderTraefikRoutes, TRAEFIK_ROUTES_FILE } from '../../../src/lib/deploy/bundle.js';
import { formatDotenvLine } from '../../../src/lib/dotenv.js';
import {
  DOCKER_SOCKET_PROXY_MIRROR,
  NODE_RUNTIME_IMAGE,
  TRAEFIK_MIRROR,
} from '../../../src/lib/images.js';
import { upstreamRef } from '../../_shared/local-images.js';
import { readRepoFile } from '../../_shared/source-files.js';

const describeDocker = process.env.DOCKER_INTEGRATION === 'true' ? describe : describe.skip;

const PROJECT = `vctest-traefik-${process.pid}`;
const HOST = 'vctest.example.com';
// Never resolves, so wget's follow of the HTTPS redirect stops at once.
const APEX = 'routes.vctest.invalid';
const ANSWER = 'reached-through-the-file-route';
// Pinned by digest like every image the project runs.
const BUSYBOX =
  'busybox:1.36@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662';
/** The admin cookie a deployed (https) app sets; the stub app accepts value `ok`. */
const ADMIN_COOKIE = '__Host-vc-admin-token=ok';
/**
 * The stub app and the stub panels: each echoes what reached it as JSON. The
 * app also stands in for verify-role, passing a request with ADMIN_COOKIE
 * (and naming the user for Grafana) and sending a browser to /login with
 * the forwarded host and URI it was given, otherwise.
 */
const STUB = String.raw`
const http = require('node:http');
const name = process.env.NAME;
http.createServer((req, res) => {
  if (name === 'app' && req.url.startsWith('/api/_internal/verify-role')) {
    if ((req.headers.cookie || '').split(/;\s*/).includes('${ADMIN_COOKIE}')) {
      res.writeHead(200, { 'X-Authenticated-User': 'admin@example.com' });
      return res.end('OK');
    }
    const back = req.headers['x-forwarded-host'] + req.headers['x-forwarded-uri'];
    if ((req.headers.accept || '').includes('text/html')) {
      res.writeHead(302, { Location: '/login?redirect=' + encodeURIComponent(back) });
      return res.end();
    }
    res.writeHead(401);
    return res.end('Unauthorized');
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ name, url: req.url, user: req.headers['x-authenticated-user'] || null }));
}).listen(Number(process.env.PORT));
`;
/** One HTTPS request to Traefik for the apex; prints status, headers and body as JSON. */
const PROBE = `
const https = require('node:https');
const [path, headers] = [process.argv[2], JSON.parse(process.argv[3] || '{}')];
const req = https.request(
  { host: 'traefik', port: 443, path, servername: process.env.APEX, rejectUnauthorized: false,
    headers: { Host: process.env.APEX, ...headers } },
  (res) => {
    let body = '';
    res.on('data', (d) => (body += d));
    res.on('end', () => console.log(JSON.stringify({ status: res.statusCode, headers: res.headers, body })));
  },
);
req.on('error', (e) => { console.log(JSON.stringify({ status: 0, error: String(e) })); });
req.end();
`;
/** Writes the backend's CGI script, which answers with its environment. */
const CGI_ENV = String.raw`printf '#!/bin/sh\nprintf "Content-Type: text/plain\\r\\n\\r\\n"\nenv\n' > /tmp/cgi-bin/env && chmod +x /tmp/cgi-bin/env`;

describeDocker('Traefik on the rendered file routes, on the Docker under test', () => {
  let shippedCommand: string[] = [];
  let dir: string;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME } as NodeJS.ProcessEnv;
  const run = (args: string[]) =>
    execFileSync('docker', args, {
      cwd: dir,
      encoding: 'utf-8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 180_000,
    });
  const compose = (args: string[]) => run(['compose', '-p', PROJECT, '-f', 'live.json', ...args]);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vctest-traefik-'));
    const fill = (text: string) =>
      text.replace(/\{\{([A-Z_]+)\}\}/g, (_m, k: string) =>
        k === 'PROJECT_NAME' ? PROJECT : k === 'ADMIN_EMAIL' ? 'admin@example.com' : 'x',
      );
    for (const file of ['docker-compose.yml', 'docker-compose.prod.yml']) {
      writeFileSync(join(dir, file), fill(readRepoFile('carbon', file)));
    }
    const dummy: Record<string, string> = {
      PROJECT_NAME: PROJECT,
      DOMAIN: 'example.com',
      SITE_URL: 'https://example.com',
      DB_IMAGE: 'postgres',
      DB_IMAGE_TAG: '17',
      TRAEFIK_IMAGE: process.env.VC_TRAEFIK_IMAGE || upstreamRef(TRAEFIK_MIRROR),
      DOCKER_SOCKET_PROXY_IMAGE:
        process.env.VC_DOCKER_SOCKET_PROXY_IMAGE || upstreamRef(DOCKER_SOCKET_PROXY_MIRROR),
      APP_IMAGE: 'ghcr.io/example/app:test',
      BETTER_AUTH_SECRET: 'x',
      ADMIN_EMAIL: 'admin@example.com',
      ADMIN_PASSWORD: 'x',
      POSTGRES_PASSWORD: 'x',
      APP_DB_PASSWORD: 'x',
      VC_ENV: 'prod',
    };
    const dotenv = Object.entries(dummy)
      .map(([k, v]) => formatDotenvLine(k, v))
      .join('\n');
    writeFileSync(join(dir, '.env'), `${dotenv}\n`);
    writeFileSync(join(dir, 'app.env'), '');

    const { services } = JSON.parse(
      run([
        'compose',
        '-f',
        'docker-compose.yml',
        '-f',
        'docker-compose.prod.yml',
        'config',
        '--format',
        'json',
      ]),
    );
    const traefik = services.traefik;
    shippedCommand = traefik.command;
    // The routes the deploy renders, the middlewares they name, and this
    // test's own route to its backend: the volumes/traefik/ a server gets.
    const dynamic = join(dir, 'dynamic');
    mkdirSync(dynamic);
    writeFileSync(
      join(dynamic, TRAEFIK_ROUTES_FILE),
      renderTraefikRoutes({
        domain: APEX,
        features: { observability: true, n8n: true, metabase: true },
      }),
    );
    writeFileSync(join(dir, 'stub.js'), STUB);
    writeFileSync(join(dir, 'probe.js'), PROBE);
    writeFileSync(
      join(dynamic, 'middlewares.yml'),
      readRepoFile('carbon', 'volumes/traefik/middlewares.yml'),
    );
    writeFileSync(
      join(dynamic, 'backend.yml'),
      JSON.stringify({
        http: {
          routers: {
            backend: { rule: `Host(\`${HOST}\`)`, entryPoints: ['web'], service: 'backend' },
          },
          services: { backend: { loadBalancer: { servers: [{ url: 'http://backend:8080' }] } } },
        },
      }),
    );
    const live = {
      services: {
        traefik: {
          image: traefik.image,
          // The file provider, the API, both entry points, the edge options
          // and the log level as shipped (traefik-edge-options.test.ts pins
          // them). No ACME resolver: Traefik serves its own certificate.
          command: traefik.command.filter((flag: string) =>
            /^--(providers\.|api\.|entrypoints\.(web|websecure)\.|global\.|log\.)/.test(flag),
          ),
          volumes: ['./dynamic:/etc/traefik/dynamic:ro'],
          networks: ['carbon8-network'],
        },
        backend: {
          image: BUSYBOX,
          // /cgi-bin/env prints its environment: busybox httpd hands each request
          // header to CGI as HTTP_<NAME>, so X-User-Id and X_User_Id both land in
          // HTTP_X_USER_ID, the aliasing a CGI or PHP backend does.
          command: [
            'sh',
            '-c',
            `echo ${ANSWER} > /tmp/index.html; mkdir -p /tmp/cgi-bin; ${CGI_ENV}; exec httpd -f -p 8080 -h /tmp`,
          ],
          networks: ['carbon8-network'],
        },
        ...Object.fromEntries(
          (
            [
              ['app', 3000],
              ['grafana', 3000],
              ['n8n', 5678],
              ['metabase', 3000],
            ] as const
          ).map(([name, port]) => [
            name,
            {
              image: NODE_RUNTIME_IMAGE,
              command: ['node', '/stub.js'],
              environment: { NAME: name, PORT: String(port) },
              volumes: ['./stub.js:/stub.js:ro'],
              networks: ['carbon8-network'],
            },
          ]),
        ),
        probe: { image: BUSYBOX, networks: ['carbon8-network'] },
        'https-probe': {
          image: NODE_RUNTIME_IMAGE,
          entrypoint: ['node', '/probe.js'],
          environment: { APEX },
          volumes: ['./probe.js:/probe.js:ro'],
          networks: ['carbon8-network'],
        },
      },
      networks: { 'carbon8-network': {} },
    };
    writeFileSync(join(dir, 'live.json'), JSON.stringify(live, null, 2));
    compose([
      'up',
      '-d',
      '--quiet-pull',
      'traefik',
      'backend',
      'app',
      'grafana',
      'n8n',
      'metabase',
    ]);
  });

  afterAll(() => {
    if (!dir) return;
    try {
      compose(['down', '-v', '--remove-orphans']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ships the file provider and no Docker provider', () => {
    expect(shippedCommand).toContain('--providers.file.directory=/etc/traefik/dynamic');
    expect(shippedCommand.filter((f) => f.startsWith('--providers.docker'))).toEqual([]);
  });

  it('loads the route files and routes a request to the backend', () => {
    const script =
      'i=0; while [ $i -lt 45 ]; do ' +
      `out=$(wget -qO- -T 2 --header 'Host: ${HOST}' http://traefik/ 2>/dev/null) && ` +
      '{ echo "$out"; exit 0; }; i=$((i+1)); sleep 1; done; exit 1';
    let answered = '';
    try {
      answered = compose(['run', '--rm', '-T', '--no-deps', 'probe', 'sh', '-c', script]);
    } catch {
      const logs = compose(['logs', '--no-color', '--tail', '40', 'traefik']);
      expect.fail(`Traefik never routed to the backend.\n${run(['version'])}\n${logs}`);
    }
    expect(answered).toContain(ANSWER);
  });

  /** The status line Traefik or the backend answers `path` with. */
  const status = (path: string, headers: string[] = [], host = HOST) =>
    compose([
      'run',
      '--rm',
      '-T',
      '--no-deps',
      'probe',
      'sh',
      '-c',
      `wget -S -O /dev/null -T 5 --header 'Host: ${host}' ${headers.map((h) => `--header '${h}'`).join(' ')} 'http://traefik${path}' 2>&1 | grep -m1 'HTTP/' || true`,
    ]).trim();

  it("redirects the rendered apex router's HTTP to HTTPS", () => {
    // 302: redirectScheme without `permanent`, as the compose label had it.
    expect(status('/', [], APEX)).toMatch(/HTTP\/1\.1 302/);
  });

  it('drops a header whose name aliases another, so a CGI backend reads the real one', () => {
    const env = compose([
      'run',
      '--rm',
      '-T',
      '--no-deps',
      'probe',
      'wget',
      '-qO-',
      '--header',
      `Host: ${HOST}`,
      '--header',
      'X-User-Id: legit',
      '--header',
      'X_User_Id: spoof',
      '--header',
      'X.User.Role: spoof',
      'http://traefik/cgi-bin/env',
    ]);
    expect(env).toContain('HTTP_X_USER_ID=legit');
    expect(env).not.toContain('spoof');
  });

  it.each(['%2F', '%5C', '%00', '%25'])('refuses %s in the path with a 400', (encoded) => {
    expect(status(`/a${encoded}b`)).toMatch(/HTTP\/1\.1 400/);
  });

  it.each(['%3B', '%3F', '%23'])(
    'passes %s in the path on to the backend (Metabase filter search)',
    (encoded) => {
      // busybox httpd has no such file: its 404 means Traefik let the request through.
      expect(status(`/a${encoded}b`)).toMatch(/HTTP\/1\.1 404/);
    },
  );

  it('passes encoded characters in the query as sent', () => {
    const query = 'code=4%2F0Ab%25c%5Cd&state=e%3Bf%3Fg%23h&callbackURL=%2Fdashboard';
    const env = compose([
      'run',
      '--rm',
      '-T',
      '--no-deps',
      'probe',
      'wget',
      '-qO-',
      '--header',
      `Host: ${HOST}`,
      `http://traefik/cgi-bin/env?${query}`,
    ]);
    expect(env).toContain(`QUERY_STRING=${query}`);
  });

  it('logs no warning for an edge option left unset', () => {
    const logs = compose(['logs', '--no-color', 'traefik']);
    expect(logs).not.toMatch(/aliasHeadersStrategy is not configured/);
    expect(logs).not.toMatch(/can reject some encoded characters/);
  });

  type Answer = { status: number; headers: Record<string, string>; body: string };
  /** One HTTPS request on the apex, as a browser sends it. */
  const https = (path: string, headers: Record<string, string> = {}): Answer =>
    JSON.parse(
      compose([
        'run',
        '--rm',
        '-T',
        '--no-deps',
        'https-probe',
        path,
        JSON.stringify(headers),
      ]).trim(),
    );
  const echo = (a: Answer) => JSON.parse(a.body) as { name: string; url: string; user: string };
  const admin = { Cookie: ADMIN_COOKIE };

  it('serves HTTPS on the apex once the routes load', () => {
    let answer: Answer = { status: 0, headers: {}, body: '' };
    for (let i = 0; i < 30 && answer.status !== 200; i++) answer = https('/api/health');
    expect(echo(answer)).toMatchObject({ name: 'app', url: '/api/health' });
  });

  it.each(['/admin/traefik/dashboard/', '/admin/grafana/', '/admin/n8n/', '/admin/metabase/'])(
    'SECURITY: %s without the admin cookie never reaches the panel',
    (path) => {
      const browser = https(path, { Accept: 'text/html' });
      expect(browser.status).toBe(302);
      expect(browser.headers.location).toContain('/login?redirect=');
      expect(https(path).status).toBe(401);
    },
  );

  it('SECURITY: the auth request carries the real host, never a client X-Forwarded-Host', () => {
    const answer = https('/admin/grafana/', {
      Accept: 'text/html',
      'X-Forwarded-Host': 'evil.example',
    });
    expect(decodeURIComponent(answer.headers.location)).toContain(`${APEX}/admin/grafana/`);
    expect(answer.headers.location).not.toContain('evil.example');
  });

  it('Grafana gets its full path (it serves the sub-path itself) and the verified user', () => {
    const answer = https('/admin/grafana/d/vctest-logs/logs', {
      ...admin,
      'X-Authenticated-User': 'spoofed@example.com',
    });
    expect(echo(answer)).toEqual({
      name: 'grafana',
      url: '/admin/grafana/d/vctest-logs/logs',
      user: 'admin@example.com',
    });
    expect(answer.headers['x-robots-tag']).toContain('noindex');
  });

  it.each([
    ['n8n', '/admin/n8n/rest/settings', '/rest/settings'],
    ['metabase', '/admin/metabase/api/session/properties', '/api/session/properties'],
  ])('%s gets the path with /admin/<name> stripped', (name, path, url) => {
    const answer = https(path, admin);
    expect(echo(answer)).toMatchObject({ name, url });
    expect(answer.headers['x-robots-tag']).toContain('noindex');
  });

  it("Traefik's dashboard and API answer under /admin/traefik", () => {
    const page = https('/admin/traefik/dashboard/', admin);
    expect(page.status).toBe(200);
    expect(page.body).toContain('window.APIUrl = "\\/admin\\/traefik\\/api\\/"');
    const overview = https('/admin/traefik/api/overview', admin);
    expect(overview.status).toBe(200);
    expect(JSON.parse(overview.body)).toHaveProperty('http.routers');
  });

  it.each(['/api/overview', '/api/version', '/api/http/routers', '/api/rawdata'])(
    'SECURITY: %s is the app, never Traefik (with or without the admin cookie)',
    (path) => {
      expect(echo(https(path))).toMatchObject({ name: 'app', url: path });
      expect(echo(https(path, admin))).toMatchObject({ name: 'app', url: path });
    },
  );

  it('SECURITY: verify-role is refused to the public', () => {
    expect(https('/api/_internal/verify-role?role=super_admin', admin).status).toBe(403);
  });

  it('redirects HTTP on an admin path to HTTPS', () => {
    expect(status('/admin/grafana/', [], APEX)).toMatch(/HTTP\/1\.1 302/);
  });
});
