import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ciAvailable } from '../../../src/lib/ci-setup.js';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

/**
 * Census: the project config (`.vibecarbon.json` and the state file beside
 * it) is read through `lib/config.js`, never by hand-rolling a path.
 *
 * Written after `ciAvailable()` spent an unknown stretch of time reading
 * `join(cwd, 'vibecarbon.json')` — no leading dot. The file it looked for
 * never existed, so the function always returned `false`,
 * `resolveBuildMode()` could never return `'push'`, and the CI branch in
 * `deploy/prompts.js` was unreachable. Nothing failed: the push path silently
 * never ran, which is the worst shape a bug can take.
 *
 * A guard that only checked the spelling would miss the real lesson. The
 * defect class is a second implementation of "where does the config live",
 * so this bans the duplicate rather than policing its correctness.
 */

const SRC = join(REPO_ROOT, 'src');

/** `lib/config.js` owns the path (lib/project.js reads the manifest half through it). */
const CONFIG_OWNERS = [join('lib', 'config.js')];

/** A path build against the config filename, in either spelling. */
const HAND_ROLLED = /join\([^)]*['"]\.?vibecarbon\.json['"]\s*\)/;

/**
 * A path to the state file: its two parts joined, the whole path as one
 * string, or a longer path ending in it. (Inside a sentence, as in a message
 * that names `.vibecarbon/state.json`, it is a label.)
 */
const STATE_HAND_ROLLED =
  /['"]\.vibecarbon['"]\s*,\s*['"]state\.json['"]|(['"`])\.vibecarbon[/\\]state\.json\1|[/\\}]\.vibecarbon[/\\]state\.json/;

const handRolled = (line: string) => HAND_ROLLED.test(line) || STATE_HAND_ROLLED.test(line);

describe('project config is read through one accessor', () => {
  it('no module outside the owners builds a path to the config file', () => {
    const offenders = sourceFiles(SRC, { exts: ['.js'] })
      .map((file) => ({ rel: relative(SRC, file), src: readFileSync(file, 'utf-8') }))
      .filter(({ rel }) => !CONFIG_OWNERS.includes(rel))
      .filter(({ src }) =>
        src.split('\n').some((line) => !/^\s*(\/\/|\*)/.test(line) && handRolled(line)),
      )
      .map(({ rel }) => rel);

    expect(
      offenders,
      'These build their own path to the project config instead of calling ' +
        `loadProjectConfig()/updateProjectConfig() from lib/config.js:\n  ${offenders.join('\n  ')}\n` +
        'A second implementation of "where the config lives" is how ciAvailable() ' +
        'came to read an undotted filename and silently return false forever.',
    ).toEqual([]);
  });

  it('the owners really do reference the dotted filename (guards the matcher)', () => {
    // If the regex or the filename ever changes shape, this fails rather than
    // letting the sweep above pass over an empty search.
    expect(`join(cwd, '.vibecarbon.json')`).toMatch(HAND_ROLLED);
    expect(`join(dir, 'vibecarbon.json')`).toMatch(HAND_ROLLED);
    const owner = readFileSync(join(SRC, CONFIG_OWNERS[0]), 'utf-8');
    expect(owner).toContain("export const CONFIG_FILE = '.vibecarbon.json';");
    expect(owner).toMatch(/join\(cwd, CONFIG_FILE\)/);
    // The state file's path, in each shape a second implementation would take.
    expect(owner).toContain("export const STATE_FILE = join('.vibecarbon', 'state.json');");
    expect(handRolled(`join(cwd, '.vibecarbon', 'state.json')`)).toBe(true);
    expect(handRolled(`readFileSync('.vibecarbon/state.json')`)).toBe(true);
    expect(handRolled(['const p = `$', '{dir}/.vibecarbon/state.json`;'].join(''))).toBe(true);
    expect(handRolled(`p.log.info('the sizes are recorded in .vibecarbon/state.json');`)).toBe(
      false,
    );
  });

  it('ciAvailable reads the file that is actually written', () => {
    // The regression itself, pinned behaviorally rather than by spelling.
    // An undotted read returns false here no matter what the config says.
    const { writeFileSync } = require('node:fs') as typeof import('node:fs');
    const dir = createTempDir('vc-cfg-');

    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({ projectName: 'demo', cicdEnabled: true }),
    );
    expect(ciAvailable(dir)).toBe(true);

    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify({ projectName: 'demo' }));
    expect(ciAvailable(dir)).toBe(false);
  });
});
