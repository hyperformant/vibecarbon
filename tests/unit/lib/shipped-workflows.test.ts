/**
 * The CI workflows `configure cicd` ever installed (src/lib/shipped-workflows.js).
 * configure copied them as they were and, until it recorded their checksums,
 * left no record of them, so upgrade tells the CLI's own copy from the
 * user's only by its bytes: a copy in this list is the CLI's to replace,
 * anything else is offered for review. The list only grows: each template change adds the
 * new version's hash, and every version git history holds stays listed.
 */
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { hashContent } from '../../../src/lib/checksum.js';
import { CICD_WORKFLOW_FILES } from '../../../src/lib/ci-setup.js';
import { gitSafeEnv } from '../../../src/lib/command.js';
import {
  isRetiredWorkflow,
  isShippedWorkflow,
  RETIRED_WORKFLOWS,
  SHIPPED_WORKFLOWS,
} from '../../../src/lib/shipped-workflows.js';
import { REPO_ROOT, readRepoFile } from '../../_shared/source-files.js';

const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: REPO_ROOT, env: gitSafeEnv(), encoding: 'utf-8' });

const shallow = (() => {
  try {
    return git('rev-parse', '--is-shallow-repository').trim() !== 'false';
  } catch {
    return true;
  }
})();

describe('SHIPPED_WORKFLOWS', () => {
  it('has exactly the workflows configure installs', () => {
    expect(Object.keys(SHIPPED_WORKFLOWS).sort()).toEqual([...CICD_WORKFLOW_FILES].sort());
  });

  for (const rel of CICD_WORKFLOW_FILES) {
    it(`${rel}: lists the copy this CLI ships`, () => {
      const hash = hashContent(readRepoFile('carbon', rel));
      expect(
        SHIPPED_WORKFLOWS[rel],
        `carbon/${rel} changed: add '${hash}' to SHIPPED_WORKFLOWS['${rel}'] in src/lib/shipped-workflows.js`,
      ).toContain(hash);
    });

    // A shallow clone (CI's checkout) has one version; a full one has them all.
    it.skipIf(shallow)(`${rel}: lists every version git history holds`, () => {
      // `commit <sha>` then the path it had there (--follow crosses renames).
      const log = git(
        'log',
        '--follow',
        '--format=commit %H',
        '--name-only',
        '--',
        `carbon/${rel}`,
      );
      const versions: Array<[string, string]> = [];
      let sha = '';
      for (const line of log.split('\n')) {
        if (line.startsWith('commit ')) sha = line.slice('commit '.length);
        else if (line.trim()) versions.push([sha, line.trim()]);
      }
      expect(versions.length).toBeGreaterThan(1);
      for (const [sha, path] of versions) {
        let text: string;
        try {
          text = git('show', `${sha}:${path}`);
        } catch {
          continue; // the commit that deleted it
        }
        expect(SHIPPED_WORKFLOWS[rel], `${rel} at ${sha.slice(0, 8)}`).toContain(hashContent(text));
      }
    });
  }

  it('isShippedWorkflow: byte for byte only, and only for its own path', () => {
    const rel = '.github/workflows/vibecarbon-build.yml';
    const text = readRepoFile('carbon', rel);
    expect(isShippedWorkflow(rel, text)).toBe(true);
    expect(isShippedWorkflow(rel, `${text}\n`)).toBe(false);
    // The retired deploy workflow is listed no more: upgrade has no copy to replace one with.
    expect(isShippedWorkflow('.github/workflows/deploy.yml', text)).toBe(false);
    expect(isShippedWorkflow('k8s/base/kustomization.yaml', text)).toBe(false);
  });
});

describe('RETIRED_WORKFLOWS', () => {
  const DEPLOY = '.github/workflows/deploy.yml';
  /** The deploy.yml v0.54.1 installed, the last release that shipped one. */
  const V0541 = readRepoFile('tests/fixtures/deploy-workflow-v0.54.1.yml');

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
