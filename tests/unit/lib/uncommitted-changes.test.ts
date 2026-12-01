/**
 * uncommitted-changes.js: the files a command changed and left uncommitted,
 * read from a real git repo, and the line that names them (proof run 3:
 * configure cicd's "Next:" line on every run, naming two of its files).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  snapshotFiles,
  uncommittedChanges,
  uncommittedChangesLine,
} from '../../../src/lib/uncommitted-changes.js';
import { gitScrubbedEnv } from '../../_shared/git-env.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const FILES = ['a.yml', 'k8s/b.yaml', '.vibecarbon.json', 'new/workflow.yml', 'same.txt'];

describe('uncommittedChanges', () => {
  let dir: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@test.invalid', ...args], {
      cwd: dir,
      encoding: 'utf-8',
      env: gitScrubbedEnv({ isolateConfig: true }),
    });
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };

  beforeEach(() => {
    dir = createTempDir('vc-uncommitted-');
    git('init', '--quiet');
    for (const rel of ['a.yml', 'k8s/b.yaml', '.vibecarbon.json', 'same.txt']) write(rel, 'v1\n');
    git('add', '-A');
    git('commit', '-m', 'base', '--quiet');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('names the files the run changed or made, never one it rewrote unchanged', () => {
    const snapshot = snapshotFiles(dir, FILES);
    write('a.yml', 'v2\n');
    write('.vibecarbon.json', '{"cicdEnabled":true}\n');
    write('new/workflow.yml', 'on: push\n');
    write('same.txt', 'v1\n');
    expect(uncommittedChanges(dir, snapshot)).toEqual([
      'a.yml',
      '.vibecarbon.json',
      'new/workflow.yml',
    ]);
  });

  it('leaves out a file the run changed and then committed (configure cicd commits k8s/)', () => {
    const snapshot = snapshotFiles(dir, FILES);
    write('a.yml', 'v2\n');
    write('k8s/b.yaml', 'v2\n');
    git('add', 'k8s/');
    git('commit', '-m', 'k8s', '--quiet');
    expect(uncommittedChanges(dir, snapshot)).toEqual(['a.yml']);
  });

  it('leaves out a file that was already uncommitted and the run did not change', () => {
    write('a.yml', 'mine\n');
    const snapshot = snapshotFiles(dir, FILES);
    expect(uncommittedChanges(dir, snapshot)).toEqual([]);
  });

  it('a run that changed nothing, or committed all of it, names nothing', () => {
    const snapshot = snapshotFiles(dir, FILES);
    expect(uncommittedChanges(dir, snapshot)).toEqual([]);
    write('a.yml', 'v2\n');
    git('commit', '-am', 'all', '--quiet');
    expect(uncommittedChanges(dir, snapshot)).toEqual([]);
  });
});

describe('uncommittedChangesLine', () => {
  it('nothing to commit: no line at all', () => {
    expect(uncommittedChangesLine([], 'chore: set up ci/cd')).toBeNull();
  });

  it('names the files, says why, and ends with the command that commits exactly those', () => {
    const line = uncommittedChangesLine(
      ['docker-compose.prod.yml', '.github/workflows/vibecarbon-build.yml', '.vibecarbon.json'],
      'chore: set up ci/cd',
    );
    expect(line).toBe(
      'this run changed docker-compose.prod.yml, .github/workflows/vibecarbon-build.yml and ' +
        '.vibecarbon.json, and they are not committed yet. commit and push them so your repo ' +
        'holds what this run set up:\n' +
        'git add docker-compose.prod.yml .github/workflows/vibecarbon-build.yml .vibecarbon.json ' +
        '&& git commit -m "chore: set up ci/cd" && git push',
    );
    expect(line).not.toMatch(/[–—]/);
  });

  it('one file is said in the singular', () => {
    expect(uncommittedChangesLine(['.vibecarbon.json'], 'm')).toBe(
      'this run changed .vibecarbon.json, and it is not committed yet. commit and push it so ' +
        'your repo holds what this run set up:\ngit add .vibecarbon.json && git commit -m "m" && ' +
        'git push',
    );
  });
});
