/**
 * Unit tests for lib/upgrade-policy.js — the pure classifier that decides
 * which template files `vibecarbon upgrade` may auto-replace (safe), must
 * hand to the operator (merge), or must never touch (never). A wrong 'safe'
 * here silently overwrites user code, so the category rules get pinned.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CICD_WORKFLOW_FILES } from '../../../src/lib/ci-setup.js';
import {
  getFilePolicy,
  getUpgradeableFiles,
  upgradeAddsWhenMissing,
} from '../../../src/lib/upgrade-policy.js';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const TEMPLATE = join(REPO_ROOT, 'carbon');

describe('getFilePolicy', () => {
  it('classifies infra files as safe', () => {
    expect(getFilePolicy('Dockerfile')).toBe('safe');
    expect(getFilePolicy('docker-compose.prod.yml')).toBe('safe');
    expect(getFilePolicy('k8s/base/kustomization.yaml')).toBe('safe');
    // The Garage config the dev override mounts: missing, Docker mounts a directory.
    expect(getFilePolicy('volumes/s3/garage.toml')).toBe('safe');
    expect(getFilePolicy('k8s/base/deep/nested/file.yaml')).toBe('safe');
    expect(getFilePolicy('.github/workflows/vibecarbon-build.yml')).toBe('safe');
    // The compose db entrypoint docker-compose.yml mounts: missing, the db
    // container gets a directory there and never starts. The rest of
    // volumes/db stays never.
    expect(getFilePolicy('volumes/db/db-guard.sh')).toBe('safe');
    // compose-backup.sh sources walg-env.sh and the archive_command is
    // wal-archive.sh: stranded, an upgraded project backs up nothing.
    expect(getFilePolicy('volumes/db/walg-env.sh')).toBe('safe');
    expect(getFilePolicy('volumes/db/wal-archive.sh')).toBe('safe');
  });

  it('leaves cloud-init/ alone: the CLI boots servers from its own copy, and create never copied one (proof run 3)', () => {
    expect(getFilePolicy('cloud-init/docker-ce-setup.yaml')).toBe('never');
    expect(getFilePolicy('cloud-init/k3s/master-init.sh')).toBe('never');
    expect(getUpgradeableFiles(TEMPLATE).filter((f) => f.startsWith('cloud-init/'))).toEqual([]);
  });

  it('keeps the build workflow current, and adds it back only where the manifest says CI/CD is on', () => {
    const build = '.github/workflows/vibecarbon-build.yml';
    expect(getFilePolicy(build)).toBe('safe');
    expect(upgradeAddsWhenMissing(build)).toBe(false);
    expect(upgradeAddsWhenMissing(build, 'safe', {})).toBe(false);
    expect(upgradeAddsWhenMissing(build, 'safe', { cicdEnabled: false })).toBe(false);
    expect(upgradeAddsWhenMissing(build, 'safe', { cicdEnabled: true })).toBe(true);
    expect(upgradeAddsWhenMissing('Dockerfile')).toBe(true);
    expect(upgradeAddsWhenMissing('docker-compose.yml')).toBe(true);
    expect(upgradeAddsWhenMissing('src/server/index.ts')).toBe(false);
  });

  it('only the workflows configure cicd installs are kept from a project that lacks them (review of #642)', () => {
    // A template workflow create copies (a test workflow, say) reaches an
    // existing project like any other file: a glob over .github/workflows/
    // kept every one of them out.
    for (const rel of CICD_WORKFLOW_FILES) expect(upgradeAddsWhenMissing(rel)).toBe(false);
    expect(upgradeAddsWhenMissing('.github/workflows/test.yml')).toBe(true);
    expect(upgradeAddsWhenMissing('.github/workflows/nested/lint.yml')).toBe(true);
  });

  it('classifies drizzle.config.ts as safe, so a project created without it gets it', () => {
    expect(getFilePolicy('drizzle.config.ts')).toBe('safe');
  });

  it('classifies Claude hook scripts as safe so projects get fixes', () => {
    expect(getFilePolicy('.claude/hooks/clean-merged.sh')).toBe('safe');
    expect(getFilePolicy('.claude/hooks/ff-main.sh')).toBe('safe');
  });

  it('classifies user-blended files as merge', () => {
    expect(getFilePolicy('docker-compose.yml')).toBe('merge');
    expect(getFilePolicy('package.json')).toBe('merge');
    expect(getFilePolicy('vite.config.ts')).toBe('merge');
    expect(getFilePolicy('k8s/overlays/prod/patch.yaml')).toBe('merge');
  });

  it('classifies user code and data as never', () => {
    expect(getFilePolicy('src/index.ts')).toBe('never');
    expect(getFilePolicy('src/deep/nested/component.tsx')).toBe('never');
    expect(getFilePolicy('.env')).toBe('never');
    expect(getFilePolicy('pnpm-lock.yaml')).toBe('never');
    expect(getFilePolicy('volumes/db/data.sql')).toBe('never');
    expect(getFilePolicy('README.md')).toBe('never');
  });

  // After create, db/migrations is the project's own history (the app
  // applies it at startup, ledger in drizzle.__drizzle_migrations). An
  // upgrade that rewrote or added a migration would change what an applied
  // ledger means, or replay the template's baseline over a live schema.
  it('never touches db/migrations, the SQL or drizzle meta', () => {
    for (const f of [
      'db/migrations/0000_baseline_pre.sql',
      'db/migrations/0001_baseline_schema.sql',
      'db/migrations/0007_add_projects.sql',
      'db/migrations/meta/_journal.json',
      'db/migrations/meta/0001_snapshot.json',
    ]) {
      expect(getFilePolicy(f), f).toBe('never');
    }
  });

  it('never ships the template-only migrations census or tests at all', () => {
    expect(getFilePolicy('tests/structural/template-migrations-census.test.ts')).toBe('never');
  });

  // The security test reads each add-on's addon-workloads.json, which upgrade
  // ships as the add-on's file, so it and its helper ship too. No other test:
  // the rest check the project's own code, and a missing safe file comes back.
  it('ships the k8s security test and its helper, and no other template test', () => {
    expect(getFilePolicy('tests/structural/security-invariants.test.ts')).toBe('safe');
    expect(getFilePolicy('tests/_helpers/k8s-workloads.ts')).toBe('safe');
    for (const f of [
      'tests/structural/db-access-census.test.ts',
      'tests/structural/i18n-parity.test.ts',
      'tests/structural/route-indexing.test.ts',
      'tests/structural/x.test.ts',
      'tests/_helpers/app.ts',
      'tests/unit/server/x.test.ts',
    ]) {
      expect(getFilePolicy(f), f).toBe('never');
    }
  });

  it('defaults unclassified paths to never', () => {
    expect(getFilePolicy('some-random-file.txt')).toBe('never');
    expect(getFilePolicy('docs/notes.md')).toBe('never');
  });

  it('does not let a ** pattern match its bare directory prefix', () => {
    // 'k8s/base/**' requires a path segment under k8s/base/.
    expect(getFilePolicy('k8s/base')).toBe('never');
    expect(getFilePolicy('k8s/basefoo/x.yaml')).toBe('never');
  });
});

describe('getUpgradeableFiles', () => {
  const dir = createTempDir('vc-upgrade-policy-');

  it('returns only safe + merge files, skipping node_modules and .git', () => {
    const files = [
      'Dockerfile', // safe
      'package.json', // merge
      'k8s/base/kustomization.yaml', // safe
      'src/app.ts', // never
      'README.md', // never
      'node_modules/pkg/index.js', // dir skipped entirely
      '.git/HEAD', // dir skipped entirely
    ];
    for (const f of files) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), 'x');
    }

    const upgradeable = getUpgradeableFiles(dir).sort();
    expect(upgradeable).toEqual(['Dockerfile', 'k8s/base/kustomization.yaml', 'package.json']);
  });

  it('returns an empty list for an unreadable root', () => {
    expect(getUpgradeableFiles(join(dir, 'does-not-exist'))).toEqual([]);
  });
});

describe('needs-review conflict prompts default to replace', () => {
  // 2026-07-16 (Brandon): enter-through must APPLY the upgrade (with a
  // .upgrade-backup escape hatch), not strand improvements in .upgrade-new
  // files nobody renames. Pins BOTH selects (initial prompt + post-diff
  // re-prompt) in src/upgrade.js.
  it("every conflict select in upgrade.js uses initialValue: 'replace'", () => {
    const src = readRepoFile('src/upgrade.js');
    const defaults = [...src.matchAll(/initialValue: '(\w+)'/g)].map((m) => m[1]);
    expect(defaults.length).toBeGreaterThanOrEqual(2);
    expect(new Set(defaults)).toEqual(new Set(['replace']));
  });
});
