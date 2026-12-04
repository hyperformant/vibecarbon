/**
 * Census for the operator object-storage credential env names:
 *
 *   compute/DNS token   <PROVIDER>_API_TOKEN
 *   object storage      <PROVIDER>_ACCESS_KEY
 *                       <PROVIDER>_SECRET_KEY
 *                       <PROVIDER>_STORAGE_REGION
 *
 * `<PROVIDER>` is the registry id uppercased, so the names track the id.
 * `S3_ACCESS_KEY`, `S3_SECRET_KEY` and the other `S3_*` names are also the
 * server-side, provider-agnostic namespace (renderBundle,
 * applyVibecarbonSecrets, wal-g's AWS_* mapping in carbon/docker-compose.yml)
 * and must survive, so they are banned only on the operator surface (provider
 * storage statics, the config-registry operator-secret class, guided setup and
 * menus). `*_SPACES_*` and `*_OBJECT_STORAGE_*` are banned in all of `src/`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { operatorSecretKeys } from '../../../src/lib/config-registry.js';
import { parseDotenv } from '../../../src/lib/dotenv.js';
import { PROVIDERS } from '../../../src/lib/providers/index.js';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

/**
 * Canonical prefix for a provider: its registry id, uppercased.
 *
 * This used to strip `_API_TOKEN` off TOKEN_ENV, which silently assumed every
 * provider's token env is spelled `<PREFIX>_API_TOKEN`. Scaleway is the first
 * one where that is false — its API credential IS the secret key
 * (TOKEN_ENV = 'SCALEWAY_SECRET_KEY'), so the strip was a no-op and the
 * convention demanded `SCALEWAY_SECRET_KEY_ACCESS_KEY`. The registry id is
 * what `<PROVIDER>` has always meant; derive it from that instead.
 */
function providerPrefix(id: string): string {
  return id.toUpperCase();
}

// Legacy spellings the standardization retired. Any of these appearing on the
// operator surface is a regression.
const LEGACY_OPERATOR_KEY = /^(S3_ACCESS_KEY|S3_SECRET_KEY|HETZNER_S3_REGION)$/;
// Sub-patterns that only ever named an operator storage key (never a
// server-side var) — safe to ban anywhere in src/.
const LEGACY_OPERATOR_ONLY_PATTERN =
  /_SPACES_(KEY|SECRET|REGION)|_OBJECT_STORAGE_(KEY|SECRET|REGION)/;

describe('credential key convention — provider storage statics', () => {
  it('every provider OBJECT_STORAGE_ENV matches <PROVIDER>_ACCESS_KEY/<PROVIDER>_SECRET_KEY', () => {
    for (const [id, ProviderClass] of Object.entries(PROVIDERS)) {
      const P = ProviderClass as unknown as {
        TOKEN_ENV: string;
        OBJECT_STORAGE_ENV: string[];
      };
      const pair = P.OBJECT_STORAGE_ENV;
      if (!pair || pair.length === 0) continue; // provider with no object storage
      const prefix = providerPrefix(id);
      expect(pair, `${id}.OBJECT_STORAGE_ENV must be a [access, secret] pair`).toHaveLength(2);
      expect(pair[0], `${id} access-key env`).toBe(`${prefix}_ACCESS_KEY`);
      expect(pair[1], `${id} secret-key env`).toBe(`${prefix}_SECRET_KEY`);
    }
  });

  it('every provider S3_REGION_ENV (when set) matches <PROVIDER>_STORAGE_REGION', () => {
    for (const [id, ProviderClass] of Object.entries(PROVIDERS)) {
      const P = ProviderClass as unknown as { TOKEN_ENV: string; S3_REGION_ENV: string };
      if (!P.S3_REGION_ENV) continue;
      const prefix = providerPrefix(id);
      expect(P.S3_REGION_ENV, `${id} storage-region env`).toBe(`${prefix}_STORAGE_REGION`);
    }
  });

  it('no provider storage static carries a legacy spelling', () => {
    for (const [id, ProviderClass] of Object.entries(PROVIDERS)) {
      const P = ProviderClass as unknown as { OBJECT_STORAGE_ENV: string[]; S3_REGION_ENV: string };
      for (const key of [...(P.OBJECT_STORAGE_ENV ?? []), P.S3_REGION_ENV].filter(Boolean)) {
        expect(LEGACY_OPERATOR_KEY.test(key), `${id}: ${key} is a legacy operator key`).toBe(false);
        expect(
          LEGACY_OPERATOR_ONLY_PATTERN.test(key),
          `${id}: ${key} is a legacy operator key`,
        ).toBe(false);
      }
    }
  });
});

describe('credential key convention — config-registry operator secrets', () => {
  it('no operator-secret key uses a legacy spelling', () => {
    for (const key of operatorSecretKeys()) {
      expect(LEGACY_OPERATOR_KEY.test(key), `${key} is a legacy operator key`).toBe(false);
      expect(LEGACY_OPERATOR_ONLY_PATTERN.test(key), `${key} is a legacy operator key`).toBe(false);
    }
  });

  it('every provider storage static is registry-backed for a configure-managed provider', () => {
    // Hetzner + DigitalOcean are configure-managed; their access/secret pairs
    // must appear in the operator-secret registry under the new names.
    const registry = new Set(operatorSecretKeys());
    for (const id of ['hetzner', 'digitalocean']) {
      const P = PROVIDERS[id] as unknown as { OBJECT_STORAGE_ENV: string[] };
      for (const key of P.OBJECT_STORAGE_ENV ?? []) {
        expect(registry.has(key), `${id}: ${key} must be an operator-secret registry key`).toBe(
          true,
        );
      }
    }
  });
});

describe('credential key convention — config-registry <-> .env.e2e.example parity', () => {
  const examplePath = join(REPO_ROOT, 'tests', '.env.e2e.example');
  const exampleKeys = Object.keys(parseDotenv(readFileSync(examplePath, 'utf-8')));

  // DOCKER_HUB_* were excluded here before the operator config hygiene pass
  // registered them (operator-shell-level, where: 'operator shell'). They are
  // now registry-backed and flow through the parity check below like any
  // other operator-secret key, so this set is currently empty — kept as the
  // place a genuinely non-registry example key would go.
  const NON_REGISTRY_EXAMPLE_KEYS = new Set();

  // Operator-secret keys that are NOT per-provider e2e credential tokens this
  // file's header promises ("Operator e2e credential tokens for `pnpm
  // test:e2e`") — the e2e matrix never exercises them at all:
  //   PULUMI_BACKEND_URL — opt-in Pulumi Cloud override; e2e always uses the
  //                       provider's own S3 state backend, never Pulumi Cloud.
  //   GHCR_PULL_TOKEN   — the app image's pull token for a headless
  //                       `configure cicd <env>`; the e2e matrix never runs
  //                       configure cicd.
  // (ACME_CA_SERVER used to sit here; it is runtime-config in `.env` since the
  // 2026-09-19 whole-branch review, so it is no longer an operator-secret key
  // at all and needs no exemption. The harness still sets it programmatically
  // in tests/e2e/utils/e2e-env.js.)
  const REGISTRY_ONLY_OPERATOR_KEYS = new Set([
    'PULUMI_BACKEND_URL',
    'VIBECARBON_STATE_PASSPHRASE',
    'GHCR_PULL_TOKEN',
  ]);

  it('.env.e2e.example carries no legacy spelling', () => {
    for (const key of exampleKeys) {
      expect(LEGACY_OPERATOR_KEY.test(key), `${key} is a legacy operator key`).toBe(false);
      expect(LEGACY_OPERATOR_ONLY_PATTERN.test(key), `${key} is a legacy operator key`).toBe(false);
    }
  });

  it('operator-secret registry keys == .env.e2e.example keys (minus non-registry keys)', () => {
    const exampleOperatorKeys = exampleKeys.filter((k) => !NON_REGISTRY_EXAMPLE_KEYS.has(k)).sort();
    const expectedRegistryKeys = operatorSecretKeys().filter(
      (k) => !REGISTRY_ONLY_OPERATOR_KEYS.has(k),
    );
    expect(exampleOperatorKeys).toEqual([...expectedRegistryKeys].sort());
  });
});

describe('credential key convention — no legacy operator-only spellings survive in src/', () => {
  it('no *_SPACES_* / *_OBJECT_STORAGE_* credential spelling remains under src/', () => {
    const srcRoot = join(REPO_ROOT, 'src');
    const offenders: string[] = [];
    for (const file of sourceFiles(srcRoot, { exts: ['.js', '.ts', '.mjs'] })) {
      const text = readFileSync(file, 'utf-8');
      for (const line of text.split('\n')) {
        if (LEGACY_OPERATOR_ONLY_PATTERN.test(line)) {
          offenders.push(`${file}: ${line.trim()}`);
        }
      }
    }
    expect(
      offenders,
      `legacy operator-only spellings still present:\n${offenders.join('\n')}`,
    ).toEqual([]);
  });
});
