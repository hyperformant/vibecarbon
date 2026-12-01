/**
 * The workflows `configure cicd` once installed and the template no longer
 * ships (RETIRED_WORKFLOWS in src/lib/shipped-workflows.js): the push-model
 * deploy.yml. Upgrade removes a copy that is byte for byte one a release
 * installed, and configure cicd does not count one as a reader of the copies
 * it removes from GitHub. A Windows checkout with core.autocrlf writes the
 * same file with CRLF line endings, and that is the same copy. The list is
 * frozen to what git history holds.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hashContent } from '../../../src/lib/checksum.js';
import { CICD_WORKFLOW_FILES } from '../../../src/lib/ci-setup.js';
import { gitSafeEnv } from '../../../src/lib/command.js';
import {
  isRetiredWorkflow,
  isShippedWorkflow,
  RETIRED_WORKFLOWS,
} from '../../../src/lib/shipped-workflows.js';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';

/** git in the repo, its stderr kept off the test output (a path a commit lacks says so there). */
const git = (...args: string[]) =>
  execFileSync('git', args, {
    cwd: REPO_ROOT,
    env: gitSafeEnv(),
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });

const shallow = (() => {
  try {
    return git('rev-parse', '--is-shallow-repository').trim() !== 'false';
  } catch {
    return true;
  }
})();

const DEPLOY = '.github/workflows/deploy.yml';
/** The deploy.yml v0.54.1 installed, the last release that shipped one. */
const V0541 = readRepoFile('tests/fixtures/deploy-workflow-v0.54.1.yml');

describe('RETIRED_WORKFLOWS', () => {
  it('its comment names this file as its check, and every unit test shipped-workflows.js names is there', () => {
    const src = readRepoFile('src/lib/shipped-workflows.js');
    const comment = src.slice(0, src.indexOf('export const RETIRED_WORKFLOWS'));
    const own = comment.slice(comment.lastIndexOf('/**'));
    expect(own).toMatch(/tests\/unit\/lib\/retired-workflows\.test\.ts checks/);
    // tests/structural/ is a generated project's own suite, not this repo's.
    const named = [...src.matchAll(/\btests\/unit\/[\w./-]+\.test\.ts\b/g)].map((m) => m[0]);
    expect(named.length).toBeGreaterThan(1);
    for (const path of named) expect(existsSync(join(REPO_ROOT, path)), path).toBe(true);
  });

  it('is the retired deploy workflow only, and none the template still ships', () => {
    expect(Object.keys(RETIRED_WORKFLOWS)).toEqual([DEPLOY]);
    for (const rel of Object.keys(RETIRED_WORKFLOWS)) {
      expect(CICD_WORKFLOW_FILES).not.toContain(rel);
    }
  });

  it("lists v0.54.1's copy, byte for byte only, and only for its own path", () => {
    expect(isRetiredWorkflow(DEPLOY, V0541)).toBe(true);
    expect(isRetiredWorkflow(DEPLOY, `${V0541}# ours now\n`)).toBe(false);
    expect(isRetiredWorkflow('.github/workflows/other.yml', V0541)).toBe(false);
    expect(isShippedWorkflow(DEPLOY, V0541)).toBe(false);
  });

  it('a copy with CRLF line endings is the same copy; a change under them is not', () => {
    const crlf = V0541.replace(/\n/g, '\r\n');
    expect(isRetiredWorkflow(DEPLOY, crlf)).toBe(true);
    expect(isRetiredWorkflow(DEPLOY, `${crlf}# ours now\r\n`)).toBe(false);
  });

  it.skipIf(shallow)('lists every version git history holds, to the commit that deleted it', () => {
    const shas = git('log', '--format=%H', '--', `carbon/${DEPLOY}`).split('\n').filter(Boolean);
    let versions = 0;
    for (const sha of shas) {
      let text: string;
      try {
        text = git('show', `${sha}:carbon/${DEPLOY}`);
      } catch {
        continue; // the commit that deleted it
      }
      versions += 1;
      expect(RETIRED_WORKFLOWS[DEPLOY], `${DEPLOY} at ${sha.slice(0, 8)}`).toContain(
        hashContent(text),
      );
    }
    expect(versions).toBe(RETIRED_WORKFLOWS[DEPLOY].size);
  });
});
