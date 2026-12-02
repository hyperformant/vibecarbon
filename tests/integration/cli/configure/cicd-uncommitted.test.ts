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
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { updateProjectConfig } from '../../../../src/lib/config.js';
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
  /** Each copy of the end-of-run line in `out`: the line, then its command. */
  const notes = (out: string) => ({
    lines: out.split('this run changed ').length - 1,
    commands: [...out.matchAll(new RegExp(COMMAND_LINE.source, 'gm'))].length,
  });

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

  /**
   * Every end after Stage 1 names what the run left, once: an outro, a
   * refusal's process.exit in configure.js, and the firewall gate's
   * process.exit in operator-ip-gate.js, which no call before it could
   * reach (review of #642: that end, and a cancelled token prompt, said
   * nothing, and a rerun changes nothing, so it never would).
   */
  describe('every end after Stage 1 says it exactly once', () => {
    const SERVER = { name: 'test-app-e1-master', ip: '203.0.113.7', role: 'primary' };
    // Through the writer: the record is state, which git ignores, so `reset`
    // leaves the one an earlier run saved, and a hand write would add a second.
    const withEnv = (name: string, record: Record<string, unknown>) => {
      updateProjectConfig((config: { environments?: Record<string, unknown> }) => {
        config.environments = { ...config.environments, [name]: record };
      }, project);
    };
    const reset = () => {
      git('checkout', '--', '.');
      git('clean', '-fdq');
    };
    const run = (env: string, extra: Record<string, string> = {}) =>
      runCli('configure', ['cicd', env], {
        cwd: project,
        execStubs: stubs,
        // No provider token from the developer's shell, unless the case sets one.
        env: { HETZNER_API_TOKEN: '', ALLOWED_SSH_IPS: '', ...extra },
        timeoutMs: 60_000,
      });
    const k8s = {
      deployMode: 'kubernetes',
      provider: 'hetzner',
      region: 'nbg1',
      domain: 'e1.example.com',
      status: 'deployed',
      servers: [SERVER],
    };

    it('an outro (compose: nothing for flux to do), a refusal and the firewall gate', () => {
      withEnv('c1', { ...k8s, deployMode: 'compose', domain: 'c1.example.com' });
      const outro = run('c1');
      assertSuccess(outro);
      expect(notes(outro.stdout)).toEqual({ lines: 1, commands: 1 });
      reset();

      // k8s with no kubeconfig on this machine: configure.js refuses and exits 1.
      withEnv('e1', k8s);
      const refused = run('e1');
      expect(refused.exitCode).toBe(1);
      expect(refused.stdout + refused.stderr).toContain('no kubeconfig for e1 is on this machine');
      expect(notes(refused.stdout)).toEqual({ lines: 1, commands: 1 });
      reset();

      // The kubeconfig is here, so the run reaches the firewall gate, which
      // has a token but no address it may let in (CI trusts only a saved
      // list), and exits 1 from inside operator-ip-gate.js.
      mkdirSync(join(project, '.vibecarbon'), { recursive: true });
      writeFileSync(join(project, '.vibecarbon', 'kubeconfig-e1'), 'apiVersion: v1\n', {
        mode: 0o600,
      });
      const gated = run('e1', { HETZNER_API_TOKEN: 'not-a-real-token', CI: 'true' });
      expect(gated.exitCode).toBe(1);
      expect(gated.stdout + gated.stderr).toContain('Operator-IP check failed');
      expect(notes(gated.stdout)).toEqual({ lines: 1, commands: 1 });
    });
  });
});
