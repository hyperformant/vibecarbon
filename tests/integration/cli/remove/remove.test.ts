/**
 * carbon8 remove — comprehensive matrix against a real project.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildAppSecretData,
  buildInfraSecretData,
  loadShippedEnv,
} from '../../../../src/lib/deploy/k8s/k3s.js';
import { secretManifest } from '../../../../src/lib/deploy/k8s/secret-apply.js';
import { parseDotenv } from '../../../../src/lib/dotenv.js';
import { secretValues } from '../../../_shared/secret-manifest.js';
import { REPO_ROOT } from '../../../_shared/source-files.js';
import { createTempDir } from '../../../_shared/temp-dir.js';
import {
  assertExitWith,
  assertSuccess,
  destroyRealProject,
  realProject,
  runCli,
} from '../../_harness/index.js';

function readManifest(p: string): { services?: Record<string, unknown> } {
  return JSON.parse(readFileSync(join(p, '.carbon8.json'), 'utf-8'));
}

// Observability is parked, so `add` refuses it: seed the directories it maps
// and its manifest entry, as in a project that installed it before.
function seedObservability(p: string): void {
  const svc = join(REPO_ROOT, 'services', 'observability');
  cpSync(join(svc, 'volumes'), join(p, 'volumes'), { recursive: true });
  cpSync(join(svc, 'k8s'), join(p, 'k8s', 'base', 'observability'), { recursive: true });
  const manifestPath = join(p, '.carbon8.json');
  const seeded = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  seeded.services = { ...(seeded.services ?? {}), observability: { version: '1.0.0' } };
  writeFileSync(manifestPath, JSON.stringify(seeded, null, 2));
}

describe('carbon8 remove', () => {
  let project: string;
  beforeEach(() => {
    project = realProject();
  });
  afterEach(() => {
    destroyRealProject(project);
  });

  describe('help', () => {
    it('rejects the double-dash --force form (single-dash -force remains as a -y alias)', () => {
      const r = runCli('remove', ['--force'], { cwd: project });
      assertExitWith(r, 1, 'unknown flag: --force');
    });
  });

  describe('off-TTY guard', () => {
    it('off-TTY without features fails', () => {
      const r = runCli('remove', [], { cwd: project });
      assertExitWith(r, 1, /needs an interactive terminal|-features/);
    });
  });

  describe('add → remove round-trips', () => {
    // Only currently-available features can be added; parked features are
    // covered by the asymmetry test below.
    it.each(['redis'])('add then remove %s clears the service entry', (feature) => {
      const add = runCli('add', [feature, '-y'], { cwd: project, timeoutMs: 30_000 });
      assertSuccess(add);
      expect(readManifest(project).services?.[feature]).toBeDefined();

      const rm = runCli('remove', [feature, '-y'], { cwd: project, timeoutMs: 30_000 });
      assertSuccess(rm);
      expect(readManifest(project).services?.[feature]).toBeUndefined();
    });
  });

  // The app server reads <NAME>_ENABLED at request time to tell the admin pages
  // which add-ons are on. `add` writes true and `remove` an explicit false: a
  // dropped line would leave the true a deployed environment already holds.
  // Neither writes a build-time twin (one image serves every environment), so
  // the flag is the only key of each file that names it.
  describe('add and remove switch the add-on flag', () => {
    it.each([['redis', 'REDIS_ENABLED']])(
      '%s: %s is true after add and false after remove',
      (feature, key) => {
        const flags = (file: string) =>
          Object.entries(parseDotenv(readFileSync(join(project, file), 'utf-8'))).filter(([k]) =>
            k.includes(key),
          );
        for (const file of ['.env', '.env.local']) expect(flags(file), file).toEqual([]);
        assertSuccess(runCli('add', [feature, '-y'], { cwd: project, timeoutMs: 30_000 }));
        for (const file of ['.env', '.env.local'])
          expect(flags(file), file).toEqual([[key, 'true']]);
        assertSuccess(runCli('remove', [feature, '-y'], { cwd: project, timeoutMs: 30_000 }));
        for (const file of ['.env', '.env.local']) {
          expect(flags(file), file).toEqual([[key, 'false']]);
        }
      },
    );
  });

  // The k8s deploy renders the app and infra Secrets from .env
  // (loadShippedEnv, k3s.js). Redis is part of k8s/base, so `add redis` and
  // `remove redis` (compose and local dev only) leave both Secrets as they were.
  describe("add and remove redis leave the next k8s deploy's Secrets alone", () => {
    it('redis: REDIS_URL and REDIS_PASSWORD are rendered before add, after add and after remove', () => {
      const render = () => {
        const envLocal = loadShippedEnv(project);
        return {
          app: secretValues(
            secretManifest('carbon8-app-secrets', buildAppSecretData({ envLocal })),
          ),
          infra: secretValues(
            secretManifest('carbon8-infra-secrets', buildInfraSecretData({ envLocal })),
          ),
        };
      };
      const created = render();
      expect(created.app.REDIS_URL).toBe(`redis://:${created.infra.REDIS_PASSWORD}@redis:6379`);
      expect(created.infra.REDIS_PASSWORD).toMatch(/\S{16,}/);
      assertSuccess(runCli('add', ['redis', '-y'], { cwd: project, timeoutMs: 30_000 }));
      const on = render();
      expect(on.app.REDIS_URL).toBe(created.app.REDIS_URL);
      expect(on.infra.REDIS_PASSWORD).toBe(created.infra.REDIS_PASSWORD);

      assertSuccess(runCli('remove', ['redis', '-y'], { cwd: project, timeoutMs: 30_000 }));
      const off = render();
      expect(off.app.REDIS_URL).toBe(created.app.REDIS_URL);
      expect(off.infra.REDIS_PASSWORD).toBe(created.infra.REDIS_PASSWORD);
      // The flag stays, as the explicit false the app server reads.
      expect(off.app.REDIS_ENABLED).toBe('false');
      expect(existsSync(join(project, 'k8s/base/redis/deployment.yaml'))).toBe(true);

      // A deploy ships .env: the same project with no .env.local at all
      // renders the same Secrets.
      rmSync(join(project, '.env.local'));
      expect(render()).toEqual(off);
    });
  });

  describe('remove drops what add wrote, and only that', () => {
    it('drops the checksums of the files it removes', () => {
      const sums = () =>
        Object.keys(
          (readManifest(project) as { fileChecksums?: Record<string, string> }).fileChecksums ?? {},
        );
      const redis = (k: string) =>
        k.startsWith('docker-compose.redis') || k === 'redis-integration.md';
      assertSuccess(runCli('add', ['redis', '-y'], { cwd: project, timeoutMs: 30_000 }));
      expect(sums().filter(redis)).toHaveLength(4);
      assertSuccess(runCli('remove', ['redis', '-y'], { cwd: project, timeoutMs: 30_000 }));
      expect(sums().filter(redis)).toEqual([]);
      // The template's own checksums stay.
      expect(sums()).toContain('docker-compose.prod.yml');
    });

    it("keeps the project's own files under a directory the add-on shares", () => {
      // The observability manifest maps `volumes/` to `volumes/`; removing
      // the add-on must not take the template's volumes (traefik, db) with it.
      const shared = ['volumes/traefik/middlewares.yml', 'volumes/db/db-guard.sh'];
      for (const rel of shared) expect(existsSync(join(project, rel)), rel).toBe(true);
      seedObservability(project);
      expect(existsSync(join(project, 'volumes/prometheus/prometheus.yml'))).toBe(true);
      assertSuccess(runCli('remove', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 }));
      for (const rel of shared) expect(existsSync(join(project, rel)), rel).toBe(true);
      expect(existsSync(join(project, 'volumes/prometheus/prometheus.yml'))).toBe(false);
      expect(existsSync(join(project, 'k8s/base/observability'))).toBe(false);
    });
  });

  describe('remove never deletes through a symlink', () => {
    it('skips a file whose path runs through a symlinked directory', () => {
      seedObservability(project);
      // volumes/prometheus becomes a link to a directory outside the project
      // holding a file of the same name.
      const outside = createTempDir('vc-remove-outside-');
      writeFileSync(join(outside, 'prometheus.yml'), 'outside\n');
      rmSync(join(project, 'volumes', 'prometheus'), { recursive: true, force: true });
      symlinkSync(outside, join(project, 'volumes', 'prometheus'));
      const r = runCli('remove', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 });
      assertSuccess(r);
      expect(readFileSync(join(outside, 'prometheus.yml'), 'utf-8')).toBe('outside\n');
      expect(r.stdout + r.stderr).toMatch(/symlink/i);
    });

    it('skips a whole-directory mapping that is a symlink', () => {
      seedObservability(project);
      const outside = createTempDir('vc-remove-outside-');
      writeFileSync(join(outside, 'kustomization.yaml'), 'outside\n');
      rmSync(join(project, 'k8s', 'base', 'observability'), { recursive: true, force: true });
      symlinkSync(outside, join(project, 'k8s', 'base', 'observability'));
      const r = runCli('remove', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 });
      assertSuccess(r);
      expect(readFileSync(join(outside, 'kustomization.yaml'), 'utf-8')).toBe('outside\n');
    });
  });

  describe('a parked add-on installed earlier loses its own files', () => {
    it('removes the files n8n mapped into shared directories, and leaves the template ones', () => {
      // The template ships none of n8n's files, so every one `add` wrote goes,
      // including those under volumes/db/, which the template's db scripts share.
      const mapped: Record<string, string> = {
        'volumes/db/n8n-init.sh': 'db/init.sh',
        'volumes/n8n/hooks.js': 'hooks/hooks.js',
        'docker-compose.n8n.prod.yml': 'compose/docker-compose.prod.yml',
      };
      for (const [rel, src] of Object.entries(mapped)) {
        expect(existsSync(join(REPO_ROOT, 'carbon', rel)), rel).toBe(false);
        mkdirSync(dirname(join(project, rel)), { recursive: true });
        writeFileSync(join(project, rel), readFileSync(join(REPO_ROOT, 'services', 'n8n', src)));
      }
      const manifestPath = join(project, '.carbon8.json');
      const seeded = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      seeded.services = { ...(seeded.services ?? {}), n8n: { version: '1.0.0' } };
      writeFileSync(manifestPath, JSON.stringify(seeded, null, 2));
      assertSuccess(runCli('remove', ['n8n', '-y'], { cwd: project, timeoutMs: 30_000 }));
      for (const rel of Object.keys(mapped))
        expect(existsSync(join(project, rel)), rel).toBe(false);
      expect(existsSync(join(project, 'volumes/db/db-guard.sh'))).toBe(true);
    });
  });

  describe('parked features can still be removed (add blocks, remove allows)', () => {
    it('removes a parked-but-installed service from the manifest', () => {
      // `add n8n` is refused now, but a project that installed n8n before the
      // freeze must still be able to remove it. Seed the manifest directly to
      // simulate that pre-existing install, then confirm remove clears it.
      const manifestPath = join(project, '.carbon8.json');
      const seeded = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      seeded.services = {
        ...(seeded.services ?? {}),
        n8n: { addedAt: new Date().toISOString(), version: '1.0.0' },
      };
      writeFileSync(manifestPath, JSON.stringify(seeded, null, 2));

      const rm = runCli('remove', ['n8n', '-y'], { cwd: project, timeoutMs: 30_000 });
      assertSuccess(rm);
      expect(readManifest(project).services?.n8n).toBeUndefined();
    });
  });

  // A remove that cannot read the add-on's manifest guesses no paths: a
  // guessed k8s/base/<name>/ can be one the template owns (Redis on k8s).
  // The -online fallback to the packaged copy: tests/unit/remove/read-service-manifest.test.ts.
  describe('remove without a manifest', () => {
    it('removes nothing for a service this carbon8 has no manifest for', () => {
      const manifestPath = join(project, '.carbon8.json');
      const seeded = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      seeded.services = { ...(seeded.services ?? {}), bogus: {} };
      writeFileSync(manifestPath, JSON.stringify(seeded, null, 2));
      const kustomization = readFileSync(join(project, 'k8s/base/kustomization.yaml'), 'utf-8');
      const r = runCli('remove', ['bogus', '-y'], { cwd: project, timeoutMs: 30_000 });
      assertExitWith(r, 1, 'Nothing was removed');
      expect(readManifest(project).services?.bogus).toBeDefined();
      expect(readFileSync(join(project, 'k8s/base/kustomization.yaml'), 'utf-8')).toBe(
        kustomization,
      );
    });
  });

  describe('remove on a fresh project (no service added)', () => {
    it('graceful — no parser error, may be no-op or warn', () => {
      const r = runCli('remove', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 });
      if (/unknown.*flag/i.test(r.stderr)) {
        throw new Error(`parser error:\n${r.stderr}`);
      }
    });
  });
});
