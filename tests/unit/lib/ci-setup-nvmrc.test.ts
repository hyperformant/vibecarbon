/**
 * Behavioral coverage for the CI file installers in src/lib/ci-setup.js.
 *
 * Regression target: `installWorkflowFile()` ensures `.nvmrc` (the shipped
 * workflow resolves its Node version from it via `node-version-file`, and
 * setup-node hard-fails on a missing path) but returns false when the WORKFLOW
 * already existed. `ensureCIImageReady()` gated its commit+push on that return
 * value, so for a project scaffolded before `.nvmrc` shipped the file was
 * written to disk and then never staged — an unrequested, untracked mutation
 * of the operator's working tree, in a module that explicitly stages only its
 * own files. The next `vibecarbon upgrade` would then swap in the
 * node-version-file workflow and CI would die at setup-node on a path that was
 * never committed.
 *
 * `installCiFiles()` reports both writes; callers that auto-commit gate on
 * `needsCommit`. These tests drive the real filesystem rather than mocking
 * `node:fs` / `node:child_process`: mocking node: builtins is flaky under the
 * parallel unit run.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error — JS module without types
import {
  installCiFiles,
  installNodeVersionFile,
  installWorkflowFile,
} from '../../../src/lib/ci-setup.js';
import { readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const WORKFLOW_REL = '.github/workflows/vibecarbon-build.yml';
const NVMRC_REL = '.nvmrc';
/** What the CLI ships — the generated project's .nvmrc must match it byte for byte. */
const TEMPLATE_NVMRC = readRepoFile('carbon', '.nvmrc');

describe('ci-setup: .nvmrc install + commit gating', () => {
  let project: string;

  beforeEach(() => {
    project = createTempDir('vc-ci-setup-');
  });

  /** Simulate a project that already has the build workflow committed. */
  function writeExistingWorkflow() {
    const target = join(project, WORKFLOW_REL);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'name: Build & Push\n# pre-existing\n');
  }

  describe('installNodeVersionFile', () => {
    it('writes the shipped .nvmrc when absent', () => {
      expect(installNodeVersionFile(project)).toBe(true);
      expect(readFileSync(join(project, NVMRC_REL), 'utf-8')).toBe(TEMPLATE_NVMRC);
    });

    it('is idempotent and never clobbers an existing file', () => {
      writeFileSync(join(project, NVMRC_REL), '18\n');
      expect(installNodeVersionFile(project)).toBe(false);
      // A project deliberately on another line keeps it — this installer only
      // fills a gap, it is not an upgrade path.
      expect(readFileSync(join(project, NVMRC_REL), 'utf-8')).toBe('18\n');
    });
  });

  describe('installWorkflowFile keeps reporting on the WORKFLOW only', () => {
    // configure.js → CI/CD reports "Build workflow installed" from this return
    // value and then tells the operator to stage both files by hand, so this
    // signal must stay about the workflow specifically.
    it('returns false when the workflow already exists, even though .nvmrc was written', () => {
      writeExistingWorkflow();
      expect(installWorkflowFile(project)).toBe(false);
      expect(existsSync(join(project, NVMRC_REL))).toBe(true);
    });

    it('returns true on a fresh project and writes both files', () => {
      expect(installWorkflowFile(project)).toBe(true);
      expect(existsSync(join(project, WORKFLOW_REL))).toBe(true);
      expect(existsSync(join(project, NVMRC_REL))).toBe(true);
    });
  });

  describe('installCiFiles reports every write', () => {
    it('THE REGRESSION: workflow present, .nvmrc missing -> needsCommit', () => {
      writeExistingWorkflow();
      const result = installCiFiles(project);
      expect(result.workflow).toBe(false);
      expect(result.nodeVersion).toBe(true);
      // The whole point: gating on `workflow` here left the file untracked.
      expect(result.needsCommit).toBe(true);
      expect(readFileSync(join(project, NVMRC_REL), 'utf-8')).toBe(TEMPLATE_NVMRC);
    });

    it('fresh project -> both written, needsCommit', () => {
      expect(installCiFiles(project)).toEqual({
        workflow: true,
        nodeVersion: true,
        needsCommit: true,
      });
    });

    it('everything already present -> nothing written, no commit', () => {
      writeExistingWorkflow();
      writeFileSync(join(project, NVMRC_REL), TEMPLATE_NVMRC);
      expect(installCiFiles(project)).toEqual({
        workflow: false,
        nodeVersion: false,
        needsCommit: false,
      });
    });

    it('is idempotent — a second call reports no work', () => {
      installCiFiles(project);
      expect(installCiFiles(project).needsCommit).toBe(false);
    });
  });
});
