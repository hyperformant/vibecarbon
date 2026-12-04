/**
 * The directory each Pulumi workspace this process opens runs in, removed
 * when the process exits.
 *
 * Without a workDir the Automation SDK makes an `automation-*` temp dir per
 * workspace and never removes it (about 2,000 in /tmp by 2026-11-11). No later
 * process reuses one, but this process's Stack runs every later command in it
 * and a caller may hold it, so temp-dir.js's exit sweep owns it, not each
 * command (tests/unit/lib/temp-dir-census.test.ts). Only a SIGKILL leaves it.
 */

import { makeTempDir, removeTempDir } from '../temp-dir.js';

/** The directories makeWorkspaceDir made and removeWorkspaceDirs has not removed. */
const workspaceDirs = new Set();

/**
 * A new, empty, private (0700) directory for one workspace, removed at
 * process exit.
 * @returns {string}
 */
export function makeWorkspaceDir() {
  const dir = makeTempDir('vibecarbon-pulumi-');
  workspaceDirs.add(dir);
  return dir;
}

/**
 * Remove every directory makeWorkspaceDir made, ahead of the exit sweep. The
 * test setup calls it after each test file, before the temp-dir census
 * looks: the worker's exit comes only after. One that cannot be removed
 * stays on the exit sweep, which tries it again and names it.
 */
export function removeWorkspaceDirs() {
  for (const dir of workspaceDirs) removeTempDir(dir);
  workspaceDirs.clear();
}

/** The directories made and not yet removed, for tests. */
export function __workspaceDirsForTests() {
  return [...workspaceDirs];
}
