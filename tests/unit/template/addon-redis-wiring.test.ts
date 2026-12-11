import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { renderBundle } from '../../../src/lib/deploy/bundle.js';
import { buildAppSecretData, buildInfraSecretData } from '../../../src/lib/deploy/k8s/k3s.js';
import { parseDotenv } from '../../../src/lib/dotenv.js';
import { createTempDir } from '../../_shared/temp-dir.js';

/**
 * Redis addon wiring contract (2026-07-23): `carbon8 add redis` must wire
 * the APP to the Redis container, not just provision it. The app's only Redis
 * consumer (the distributed rate-limit store) reads REDIS_URL and silently
 * falls back to in-memory when it is absent — which shipped for months as an
 * idle Redis container next to non-distributed rate limiting. The overlay
 * extends the app service with a password-bearing connection URL.
 */
describe('redis addon: app wiring', () => {
  const overlay = readFileSync(
    join(process.cwd(), 'services/redis/compose/docker-compose.yml'),
    'utf-8',
  );

  it('extends the app service with a password-bearing REDIS_URL', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal compose interpolation, not a JS template
    expect(overlay).toContain('REDIS_URL: "redis://:${REDIS_PASSWORD}@redis:6379"');
  });

  it('redis still requires auth (requirepass)', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal compose interpolation, not a JS template
    expect(overlay).toContain('--requirepass ${REDIS_PASSWORD}');
  });
});

// Redis is part of k8s/base on k8s (the app runs 2 to 10 copies there, and
// each would otherwise count rate limits on its own), so every k8s deploy
// points the app at it, whatever the compose add-on's REDIS_ENABLED says.
describe('redis on k8s: built in', () => {
  it('the app Secret carries REDIS_URL and the infra Secret REDIS_PASSWORD, add-on or not', () => {
    for (const flag of [{}, { REDIS_ENABLED: 'true' }, { REDIS_ENABLED: 'false' }]) {
      const envLocal = { ...flag, REDIS_PASSWORD: 'SENTINEL_REDIS_PASSWORD' };
      expect(buildInfraSecretData({ envLocal }).REDIS_PASSWORD).toBe('SENTINEL_REDIS_PASSWORD');
      const app = buildAppSecretData({ envLocal });
      expect(app.REDIS_URL).toBe('redis://:SENTINEL_REDIS_PASSWORD@redis:6379');
      expect(app).not.toHaveProperty('REDIS_PASSWORD');
    }
  });

  it('never a REDIS_URL without a password (the deploy preflight stops that .env first)', () => {
    expect(buildAppSecretData({ envLocal: { REDIS_ENABLED: 'true' } })).not.toHaveProperty(
      'REDIS_URL',
    );
  });

  it('the redis pod takes its password from the infra Secret, with no optional fallback', () => {
    const redis = readFileSync(
      join(process.cwd(), 'carbon/k8s/base/redis/deployment.yaml'),
      'utf-8',
    );
    expect(redis).toMatch(/secretKeyRef:\s+name: carbon8-infra-secrets\s+key: REDIS_PASSWORD\s*$/m);
    expect(redis).not.toMatch(/optional:/);
  });
});

// Rate limit keys are one per client address, so their count is the client's
// to choose: Redis evicts the idlest key at its own ceiling rather than being
// OOM-killed at the container's, which would reset every counter at once.
describe('redis on k8s: a memory ceiling below the container limit', () => {
  it('runs with --maxmemory at most 75% of the memory limit, evicting by LRU', () => {
    const doc = parse(
      readFileSync(join(process.cwd(), 'carbon/k8s/base/redis/deployment.yaml'), 'utf-8'),
    );
    const [redis] = doc.spec.template.spec.containers;
    const arg = (name: string) => redis.command[redis.command.indexOf(name) + 1];
    const mib = (v: string) => Number(/^(\d+)(?:mb|Mi)$/.exec(v)?.[1]);
    expect(arg('--maxmemory-policy')).toBe('allkeys-lru');
    expect(mib(arg('--maxmemory'))).toBeGreaterThan(0);
    expect(mib(arg('--maxmemory'))).toBeLessThanOrEqual(mib(redis.resources.limits.memory) * 0.75);
  });
});

// Compose runs one app copy, where in-memory counting is exact: without the
// add-on the app gets no REDIS_URL, though every project's .env holds the password.
describe('redis on compose: only with the add-on', () => {
  it('a bundle without the add-on gives the app no REDIS_URL and no password', () => {
    const cwd = process.cwd();
    const dir = createTempDir('vc-redis-compose-');
    writeFileSync(join(dir, '.env'), 'REDIS_PASSWORD=SENTINEL_REDIS_PASSWORD\n');
    process.chdir(dir);
    let stage = '';
    try {
      stage = renderBundle('myproj', {});
      const appEnv = parseDotenv(readFileSync(join(stage, 'app.env'), 'utf-8'));
      expect(appEnv).not.toHaveProperty('REDIS_URL');
      expect(appEnv).not.toHaveProperty('REDIS_PASSWORD');
      expect(existsSync(join(stage, 'docker-compose.redis.yml'))).toBe(false);
    } finally {
      process.chdir(cwd);
      if (stage) rmSync(stage, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
