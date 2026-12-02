/**
 * The scratch project's config, read and written the way the CLI does it.
 *
 * The CLI keeps the project config in two files: `.vibecarbon.json` (config)
 * and `.vibecarbon/state.json` (environments and the rest of the state).
 * src/lib/config.js merges them on read and splits them on write. The
 * harness goes through the same two functions, so it sees what a command
 * sees, and a seed it writes lands in the file the CLI reads it from.
 *
 * No other file under tests/e2e or tests/loadtest builds a path to either
 * file (tests/unit/lib/project-config-access-census.test.ts): a hand-written
 * `environments` in `.vibecarbon.json` beside the state file's is a key in
 * both files, which every later command refuses.
 */
import {
  readProjectConfigFile,
  readStateFileBytes,
  updateProjectConfig,
} from '../../../src/lib/config.js';

/**
 * The merged project config, or null when there is no project file or it
 * cannot be read. Callers name the field they found missing; a read the CLI
 * refuses is printed here first, so the scenario log holds the cause.
 */
export function readProjectConfig<T = Record<string, unknown>>(projectDir: string): T | null {
  try {
    return readProjectConfigFile(projectDir) as T | null;
  } catch (err) {
    console.warn(
      `[e2e] could not read the project config in ${projectDir}: ${(err as Error).message}`,
    );
    return null;
  }
}

/** Change the project config under the CLI's own lock. Throws as updateProjectConfig does. */
export function writeProjectConfig<T = Record<string, unknown>>(
  projectDir: string,
  mutator: (config: T) => void,
): void {
  updateProjectConfig(mutator as (config: object) => void, projectDir);
}

/** The state file's bytes as they are on disk, or null when there is none. */
export function readStateFile(projectDir: string): Buffer | null {
  return readStateFileBytes(projectDir);
}
