import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateGitignore } from '../../../src/lib/project.js';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

/**
 * Runs `vibecarbon create` from a freshly packed tarball, not the checkout:
 * npm pack applies `files`, .npmignore and its own strips, and a package
 * whose first command failed once shipped past a green matrix.
 * Why: docs/decisions/2026-09-12-the-template-s-gitignore-ships-as-gitignore.md
 *
 * tarball-ships-template.test.ts catches the mechanism; this catches the
 * outcome. Dependencies come from a symlinked repo node_modules (the point is
 * the tarball's files), and -skip-lockfile keeps the project offline.
 */

let scratch: string;
let packageDir: string;

beforeAll(() => {
  scratch = createTempDir('vc-create-from-tarball-');
  const packDest = join(scratch, 'pack');
  mkdirSync(packDest);

  execFileSync('npm', ['pack', '--pack-destination', packDest], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  });
  const tgz = readdirSync(packDest).find((f) => f.endsWith('.tgz'));
  if (!tgz) throw new Error(`npm pack produced no .tgz in ${packDest}`);

  const extractDir = join(scratch, 'extract');
  mkdirSync(extractDir);
  execFileSync('tar', ['-xzf', join(packDest, tgz), '-C', extractDir]);
  packageDir = join(extractDir, 'package');
  if (!existsSync(join(packageDir, 'src', 'cli.js'))) {
    throw new Error(`extracted tarball has no src/cli.js under ${packageDir}`);
  }
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(packageDir, 'node_modules'), 'dir');
});

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

describe('vibecarbon create from the packed tarball', () => {
  it('scaffolds a project with a complete .gitignore', () => {
    const work = join(scratch, 'work');
    mkdirSync(work);
    const fakeHome = join(scratch, 'home');
    mkdirSync(fakeHome);

    const r = spawnSync(
      process.execPath,
      [
        join(packageDir, 'src', 'cli.js'),
        'create',
        'smoke',
        '-y',
        '-admin-email',
        'smoke@example.com',
        '-admin-password',
        'smokepass123',
        '-skip-lockfile',
      ],
      {
        cwd: work,
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: fakeHome,
          DO_NOT_TRACK: '1',
          NO_COLOR: '1',
          FORCE_COLOR: '0',
        },
        timeout: 180_000,
        maxBuffer: 32 * 1024 * 1024,
      },
    );

    expect(
      r.status,
      `create from the tarball exited ${r.status}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`,
    ).toBe(0);

    const project = join(work, 'smoke');
    expect(existsSync(join(project, 'package.json'))).toBe(true);
    expect(existsSync(join(project, '.git'))).toBe(true);
    expect(validateGitignore(join(project, '.gitignore'))).toEqual([]);
  });
});
