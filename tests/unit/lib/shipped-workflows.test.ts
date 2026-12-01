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
  isShippedWorkflow,
  SHIPPED_UNRECORDED_TESTS,
  SHIPPED_WORKFLOWS,
} from '../../../src/lib/shipped-workflows.js';
import { getFilePolicy } from '../../../src/lib/upgrade-policy.js';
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

// The template tests create copied before upgrade shipped them, so before it
// recorded their checksums. 37bce2b8 is the last template without that record.
const LAST_UNRECORDED = '37bce2b8';

describe('SHIPPED_UNRECORDED_TESTS', () => {
  it('lists only files upgrade ships, so a listed copy has a newer one to take', () => {
    for (const rel of Object.keys(SHIPPED_UNRECORDED_TESTS)) {
      expect(getFilePolicy(rel), rel).toBe('safe');
    }
  });

  it("recognizes the upgrade suite's copy of the last unrecorded version, without git", () => {
    const rel = 'tests/structural/security-invariants.test.ts';
    const fixture = readRepoFile(
      'tests',
      'integration',
      'cli',
      'upgrade',
      'fixtures',
      `security-invariants-${LAST_UNRECORDED}.test.ts.txt`,
    );
    expect(isShippedWorkflow(rel, fixture)).toBe(true);
    // Today's copy is recorded at create, so it is never listed.
    expect(isShippedWorkflow(rel, readRepoFile('carbon', rel))).toBe(false);
  });

  for (const rel of Object.keys(SHIPPED_UNRECORDED_TESTS)) {
    it.skipIf(shallow)(
      `${rel}: lists exactly the versions history holds up to ${LAST_UNRECORDED}`,
      () => {
        const log = git(
          'log',
          '--follow',
          '--format=commit %H',
          '--name-only',
          LAST_UNRECORDED,
          '--',
          `carbon/${rel}`,
        );
        const versions = new Set<string>();
        let sha = '';
        for (const line of log.split('\n')) {
          if (line.startsWith('commit ')) sha = line.slice('commit '.length);
          else if (line.trim()) versions.add(hashContent(git('show', `${sha}:${line.trim()}`)));
        }
        expect(versions.size).toBeGreaterThan(1);
        expect([...SHIPPED_UNRECORDED_TESTS[rel]].sort()).toEqual([...versions].sort());

        // The newest of them is recognized byte for byte, and only at its own path.
        const last = git('show', `${LAST_UNRECORDED}:carbon/${rel}`);
        expect(isShippedWorkflow(rel, last)).toBe(true);
        expect(isShippedWorkflow(rel, `${last}// mine\n`)).toBe(false);
        expect(isShippedWorkflow('tests/structural/db-access-census.test.ts', last)).toBe(false);
      },
    );
  }
});
