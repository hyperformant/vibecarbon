import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAll } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { APP_RUNTIME_EXTRA_KEYS } from '../../../src/lib/deploy/app-runtime-env.js';
import { formatDotenvLine } from '../../../src/lib/dotenv.js';
import {
  COMPOSE_REQUIRED_ENV_FALLBACK,
  DEPLOY_REQUIRED_ENV,
  findMissingRequiredEnv,
} from '../../../src/lib/project.js';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

// vibecarbon-web prod move, 2026-09-15: the deploy ran from a fresh worktree
// with no `.env` (gitignored). Step 0d WARNED that the required secrets were
// missing, then provisioned a server, pushed the image and repointed DNS
// before `docker compose up` failed on a `${KEY:?...}` marker — five minutes
// and a billed VM-hour into an outage. findMissingRequiredEnv is the
// preflight that turns that warning into a stop at second zero: it reads
// the same `${KEY:?}` markers compose itself enforces.
function makeProjectDir(files: Record<string, string>): string {
  const dir = createTempDir('vc-env-required-test-');
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

const COMPOSE = `
services:
  db:
    environment:
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?POSTGRES_PASSWORD missing}
  app:
    environment:
      - BETTER_AUTH_SECRET=\${BETTER_AUTH_SECRET:?BETTER_AUTH_SECRET missing, run vibecarbon upgrade to write it to .env}
      - SITE_URL=\${SITE_URL:-http://localhost}
      - ADMIN_EMAIL=\${ADMIN_EMAIL:?ADMIN_EMAIL missing}
`;

// What the shipped template's docker-compose.prod.yml requires. The removed
// services' secrets (gateway JWT keys, realtime, vault, meta, ...) are not
// among them: nothing in the stack reads them any more.
const COMPOSE_LEAN = [
  'ADMIN_EMAIL',
  'ADMIN_PASSWORD',
  'APP_DB_PASSWORD',
  'BETTER_AUTH_SECRET',
  'POSTGRES_PASSWORD',
];
// What a deploy asks of every project, whatever its mode: compose's keys and
// the ones the k8s manifests and HA replication need (DEPLOY_REQUIRED_ENV).
const LEAN_REQUIRED = [
  'ADMIN_EMAIL',
  'ADMIN_PASSWORD',
  'APP_DB_PASSWORD',
  'BETTER_AUTH_SECRET',
  'DB_PASSWORD',
  'POSTGRES_PASSWORD',
  'REPL_PASSWORD',
];
// The keys the fixture compose file above does not ask for, set.
const DEPLOY_KEYS_SET = 'APP_DB_PASSWORD=a\nDB_PASSWORD=d\nREPL_PASSWORD=r\n';
const TEMPLATE_PROD_COMPOSE = readRepoFile('carbon', 'docker-compose.prod.yml');
// Secrets an older project's .env still carries after the services that read
// them were removed.
const DELETED_SECRETS = {
  LOGFLARE_API_KEY: 'l',
  VAULT_ENC_KEY: 'v',
  PG_META_CRYPTO_KEY: 'm',
  DB_ENC_KEY: 'd',
  SECRET_KEY_BASE: 'k',
};
const dotenv = (vars: Record<string, string>) =>
  `${Object.entries(vars)
    .map(([k, v]) => formatDotenvLine(k, v))
    .join('\n')}\n`;
const LEAN_ENV = Object.fromEntries(LEAN_REQUIRED.map((k) => [k, 'set']));

describe('findMissingRequiredEnv', () => {
  const dirs: string[] = [];
  const make = (files: Record<string, string>) => {
    const dir = makeProjectDir(files);
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (dirs.length) {
      try {
        rmSync(dirs.pop() as string, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
  });

  it('reports every compose-required key when .env is absent (the fresh-worktree case)', () => {
    const dir = make({
      'docker-compose.prod.yml': COMPOSE,
      '.env.local': 'BETTER_AUTH_SECRET=abc\nPOSTGRES_PASSWORD=pw\nADMIN_EMAIL=a@b.co\n',
    });
    expect(findMissingRequiredEnv(dir)).toEqual([
      'ADMIN_EMAIL',
      'APP_DB_PASSWORD',
      'BETTER_AUTH_SECRET',
      'DB_PASSWORD',
      'POSTGRES_PASSWORD',
      'REPL_PASSWORD',
    ]);
  });

  it('reports a required key that is present but empty in .env', () => {
    const dir = make({
      'docker-compose.prod.yml': COMPOSE,
      '.env': `BETTER_AUTH_SECRET=''\nPOSTGRES_PASSWORD=pw\nADMIN_EMAIL=a@b.co\n${DEPLOY_KEYS_SET}`,
    });
    expect(findMissingRequiredEnv(dir)).toEqual(['BETTER_AUTH_SECRET']);
  });

  it('returns [] when every required key is set in .env', () => {
    const dir = make({
      'docker-compose.prod.yml': COMPOSE,
      '.env': `BETTER_AUTH_SECRET=abc\nPOSTGRES_PASSWORD=pw\nADMIN_EMAIL=a@b.co\n${DEPLOY_KEYS_SET}`,
    });
    expect(findMissingRequiredEnv(dir)).toEqual([]);
  });

  it('only counts `:?` (required) markers, never `:-` defaults or plain refs', () => {
    const dir = make({
      'docker-compose.prod.yml': COMPOSE,
      '.env': `BETTER_AUTH_SECRET=abc\nPOSTGRES_PASSWORD=pw\nADMIN_EMAIL=a@b.co\n${DEPLOY_KEYS_SET}`,
    });
    // SITE_URL is `${SITE_URL:-…}` in the fixture and is NOT in .env.
    expect(findMissingRequiredEnv(dir)).not.toContain('SITE_URL');
  });

  it('falls back to the known compose-required set when no compose file exists', () => {
    const dir = make({ '.env': '' });
    expect(findMissingRequiredEnv(dir)).toEqual(
      [...new Set([...COMPOSE_REQUIRED_ENV_FALLBACK, ...DEPLOY_REQUIRED_ENV])].sort(),
    );
    expect(COMPOSE_REQUIRED_ENV_FALLBACK).toContain('POSTGRES_PASSWORD');
  });

  it('the fallback set mirrors the shipped docker-compose.prod.yml markers', () => {
    const dir = make({ 'docker-compose.prod.yml': TEMPLATE_PROD_COMPOSE, '.env': '' });
    expect(findMissingRequiredEnv(dir)).toEqual(LEAN_REQUIRED);
    expect([...COMPOSE_REQUIRED_ENV_FALLBACK].sort()).toEqual(COMPOSE_LEAN);
  });

  describe("an .env that still carries the removed services' secrets", () => {
    for (const [label, files] of [
      ['shipped compose file', { 'docker-compose.prod.yml': TEMPLATE_PROD_COMPOSE }],
      ['no compose file (fallback set)', {}],
    ] as const) {
      it(`neither requires nor rejects them (${label})`, () => {
        // Leftovers alongside every required key: nothing is reported.
        const full = make({ ...files, '.env': dotenv({ ...DELETED_SECRETS, ...LEAN_ENV }) });
        expect(findMissingRequiredEnv(full)).toEqual([]);
        // Leftovers alone: only the lean stack's keys are asked for.
        const leftovers = make({ ...files, '.env': dotenv(DELETED_SECRETS) });
        expect(findMissingRequiredEnv(leftovers)).toEqual(LEAN_REQUIRED);
        // And none of them is required when absent.
        const lean = make({ ...files, '.env': dotenv(LEAN_ENV) });
        expect(findMissingRequiredEnv(lean)).toEqual([]);
      });
    }
  });
});

// One list for every mode. A k8s deploy applies its Secrets whole
// (secret-apply.js), so a `.env` that lacks a key takes it off a live
// cluster: the app pod then stops at CreateContainerConfigError and the
// database does not come back from its next restart. The keys the shipped
// manifests read with no `optional: true` are therefore asked of every
// project before anything is applied, and REPL_PASSWORD with them (its own
// check in the HA deploy runs after the primary cluster's apply).
describe('the required keys are the same list in every mode', () => {
  it('asks for the k8s keys and REPL_PASSWORD of a project that has every compose key', () => {
    const dir = makeProjectDir({
      'docker-compose.prod.yml': TEMPLATE_PROD_COMPOSE,
      '.env': dotenv(Object.fromEntries(COMPOSE_LEAN.map((k) => [k, 'set']))),
    });
    expect(findMissingRequiredEnv(dir)).toEqual(['DB_PASSWORD', 'REPL_PASSWORD']);
  });

  it('create writes every one of them into .env for every project', async () => {
    const { generateEnvLocal } = await import('../../../src/create.js');
    const { parseDotenv } = await import('../../../src/lib/dotenv.js');
    const written = parseDotenv(
      generateEnvLocal(
        'census-app',
        {
          PROJECT_NAME: 'census-app',
          PROJECT_DISPLAY_NAME: 'Census App',
          DB_PASSWORD: 'db',
          APP_DB_PASSWORD: 'app-db',
          BETTER_AUTH_SECRET: 'auth',
          REPL_PASSWORD: 'repl',
          SITE_URL: 'http://localhost:5173',
          ADMIN_EMAIL: 'admin@example.com',
          ADMIN_PASSWORD: 'admin',
        },
        '.env',
      ),
    );
    for (const key of LEAN_REQUIRED) expect(written[key], key).toBeTruthy();
  });

  // Every key the shipped manifests take from the app or the infra Secret by
  // name, with no `optional: true`. The ones the deploy itself puts there
  // (SITE_URL from the domain, the storage keys) are no part of `.env`.
  const SECRETS = ['vibecarbon-app-secrets', 'vibecarbon-infra-secrets'];
  const DEPLOY_WRITES = new Set(['SITE_URL', ...APP_RUNTIME_EXTRA_KEYS]);
  type Ref = { name?: string; key?: string; optional?: boolean };
  function requiredSecretKeys(): { key: string; file: string }[] {
    const base = join(REPO_ROOT, 'carbon/k8s/base');
    const found: { key: string; file: string }[] = [];
    const walk = (node: unknown, file: string) => {
      if (!node || typeof node !== 'object') return;
      const ref = (node as { secretKeyRef?: Ref }).secretKeyRef;
      if (ref?.key && SECRETS.includes(ref.name ?? '') && ref.optional !== true) {
        found.push({ key: ref.key, file });
      }
      for (const value of Object.values(node)) walk(value, file);
    };
    for (const file of readdirSync(base, { recursive: true }) as string[]) {
      if (!/\.ya?ml$/.test(file)) continue;
      const text = readFileSync(join(base, file), 'utf-8').replace(/\{\{[A-Z_]+\}\}/g, 'x');
      for (const doc of loadAll(text)) walk(doc, file);
    }
    return found;
  }

  it('holds every key the shipped k8s manifests require from .env', () => {
    const required = requiredSecretKeys().filter(({ key }) => !DEPLOY_WRITES.has(key));
    // The walk finds the references it is for.
    expect(required.map(({ key }) => key)).toEqual(
      expect.arrayContaining(['APP_DB_PASSWORD', 'DB_PASSWORD']),
    );
    for (const { key, file } of required) {
      expect(DEPLOY_REQUIRED_ENV, `${key}, required by carbon/k8s/base/${file}`).toContain(key);
    }
  });

  it('and BETTER_AUTH_SECRET and REPL_PASSWORD, which no secretKeyRef names', () => {
    expect(DEPLOY_REQUIRED_ENV).toEqual(
      expect.arrayContaining(['BETTER_AUTH_SECRET', 'REPL_PASSWORD']),
    );
  });
});

describe('deploy.js wires the preflight before any provisioning', () => {
  // Static-source check (same style as no-hardcoded-provider-dispatch): the
  // whole point is ordering — the stop must come before gatherDeploymentConfig
  // (prompts, then S3/servers). A runtime harness for the deploy entrypoint
  // would need the full orchestrator mocked; the source order is the contract.
  const src = readRepoFile('src', 'deploy.js');

  it('calls findMissingRequiredEnv and exits 1 ahead of gatherDeploymentConfig', () => {
    const preflight = src.indexOf('findMissingRequiredEnv(');
    const gather = src.indexOf('await gatherDeploymentConfig(');
    expect(preflight).toBeGreaterThan(-1);
    expect(gather).toBeGreaterThan(-1);
    expect(preflight).toBeLessThan(gather);
    const block = src.slice(preflight, gather);
    expect(block).toMatch(/process\.exit\(1\)/);
    expect(block).toMatch(/vibecarbon configure/);
  });
});
