/**
 * `configure cicd` ends by naming exactly the files it changed that are
 * still uncommitted, with the command that commits and pushes those, and
 * says nothing when there are none.
 *
 * Proof run 3 (2026-12-01): every run printed "Next: `git add
 * .github/workflows .nvmrc && git commit && git push`", the fully committed
 * ones too, and none named the other files the first run had changed:
 * docker-compose.prod.yml, the k8s/ files with the GitHub refs, and
 * .vibecarbon.json (cicdEnabled and the GitHub pair), which stayed
 * uncommitted to the end.
 */
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitScrubbedEnv } from '../../../_shared/git-env.js';
import {
  assertSuccess,
  destroyRealProject,
  type ExecStubs,
  installExecStubs,
  realProject,
  runCli,
} from '../../_harness/index.js';

const OWNER = 'acme';
// clack draws its gutter before a log's second line; the command is the rest of it.
const COMMAND_LINE = /^(?:│ +)?git add (.+) && git commit -m "chore: set up ci\/cd" && git push$/m;

describe('configure cicd: what this run left to commit', () => {
  let project: string;
  let stubs: ExecStubs;
  // gitScrubbedEnv: the pre-push hook runs this suite with GIT_DIR set, which
  // would point these git calls at the real repo (upgrade.test.ts says more).
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@test.invalid', ...args], {
      cwd: project,
      encoding: 'utf-8',
      env: gitScrubbedEnv({ isolateConfig: true }),
    });
  const commitAll = (message: string) => {
    git('add', '-A');
    if (git('status', '--porcelain').trim() !== '') {
      git('commit', '-m', message, '--no-verify', '--quiet');
    }
  };
  const configureCicd = () => {
    const r = runCli('configure', ['cicd'], { cwd: project, execStubs: stubs, timeoutMs: 60_000 });
    assertSuccess(r);
    return r.stdout;
  };

  beforeEach(() => {
    project = realProject();
    stubs = installExecStubs([
      { command: 'gh', matches: /^auth status/, respond: { exitCode: 0 } },
      {
        command: 'gh',
        matches: /^repo view/,
        respond: { stdout: JSON.stringify({ owner: { login: OWNER }, name: 'test-app' }) },
      },
    ]);
    commitAll('baseline');
  });
  afterEach(() => {
    stubs.teardown();
    destroyRealProject(project);
  });

  it('names exactly the files it changed, .vibecarbon.json among them, and the command ends its line', () => {
    const out = configureCicd();
    const changed = git('status', '--porcelain', '--untracked-files=all')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.slice(3));
    // The run changed the GitHub refs, installed the workflow and wrote its record.
    expect(changed).toEqual(
      expect.arrayContaining([
        'docker-compose.prod.yml',
        '.github/workflows/vibecarbon-build.yml',
        '.vibecarbon.json',
      ]),
    );
    const command = COMMAND_LINE.exec(out);
    expect(command, out).not.toBeNull();
    expect((command?.[1] ?? '').split(' ').sort()).toEqual([...changed].sort());
    expect(out).toContain('this run changed ');
    expect(out).toContain('not committed yet. commit and push them so your repo holds');
    expect(out).not.toContain('Next:');
  });

  it('a rerun with everything committed says nothing about committing', () => {
    configureCicd();
    commitAll('ci/cd');
    const out = configureCicd();
    expect(out).not.toMatch(COMMAND_LINE);
    expect(out).not.toContain('this run changed');
    expect(out).not.toContain('Next:');
    expect(git('status', '--porcelain')).toBe('');
  });

  it("a rerun that changes nothing names nothing: the files are the first run's to name", () => {
    configureCicd();
    const out = configureCicd();
    expect(out).not.toMatch(COMMAND_LINE);
    // Still uncommitted from the first run, which named them.
    expect(git('status', '--porcelain')).not.toBe('');
  });
});
