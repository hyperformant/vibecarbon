/**
 * detectPackageManager (src/lib/project.js) names the tool that runs every
 * dev script of an existing project. A project holding lock files of two
 * package managers uses the one git tracks: the other is what a stray
 * `pnpm <script>` or `npm install` left behind. Following the stray one made
 * `carbon8 down` run `pnpm dev:stop` in an npm project.
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { gitSafeEnv } from '../../../src/lib/command.js';
import { detectPackageManager } from '../../../src/lib/project.js';
import { createTempDir } from '../../_shared/temp-dir.js';

let dir: string;
beforeEach(() => {
  dir = createTempDir('vc-project-pm-');
});

const touch = (...files: string[]) => {
  for (const file of files) writeFileSync(join(dir, file), '');
};

const git = (...args: string[]) => {
  const r = spawnSync('git', args, { cwd: dir, env: gitSafeEnv(), encoding: 'utf-8' });
  expect(r.status, r.stderr).toBe(0);
};

describe('one lock file', () => {
  it.each([
    ['pnpm-lock.yaml', 'pnpm'],
    ['bun.lock', 'bun'],
    ['bun.lockb', 'bun'],
    ['package-lock.json', 'npm'],
  ])('%s means %s', (lockfile, pm) => {
    touch(lockfile);
    expect(detectPackageManager(dir)).toBe(pm);
  });
});

describe('no lock file', () => {
  it('reads the packageManager field', () => {
    writeFileSync(join(dir, 'package.json'), '{"packageManager":"bun@1.2.0"}');
    expect(detectPackageManager(dir)).toBe('bun');
  });

  it('falls back to npm', () => {
    expect(detectPackageManager(dir)).toBe('npm');
  });
});

describe('lock files of two package managers', () => {
  it('npm project, stray pnpm-lock.yaml: the tracked package-lock.json wins', () => {
    touch('package-lock.json', 'pnpm-lock.yaml');
    git('init', '-q');
    git('add', 'package-lock.json');
    expect(detectPackageManager(dir)).toBe('npm');
  });

  it('pnpm project, stray package-lock.json: the tracked pnpm-lock.yaml wins', () => {
    touch('package-lock.json', 'pnpm-lock.yaml');
    git('init', '-q');
    git('add', 'pnpm-lock.yaml');
    expect(detectPackageManager(dir)).toBe('pnpm');
  });

  it('bun project, stray pnpm-lock.yaml: the tracked bun.lock wins', () => {
    touch('bun.lock', 'pnpm-lock.yaml');
    git('init', '-q');
    git('add', 'bun.lock');
    expect(detectPackageManager(dir)).toBe('bun');
  });

  // No single answer from git: probe order decides, as it did before.
  it.each([
    ['outside a git tree', () => {}],
    ['with neither tracked', () => git('init', '-q')],
    [
      'with both tracked',
      () => {
        git('init', '-q');
        git('add', 'package-lock.json', 'pnpm-lock.yaml');
      },
    ],
  ])('%s, probe order decides (pnpm first)', (_name, arrange) => {
    touch('package-lock.json', 'pnpm-lock.yaml');
    arrange();
    expect(detectPackageManager(dir)).toBe('pnpm');
  });
});
