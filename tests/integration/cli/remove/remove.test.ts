/**
 * vibecarbon remove — comprehensive matrix against a real project.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  return JSON.parse(readFileSync(join(p, '.vibecarbon.json'), 'utf-8'));
}

describe('vibecarbon remove', () => {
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
    // Only currently-available features can be added; parked features (n8n,
    // Metabase) are covered by the asymmetry test below.
    it.each(['observability', 'redis'])(
      'add then remove %s clears the service entry',
      (feature) => {
        const add = runCli('add', [feature, '-y'], { cwd: project, timeoutMs: 30_000 });
        assertSuccess(add);
        expect(readManifest(project).services?.[feature]).toBeDefined();

        const rm = runCli('remove', [feature, '-y'], { cwd: project, timeoutMs: 30_000 });
        assertSuccess(rm);
        expect(readManifest(project).services?.[feature]).toBeUndefined();
      },
    );
  });

  // The app server reads <NAME>_ENABLED at request time to tell the admin pages
  // which add-ons are on. `add` writes true and `remove` an explicit false: a
  // dropped line would leave the true a deployed environment already holds.
  // Neither writes a build-time twin (one image serves every environment), so
  // the flag is the only key of each file that names it.
  describe('add and remove switch the add-on flag', () => {
    it.each([
      ['observability', 'OBSERVABILITY_ENABLED'],
      ['redis', 'REDIS_ENABLED'],
    ])('%s: %s is true after add and false after remove', (feature, key) => {
      const flags = (file: string) =>
        Object.entries(parseDotenv(readFileSync(join(project, file), 'utf-8'))).filter(([k]) =>
          k.includes(key),
        );
      for (const file of ['.env', '.env.local']) expect(flags(file), file).toEqual([]);
      assertSuccess(runCli('add', [feature, '-y'], { cwd: project, timeoutMs: 30_000 }));
      for (const file of ['.env', '.env.local']) expect(flags(file), file).toEqual([[key, 'true']]);
      assertSuccess(runCli('remove', [feature, '-y'], { cwd: project, timeoutMs: 30_000 }));
      for (const file of ['.env', '.env.local']) {
        expect(flags(file), file).toEqual([[key, 'false']]);
      }
    });
  });

  // The k8s deploy renders the app and infra Secrets from .env
  // (loadShippedEnv, k3s.js) and applies them as `data`, so a key the manifest
  // leaves out leaves the cluster's Secret too
  // (tests/integration/docker/k8s-secret-last-applied.test.ts). `remove
  // redis` must therefore leave REDIS_URL out, or the app keeps dialing a
  // Redis that is gone.
  describe("remove takes the add-on's keys out of the next k8s deploy's Secrets", () => {
    it('redis: REDIS_URL and REDIS_PASSWORD are rendered after add, absent after remove', () => {
      const render = () => {
        const envLocal = loadShippedEnv(project);
        return {
          app: secretValues(
            secretManifest('vibecarbon-app-secrets', buildAppSecretData({ envLocal })),
          ),
          infra: secretValues(
            secretManifest('vibecarbon-infra-secrets', buildInfraSecretData({ envLocal })),
          ),
        };
      };
      assertSuccess(runCli('add', ['redis', '-y'], { cwd: project, timeoutMs: 30_000 }));
      const on = render();
      expect(on.app.REDIS_URL).toBe(`redis://:${on.infra.REDIS_PASSWORD}@redis:6379`);
      expect(on.infra.REDIS_PASSWORD).toMatch(/\S{16,}/);

      assertSuccess(runCli('remove', ['redis', '-y'], { cwd: project, timeoutMs: 30_000 }));
      const off = render();
      expect(Object.keys(off.app)).not.toContain('REDIS_URL');
      // The password stays in .env, so it stays in the infra Secret: the
      // redis Deployment a CLI-applied deploy leaves behind requires it.
      expect(off.infra.REDIS_PASSWORD).toBe(on.infra.REDIS_PASSWORD);
      // The flag stays, as the explicit false the app server reads.
      expect(off.app.REDIS_ENABLED).toBe('false');

      // A deploy ships .env: the same project with no .env.local at all
      // renders the same Secrets.
      rmSync(join(project, '.env.local'));
      expect(render()).toEqual(off);
    });
  });

  describe('remove drops what add wrote, and only that', () => {
    it('drops the checksums of the files it removes', () => {
      assertSuccess(runCli('add', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 }));
      assertSuccess(runCli('remove', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 }));
      const sums = Object.keys(
        (readManifest(project) as { fileChecksums?: Record<string, string> }).fileChecksums ?? {},
      );
      expect(
        sums.filter(
          (k) =>
            k.startsWith('k8s/base/observability/') ||
            k.startsWith('docker-compose.observability') ||
            k.startsWith('volumes/prometheus/') ||
            k === 'observability-integration.md',
        ),
      ).toEqual([]);
      // The template's own checksums stay.
      expect(sums).toContain('docker-compose.prod.yml');
    });

    it("keeps the project's own files under a directory the add-on shares", () => {
      // The observability manifest maps `volumes/` to `volumes/`; removing
      // the add-on must not take the template's volumes (traefik, db) with it.
      const shared = ['volumes/traefik/middlewares.yml', 'volumes/db/db-guard.sh'];
      for (const rel of shared) expect(existsSync(join(project, rel)), rel).toBe(true);
      assertSuccess(runCli('add', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 }));
      assertSuccess(runCli('remove', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 }));
      for (const rel of shared) expect(existsSync(join(project, rel)), rel).toBe(true);
      expect(existsSync(join(project, 'volumes/prometheus/prometheus.yml'))).toBe(false);
      expect(existsSync(join(project, 'k8s/base/observability'))).toBe(false);
    });
  });

  describe('remove never deletes through a symlink', () => {
    it('skips a file whose path runs through a symlinked directory', () => {
      assertSuccess(runCli('add', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 }));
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
      assertSuccess(runCli('add', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 }));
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
      const manifestPath = join(project, '.vibecarbon.json');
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
      const manifestPath = join(project, '.vibecarbon.json');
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

  describe('remove on a fresh project (no service added)', () => {
    it('graceful — no parser error, may be no-op or warn', () => {
      const r = runCli('remove', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 });
      if (/unknown.*flag/i.test(r.stderr)) {
        throw new Error(`parser error:\n${r.stderr}`);
      }
    });
  });
});
