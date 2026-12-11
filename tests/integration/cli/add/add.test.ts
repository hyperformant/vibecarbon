/**
 * carbon8 add — comprehensive matrix against a real project.
 *
 * Each test gets a fresh clone of `carbon8 create` output. Verifies
 * .carbon8.json mutation + the actual filesystem effects users
 * encounter.
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PARKED_FEATURES } from '../../../../src/add.js';
import { hashContent } from '../../../../src/lib/checksum.js';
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

// Observability is parked: its own tests skip until `add` offers it again.
const OBSERVABILITY_OFFERED = !PARKED_FEATURES.includes('observability');

describe('carbon8 add', () => {
  let project: string;
  beforeEach(() => {
    project = realProject();
  });
  afterEach(() => {
    destroyRealProject(project);
  });

  describe('help', () => {
    it('rejects --online (single-dash only) and the removed -offline flag', () => {
      // `add` now installs from the packaged `services/` by default; `-online`
      // is the opt-in for fetching from GitHub. Double-dash is never accepted,
      // and the old `-offline` flag is gone.
      const r1 = runCli('add', ['--online'], { cwd: project });
      assertExitWith(r1, 1, 'unknown flag: --online');
      const r2 = runCli('add', ['-offline'], { cwd: project });
      assertExitWith(r2, 1, /unknown flag/i);
    });

    it('rejects --list (CLI sweep removed)', () => {
      const r = runCli('add', ['--list'], { cwd: project });
      assertExitWith(r, 1, 'unknown flag: --list');
    });
  });

  describe('off-TTY guard', () => {
    it('off-TTY without features fails with -features hint', () => {
      const r = runCli('add', [], { cwd: project });
      assertExitWith(r, 1, /needs an interactive terminal|-features/);
    });
  });

  describe('feature add (compose mode, default)', () => {
    it('add redis records the service in .carbon8.json', () => {
      const r = runCli('add', ['redis', '-y'], { cwd: project, timeoutMs: 30_000 });
      assertSuccess(r);
      expect(readManifest(project).services?.redis).toBeDefined();
    });

    it('observability compose overlay + volume configs are not pre-bundled by create', () => {
      // create.js no longer ships the observability stack — it arrives via
      // `add observability`. Guards against regressing back to pre-bundling.
      expect(existsSync(join(project, 'docker-compose.observability.yml'))).toBe(false);
      expect(existsSync(join(project, 'volumes/prometheus/prometheus.yml'))).toBe(false);
    });

    it.runIf(OBSERVABILITY_OFFERED)(
      'add observability installs the compose overlay + volume configs',
      () => {
        const r = runCli('add', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 });
        assertSuccess(r);
        expect(existsSync(join(project, 'docker-compose.observability.yml'))).toBe(true);
        expect(existsSync(join(project, 'volumes/prometheus/prometheus.yml'))).toBe(true);
        expect(
          existsSync(join(project, 'volumes/grafana/provisioning/datasources/datasources.yml')),
        ).toBe(true);
      },
    );

    it('add records a checksum for every file it writes, so upgrade treats them as unmodified', () => {
      const r = runCli('add', ['redis', '-y'], { cwd: project, timeoutMs: 30_000 });
      assertSuccess(r);
      const sums = (readManifest(project) as { fileChecksums?: Record<string, string> })
        .fileChecksums;
      for (const rel of [
        'docker-compose.redis.yml',
        'docker-compose.redis.prod.yml',
        'docker-compose.redis.override.yml',
        'redis-integration.md',
      ]) {
        expect(sums?.[rel], rel).toBe(hashContent(readFileSync(join(project, rel), 'utf-8')));
      }
      // Fresh from `add`, nothing to upgrade and nothing to back up.
      const up = runCli('upgrade', ['-y'], { cwd: project, timeoutMs: 120_000 });
      assertSuccess(up);
      const prod = join(project, 'docker-compose.redis.prod.yml');
      expect(existsSync(`${prod}.upgrade-backup`)).toBe(false);
      expect(existsSync(`${prod}.upgrade-new`)).toBe(false);
    });

    it('never writes through a symlinked path inside the project', () => {
      // A cloned project whose docker-compose.redis.override.yml is a symlink
      // to a path elsewhere: add must not write there.
      const outside = createTempDir('vc-add-outside-');
      symlinkSync(join(outside, 'target.yml'), join(project, 'docker-compose.redis.override.yml'));
      const r = runCli('add', ['redis', '-y'], { cwd: project, timeoutMs: 30_000 });
      assertSuccess(r);
      expect(readdirSync(outside)).toEqual([]);
      expect(r.stdout + r.stderr).toMatch(/symlink/i);
      // Everything else still lands, and only what landed is recorded.
      expect(existsSync(join(project, 'docker-compose.redis.yml'))).toBe(true);
      const sums = (readManifest(project) as { fileChecksums?: Record<string, string> })
        .fileChecksums;
      expect(sums?.['docker-compose.redis.yml']).toBeDefined();
      expect(sums?.['docker-compose.redis.override.yml']).toBeUndefined();
    });

    it('multi-feature add handles each feature in turn', () => {
      // One offered and one parked: the offered one installs, the parked one
      // is refused, and the run fails because one could not be added.
      const r = runCli('add', ['redis', 'n8n', '-y'], { cwd: project, timeoutMs: 30_000 });
      expect(r.exitCode).not.toBe(0);
      expect(`${r.stdout}\n${r.stderr}`).toContain('"n8n" is not available in this release');
      const m = readManifest(project);
      expect(m.services?.redis).toBeDefined();
      expect(m.services?.n8n).toBeUndefined();
    });

    it('idempotent — second add of the same feature succeeds without error', () => {
      const r1 = runCli('add', ['redis', '-y'], { cwd: project, timeoutMs: 30_000 });
      assertSuccess(r1);
      const r2 = runCli('add', ['redis', '-y'], { cwd: project, timeoutMs: 30_000 });
      // Either succeeds (idempotent) OR exits with a clear "already added"
      // message — both fine. Hard fail only on parser break.
      if (/unknown.*flag/i.test(r2.stderr)) {
        throw new Error(`parser error on second add:\n${r2.stderr}`);
      }
    });

    it('rejects unknown feature name', () => {
      const r = runCli('add', ['bogus-feature', '-y'], { cwd: project, timeoutMs: 30_000 });
      // Either explicit rejection or it falls through to "service not found".
      expect(r.exitCode).not.toBe(0);
    });
  });

  describe('parked features (turned off for this release)', () => {
    // Parked add-ons still ship under services/ (parked, not deleted) but are
    // refused by `add`. Guards the MVP freeze: re-listing them in LOCAL_FEATURES
    // without re-marking `status: 'parked'` would re-expose installs here.
    it.each(['n8n', 'metabase', 'observability'])(
      'refuses to add %s and records nothing',
      (feature) => {
        const r = runCli('add', [feature, '-y'], { cwd: project, timeoutMs: 30_000 });
        expect(r.exitCode).not.toBe(0);
        expect(`${r.stdout}\n${r.stderr}`).toContain('not available in this release');
        // Nothing recorded in the manifest and no compose overlay written:
        // the refusal happens before any file install.
        const m = readManifest(project);
        expect(m.services?.[feature]).toBeUndefined();
        expect(existsSync(join(project, `docker-compose.${feature}.yml`))).toBe(false);
      },
    );

    it('neither the off-TTY hint nor a typo suggestion names a parked feature', () => {
      const offTty = runCli('add', [], { cwd: project });
      assertExitWith(offTty, 1, 'redis');
      const typo = runCli('add', ['n8', '-y'], { cwd: project, timeoutMs: 30_000 });
      expect(typo.exitCode).not.toBe(0);
      for (const r of [offTty, typo]) {
        const out = `${r.stdout}\n${r.stderr}`;
        expect(out).not.toMatch(/n8n|metabase/i);
      }
    });

    it('-h lists available features but not parked ones', () => {
      const r = runCli('add', ['-h'], { cwd: project });
      assertSuccess(r);
      const out = `${r.stdout}\n${r.stderr}`;
      expect(out).toContain('redis');
      for (const name of PARKED_FEATURES) expect(out).not.toContain(name);
    });
  });

  // Any project: the k8s manifests an add-on brings are the same whatever
  // mode its environments run (the project here is a compose one).
  describe("feature add: the add-on's k8s manifests", () => {
    it.runIf(OBSERVABILITY_OFFERED)(
      'add observability (CLI/direct k3s path) isolates in its own namespace, NOT wired into base',
      () => {
        destroyRealProject(project);
        project = realProject(); // cicdEnabled defaults to falsy
        const r = runCli('add', ['observability', '-y'], {
          cwd: project,
          timeoutMs: 30_000,
        });
        assertSuccess(r);
        // The k8s manifests are copied into the project...
        expect(existsSync(join(project, 'k8s/base/observability/kustomization.yaml'))).toBe(true);
        // ...and set to their OWN namespace (H-9 isolation).
        const obsKust = readFileSync(
          join(project, 'k8s/base/observability/kustomization.yaml'),
          'utf-8',
        );
        expect(obsKust).toContain('namespace: carbon8-observability');
        // ...but are deliberately NOT wired into the base kustomization: base sets
        // `namespace: carbon8`, whose transformer would override the child
        // namespace and defeat the isolation. applyK3sManifests applies it as a
        // SEPARATE kustomization (mirrors cluster-autoscaler).
        const baseKust = readFileSync(join(project, 'k8s/base/kustomization.yaml'), 'utf-8');
        expect(baseKust).not.toContain('observability/');
      },
    );

    it.runIf(OBSERVABILITY_OFFERED)(
      'add observability is NEVER wired into base, even on a gitops (cicdEnabled) project',
      () => {
        // UNIFORM ISOLATION: observability must never enter k8s/base on ANY path
        // (the base namespace transformer would ship it un-isolated). On gitops the
        // stack simply isn't deployed yet: a loud warning fires at deploy time
        // (deployK8sGitOps) instead of silently shipping the un-isolated vuln.
        destroyRealProject(project);
        project = realProject();
        const configPath = join(project, '.carbon8.json');
        const config = JSON.parse(readFileSync(configPath, 'utf-8'));
        config.cicdEnabled = true;
        writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
        const r = runCli('add', ['observability', '-y'], {
          cwd: project,
          timeoutMs: 30_000,
        });
        assertSuccess(r);
        const baseKust = readFileSync(join(project, 'k8s/base/kustomization.yaml'), 'utf-8');
        expect(baseKust).not.toContain('observability/');
      },
    );

    it.runIf(OBSERVABILITY_OFFERED)(
      'add observability copies the {{K8S_STORAGE_CLASS}} placeholder UNRESOLVED (M3 Task 4)',
      () => {
        // add.js has no reliable per-environment provider signal (provider is
        // resolved and persisted per-ENVIRONMENT at `deploy` time, not by
        // `add`), so it must NOT bake a StorageClass literal into the copied
        // PVC manifests: that would silently hardcode Hetzner's
        // hcloud-volumes even on a DigitalOcean project. The placeholder is
        // resolved later, pre-apply, by applyK3sManifests
        // (renderK8sStorageClassPlaceholder, src/lib/deploy/k8s/k3s.js),
        // which has the deploy's actual resolved ProviderClass in scope.
        destroyRealProject(project);
        project = realProject();
        const r = runCli('add', ['observability', '-y'], { cwd: project, timeoutMs: 30_000 });
        assertSuccess(r);
        for (const pvc of ['grafana-pvc.yaml', 'loki-pvc.yaml', 'prometheus-pvc.yaml']) {
          const content = readFileSync(join(project, 'k8s/base/observability', pvc), 'utf-8');
          expect(content).toContain('storageClassName: {{K8S_STORAGE_CLASS}}');
          expect(content).not.toContain('hcloud-volumes');
        }
      },
    );

    it('add redis writes compose and leaves k8s alone: k8s/base has Redis from create', () => {
      destroyRealProject(project);
      project = realProject();
      const k8sFiles = () =>
        readdirSync(join(project, 'k8s'), { recursive: true }).map((f) => {
          const path = join(project, 'k8s', String(f));
          return statSync(path).isFile() ? `${f}:${readFileSync(path, 'utf-8')}` : String(f);
        });
      const before = k8sFiles();
      expect(existsSync(join(project, 'k8s/base/redis/deployment.yaml'))).toBe(true);
      const r = runCli('add', ['redis', '-y'], { cwd: project, timeoutMs: 30_000 });
      assertSuccess(r);
      expect(k8sFiles()).toEqual(before);
      expect(existsSync(join(project, 'docker-compose.redis.yml'))).toBe(true);
      // Prod overlay installs too — it drops the dev host-port publish so prod
      // never binds redis on the host (defense-in-depth behind the firewall).
      //
      // `!reset null`, NOT `ports: []`: Compose CONCATENATES `ports` across -f
      // files, so the empty list this used to assert contributed nothing and
      // the base file's `6379:6379` survived into prod — i.e. the assertion
      // pinned the literal text while the behavior it describes never held.
      // See tests/unit/deploy/compose-port-publication.test.ts.
      const redisProd = join(project, 'docker-compose.redis.prod.yml');
      expect(existsSync(redisProd)).toBe(true);
      expect(readFileSync(redisProd, 'utf-8')).toContain('ports: !reset null');
    });
  });

  describe('-no-git regression (the secret-scan bug we shipped a fix for)', () => {
    it('add redis succeeds in a -no-git project (no secret-scan refusal)', () => {
      destroyRealProject(project);
      project = realProject({ git: false });
      const r = runCli('add', ['redis', '-y'], {
        cwd: project,
        timeoutMs: 30_000,
      });
      // The 2026-05-07 fix: secret-scan must not fire on .env / .env.local
      // when there's no .git/. Hard fail if we see that regression.
      if (/Refusing to add: secrets detected/i.test(r.stdout + r.stderr)) {
        throw new Error(`secret-scan regression — refused on -no-git project:\n${r.stderr}`);
      }
      assertSuccess(r);
    });
  });
});
