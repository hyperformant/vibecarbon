/**
 * Census: every path `vibecarbon upgrade` may add to a project is a path
 * `vibecarbon create` puts in a fresh one, so the two agree on what a
 * project holds.
 *
 * Proof run 3 (2026-12-01) ran upgrade on a project create had just made and
 * got 21 files under cloud-init/ that create never copies and nothing reads
 * (the CLI boots servers from its own bundled copy). The same check found the
 * build workflow: configure cicd installs it, create does not, and upgrade
 * added it to every project, which turned on GitHub builds where CI/CD was
 * never set up.
 *
 * The template's files are checked here against a project create made
 * (realProject is one `vibecarbon create`, cached and copied). An add-on's
 * files are upgrade's only by the map `vibecarbon add` copied them by
 * (addonUpgradeEntries reads the same manifest), so they agree by
 * construction.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getFilePolicy,
  getUpgradeableFiles,
  upgradeAddsWhenMissing,
} from '../../../../src/lib/upgrade-policy.js';
import { REPO_ROOT } from '../../../_shared/source-files.js';
import { assertSuccess, destroyRealProject, realProject, runCli } from '../../_harness/index.js';

const TEMPLATE = join(REPO_ROOT, 'carbon');

/** Every file under dir, relative to it, outside .git and node_modules. */
function filesUnder(dir: string, root = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === '.git' || e.name === 'node_modules') return [];
    const full = join(dir, e.name);
    return e.isDirectory() ? filesUnder(full, root) : [relative(root, full)];
  });
}

describe('upgrade adds only what create puts in a fresh project', () => {
  let project: string;
  beforeEach(() => {
    project = realProject();
  });
  afterEach(() => {
    destroyRealProject(project);
  });

  it('every template path upgrade may add is in a project create just made', () => {
    const mayAdd = getUpgradeableFiles(TEMPLATE).filter((rel) => upgradeAddsWhenMissing(rel));
    // The walk still finds the template (not a vacuous pass).
    expect(mayAdd).toContain('Dockerfile');
    expect(mayAdd.filter((rel) => !existsSync(join(project, rel)))).toEqual([]);
  });

  it('every path create puts in a fresh project is one upgrade may add, so none goes missing for good', () => {
    // The other direction (review of #642): an update-only rule broader than
    // the workflows configure cicd installs would keep a file create copies
    // from every project that lost it, and the check above stays green.
    const shipped = new Set(getUpgradeableFiles(TEMPLATE));
    const created = filesUnder(project).filter((rel) => shipped.has(rel));
    expect(created).toContain('Dockerfile');
    expect(created.filter((rel) => !upgradeAddsWhenMissing(rel))).toEqual([]);
  });

  it('a project whose manifest says CI/CD is on gets back a build workflow it lost', () => {
    const configPath = join(project, '.vibecarbon.json');
    const config = JSON.parse(readFileSync(configPath, 'utf-8'));
    writeFileSync(configPath, `${JSON.stringify({ ...config, cicdEnabled: true }, null, 2)}\n`);
    const build = join(project, '.github/workflows/vibecarbon-build.yml');
    expect(existsSync(build)).toBe(false);
    assertSuccess(runCli('upgrade', ['-y'], { cwd: project, timeoutMs: 120_000 }));
    expect(readFileSync(build, 'utf-8')).toContain('deploy-branch:');
  });

  it('upgrade -y on a fresh project adds no file of its own', () => {
    const before = new Set(filesUnder(project));
    assertSuccess(runCli('upgrade', ['-y'], { cwd: project, timeoutMs: 120_000 }));
    const shipped = new Set(getUpgradeableFiles(TEMPLATE));
    const added = filesUnder(project).filter((rel) => !before.has(rel) && shipped.has(rel));
    expect(added).toEqual([]);
    expect(existsSync(join(project, 'cloud-init'))).toBe(false);
    expect(existsSync(join(project, '.github/workflows/vibecarbon-build.yml'))).toBe(false);
  });

  it('cloud-init/ copies an earlier upgrade left stay as they are, never deleted', () => {
    const rel = 'cloud-init/k3s/master-init.sh';
    const mine = '#!/bin/sh\n# kept by the user\n';
    mkdirSync(dirname(join(project, rel)), { recursive: true });
    writeFileSync(join(project, rel), mine);
    expect(getFilePolicy(rel)).toBe('never');
    assertSuccess(runCli('upgrade', ['-y', '-force'], { cwd: project, timeoutMs: 120_000 }));
    expect(readFileSync(join(project, rel), 'utf-8')).toBe(mine);
  });
});
