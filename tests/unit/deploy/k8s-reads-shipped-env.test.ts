/**
 * `.env` is what ships, in every mode. A k8s deploy takes the app's keys and
 * the infra passwords from the project's `.env`, the file compose's bundle
 * reads (readShippedEnv / readShippedEnvText, src/lib/project.js), and never
 * from `.env.local`, which is this machine: local dev and the operator's own
 * credentials.
 *
 * Until 2026-12-02 k8s read `.env.local`, so one project deployed two values
 * for a key that differed between the files: a test key pasted into
 * `.env.local` for local dev went to a k8s production and not to a compose
 * one. Every test here holds the two files apart.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAppSecretData,
  buildInfraSecretData,
  digestShippedEnv,
  k8sTlsIdentity,
  loadShippedEnv,
} from '../../../src/lib/deploy/k8s/k3s.js';
import { secretManifest } from '../../../src/lib/deploy/k8s/secret-apply.js';
import { readReplPassword } from '../../../src/lib/deploy/utils.js';
import { formatDotenvLine } from '../../../src/lib/dotenv.js';
import { secretValues } from '../../_shared/secret-manifest.js';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const STAGING = 'https://acme-staging-v02.api.letsencrypt.org/directory';

/**
 * Every key a deploy asks of a project (findMissingRequiredEnv), set. Each
 * value holds a `%`, which mkdtemp's random suffix never has: an error that
 * names the project's temp dir (`/tmp/vc-shipped-env-Xdb4pg/.env lacks ...`)
 * can then contain none of them by chance.
 */
const REQUIRED = {
  ADMIN_EMAIL: 'admin%@example.com',
  ADMIN_PASSWORD: 'admin%pw',
  APP_DB_PASSWORD: 'app%db',
  BETTER_AUTH_SECRET: 'auth%',
  DB_PASSWORD: 'db%',
  POSTGRES_PASSWORD: 'pg%',
  REPL_PASSWORD: 'repl%',
};

function project(files: { env?: Record<string, string>; local?: Record<string, string> }) {
  const dir = createTempDir('vc-shipped-env-');
  const write = (name: string, values: Record<string, string>) =>
    writeFileSync(
      join(dir, name),
      `${Object.entries(values)
        .map(([key, value]) => formatDotenvLine(key, value))
        .join('\n')}\n`,
    );
  if (files.env) write('.env', files.env);
  if (files.local) write('.env.local', files.local);
  return dir;
}

/** The two Secrets as a pod reads them, rendered the way the deploy does. */
function render(dir: string) {
  const envLocal = loadShippedEnv(dir);
  return {
    app: secretValues(
      secretManifest(
        'vibecarbon-app-secrets',
        buildAppSecretData({ envLocal, environment: 'prod', domain: 'example.com' }),
      ),
    ),
    infra: secretValues(
      secretManifest('vibecarbon-infra-secrets', buildInfraSecretData({ envLocal })),
    ),
  };
}

afterEach(() => vi.unstubAllEnvs());

describe('a k8s deploy ships .env, never .env.local', () => {
  it('an app key: the .env value, whatever .env.local says', () => {
    const dir = project({
      env: { ...REQUIRED, BETTER_AUTH_SECRET: 'shipped-auth', STRIPE_SECRET_KEY: 'shipped-stripe' },
      local: { BETTER_AUTH_SECRET: 'local-auth', STRIPE_SECRET_KEY: 'local-stripe' },
    });
    const { app } = render(dir);
    expect(app.STRIPE_SECRET_KEY).toBe('shipped-stripe');
    expect(app.BETTER_AUTH_SECRET).toBe('shipped-auth');
  });

  it('an app key set in .env.local only does not ship', () => {
    const dir = project({
      env: REQUIRED,
      local: { ...REQUIRED, SMTP_HOST: 'smtp.local.test' },
    });
    expect(Object.keys(render(dir).app)).not.toContain('SMTP_HOST');
  });

  it('an infra password: the .env value', () => {
    const dir = project({
      env: {
        ...REQUIRED,
        DB_PASSWORD: 'shipped-db',
        REDIS_ENABLED: 'true',
        REDIS_PASSWORD: 'shipped-redis',
      },
      local: { DB_PASSWORD: 'local-db', REDIS_ENABLED: 'true', REDIS_PASSWORD: 'local-redis' },
    });
    const { app, infra } = render(dir);
    expect(infra.DB_PASSWORD).toBe('shipped-db');
    expect(infra.REDIS_PASSWORD).toBe('shipped-redis');
    expect(app.REDIS_URL).toBe('redis://:shipped-redis@redis:6379');
  });

  it('a project with no .env.local at all renders both Secrets', () => {
    const dir = project({
      env: { ...REQUIRED, BETTER_AUTH_SECRET: 'shipped-auth' },
    });
    const { app, infra } = render(dir);
    expect(app).toMatchObject({
      BETTER_AUTH_SECRET: 'shipped-auth',
      APP_DB_PASSWORD: 'app%db',
      SITE_URL: 'https://example.com',
      VIBECARBON_ENV: 'prod',
    });
    expect(infra.DB_PASSWORD).toBe('db%');
  });

  // With Secrets written whole (secret-apply.js), an empty map would take
  // every key off a live cluster. The deploy stops instead.
  it('a missing .env stops the deploy, naming the file, even with a .env.local', () => {
    const dir = project({ local: { BETTER_AUTH_SECRET: 'local-auth' } });
    expect(() => loadShippedEnv(dir)).toThrow(`${join(dir, '.env')} is missing`);
  });

  // The same list the deploy's preflight reads, at the one door to the
  // Secret apply: a `.env` that lacks a key the manifests require would take
  // it off the live cluster.
  it.each(['DB_PASSWORD', 'APP_DB_PASSWORD', 'BETTER_AUTH_SECRET', 'REPL_PASSWORD'])(
    'a .env without %s stops the deploy, naming the key and no value',
    (key) => {
      const { [key as keyof typeof REQUIRED]: _gone, ...rest } = REQUIRED;
      const dir = project({ env: rest, local: REQUIRED });
      let message = '';
      try {
        loadShippedEnv(dir);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain(`${join(dir, '.env')} lacks ${key}`);
      for (const value of Object.values(REQUIRED)) expect(message).not.toContain(value);
    },
  );

  it('an empty value is a missing key', () => {
    const dir = project({ env: { ...REQUIRED, DB_PASSWORD: '' } });
    expect(() => loadShippedEnv(dir)).toThrow('lacks DB_PASSWORD');
  });
});

describe('the issuer follows ACME_CA_SERVER in .env, then the shell', () => {
  const issuer = (dir: string) => k8sTlsIdentity({ projectDir: dir, domain: 'example.com' });

  it('.env picks staging while .env.local says nothing', () => {
    vi.stubEnv('ACME_CA_SERVER', '');
    const dir = project({ env: { ACME_CA_SERVER: STAGING }, local: { PROJECT_NAME: 'p' } });
    expect(issuer(dir).issuerName).toBe('letsencrypt-staging');
  });

  it('.env.local alone picks nothing: the production issuer', () => {
    vi.stubEnv('ACME_CA_SERVER', '');
    const dir = project({ env: { PROJECT_NAME: 'p' }, local: { ACME_CA_SERVER: STAGING } });
    expect(issuer(dir).issuerName).toBe('letsencrypt-prod');
  });

  it('the shell still fills in when .env has none, as the e2e harness sets it', () => {
    vi.stubEnv('ACME_CA_SERVER', STAGING);
    const dir = project({ env: { PROJECT_NAME: 'p' } });
    expect(issuer(dir).issuerName).toBe('letsencrypt-staging');
  });
});

describe('the replication password: the shell, then .env', () => {
  it('reads .env, not .env.local', () => {
    vi.stubEnv('REPL_PASSWORD', '');
    const dir = project({
      env: { REPL_PASSWORD: 'shipped-repl' },
      local: { REPL_PASSWORD: 'local-repl' },
    });
    expect(readReplPassword(dir)).toBe('shipped-repl');
  });

  it('a .env.local value alone is no password', () => {
    vi.stubEnv('REPL_PASSWORD', '');
    expect(readReplPassword(project({ local: { REPL_PASSWORD: 'local-repl' } }))).toBeNull();
  });

  it('the shell wins over the file', () => {
    vi.stubEnv('REPL_PASSWORD', 'shell-repl');
    expect(readReplPassword(project({ env: { REPL_PASSWORD: 'shipped-repl' } }))).toBe(
      'shell-repl',
    );
  });
});

describe('the k3s-apply gate digests what ships', () => {
  const base = { BETTER_AUTH_SECRET: 'auth', DB_PASSWORD: 'db' };

  it('moves when .env changes', () => {
    const dir = project({ env: base, local: base });
    const before = digestShippedEnv(dir);
    writeFileSync(join(dir, '.env'), 'BETTER_AUTH_SECRET=auth\nDB_PASSWORD=rotated\n');
    expect(digestShippedEnv(dir)).not.toBe(before);
  });

  it('does not move when only .env.local changes', () => {
    const dir = project({ env: base, local: base });
    const before = digestShippedEnv(dir);
    writeFileSync(join(dir, '.env.local'), 'BETTER_AUTH_SECRET=other\nDB_PASSWORD=other\n');
    expect(digestShippedEnv(dir)).toBe(before);
  });

  it('a project with no .env digests as a fixed marker, never a throw', () => {
    expect(digestShippedEnv(project({ local: base }))).toBe('no-env');
  });
});

describe('census: the k8s deploy names .env.local for no value it ships', () => {
  const K8S_DIR = join(REPO_ROOT, 'src/lib/deploy/k8s');
  const sources = (readdirSync(K8S_DIR, { recursive: true }) as string[])
    .filter((file) => file.endsWith('.js'))
    .map((file) => join('src/lib/deploy/k8s', file));
  // The file name as a string of its own. A sentence that tells the operator
  // where a provider token lives is not a read, nor is a comment.
  const LOCAL_FILE_PATH = /['"]\.env\.local['"]/;

  it('finds the k8s sources', () => {
    expect(sources).toContain('src/lib/deploy/k8s/k3s.js');
    expect(sources.length).toBeGreaterThan(20);
  });

  it.each([...sources, 'src/lib/deploy/utils.js', 'src/lib/deploy/bundle.js'])(
    '%s opens no .env.local',
    (file) => {
      expect(readFileSync(join(REPO_ROOT, file), 'utf-8')).not.toMatch(LOCAL_FILE_PATH);
    },
  );

  it('bites on a read of .env.local', () => {
    expect("const p = join(projectDir, '.env.local');").toMatch(LOCAL_FILE_PATH);
    expect('Set the token (in .env.local or your shell), then deploy again.').not.toMatch(
      LOCAL_FILE_PATH,
    );
  });

  it('deployK3s loads the env it applies with loadShippedEnv, and nothing else', () => {
    const src = readFileSync(join(REPO_ROOT, 'src/lib/deploy/k8s/k3s.js'), 'utf-8');
    const body = src.slice(src.indexOf('export async function deployK3s('));
    expect(body).toContain('const envLocal = loadShippedEnv(projectDir);');
    expect(body.match(/\benvLocal = /g)).toHaveLength(1);
  });

  // loadShippedEnv is the door: it refuses a map that lacks a required key.
  // So the Secret apply has one caller chain in src/, and it starts there.
  it('the Secret apply is reached only through deployK3s', () => {
    const calls = (name: string) =>
      sources
        .concat(['src/scale.js', 'src/failover.js', 'src/restore.js', 'src/deploy.js'])
        .flatMap((file) =>
          readFileSync(join(REPO_ROOT, file), 'utf-8')
            .split('\n')
            .filter((line) => new RegExp(`(?<!function )\\b${name}\\(`).test(line))
            .filter((line) => !/^\s*(\*|\/\/)/.test(line))
            .map(() => file),
        );
    expect(calls('applyVibecarbonSecrets')).toEqual(['src/lib/deploy/k8s/k3s.js']);
    expect(calls('applyK3sManifests')).toEqual(['src/lib/deploy/k8s/k3s.js']);
    expect(calls('loadShippedEnv')).toEqual(['src/lib/deploy/k8s/k3s.js']);
  });
});
