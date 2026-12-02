import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ciAvailable } from '../../../src/lib/ci-setup.js';
import { CONFIG_FILE_LITERAL } from '../../_shared/config-mutators.js';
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
 * quoted string, or a longer path ending in it. (Inside a sentence, as in a
 * message that names `.vibecarbon/state.json`, with or without the backticks
 * help text puts around a file name, it is a label.)
 */
const STATE_HAND_ROLLED =
  /['"]\.vibecarbon['"]\s*,\s*['"]state\.json['"]|(['"])\.vibecarbon[/\\]state\.json\1|[/\\}]\.vibecarbon[/\\]state\.json/;

const handRolled = (line: string) => HAND_ROLLED.test(line) || STATE_HAND_ROLLED.test(line);

/**
 * The e2e harness and the load test read and write a scratch project's config
 * through one helper, which calls lib/config.js. The harness seeds an
 * environment before every deploy: a hand-written `environments` in
 * `.vibecarbon.json` beside the one the deploy saved to the state file is a
 * key in both files, which the reader refuses, so a single direct write
 * fails a scenario at its second deploy.
 */
const HARNESS_ROOTS = [join('tests', 'e2e'), join('tests', 'loadtest')];
const HARNESS_OWNER = join('tests', 'e2e', 'utils', 'project-config.ts');

/** Where nothing names either file at all: a shell step or a script would read it by hand. */
const NO_MENTION_ROOTS = [join('.github', 'workflows'), 'scripts'];

const EITHER_FILE = /\.vibecarbon\.json|\.vibecarbon[/\\]state\.json/;
/** A file call or a shell tool on the same line as either file's name. */
const FILE_VERB =
  /\b(readFileSync|readFile|writeFileSync|writeFile|appendFileSync|existsSync|statSync|rmSync|unlinkSync|copyFileSync|cpSync|renameSync|execSync|execFileSync|spawnSync|spawn)\b|\b(cat|jq|sed|cp|mv|rm|tee)\s/;

const isCommentLine = (line: string) => /^\s*(\/\/|\*|\/\*|#)/.test(line);

/** A harness line that reaches either file without the helper. */
const reachesByHand = (line: string) =>
  handRolled(line) ||
  CONFIG_FILE_LITERAL.test(line) ||
  (EITHER_FILE.test(line) && FILE_VERB.test(line));

function lineOffenders(roots: string[], owner: string | null, bad: (line: string) => boolean) {
  return sourceFiles(
    roots.map((root) => join(REPO_ROOT, root)),
    { relativeTo: REPO_ROOT, skip: ['node_modules'] },
  )
    .filter((rel) => rel !== owner)
    .flatMap((rel) =>
      readFileSync(join(REPO_ROOT, rel), 'utf-8')
        .split('\n')
        .flatMap((line, i) =>
          !isCommentLine(line) && bad(line) ? [`${rel}:${i + 1}: ${line.trim()}`] : [],
        ),
    );
}

describe('the e2e harness reads and writes the project config through one helper', () => {
  it('no file under tests/e2e or tests/loadtest reaches either file by hand', () => {
    expect(
      lineOffenders(HARNESS_ROOTS, HARNESS_OWNER, reachesByHand),
      `Use readProjectConfig / writeProjectConfig from ${HARNESS_OWNER}.`,
    ).toEqual([]);
  });

  it('no workflow and no script names either file', () => {
    expect(
      lineOffenders(NO_MENTION_ROOTS, null, (line) => EITHER_FILE.test(line)),
      'A shell step that reads or edits the project config sees one of two files. ' +
        'Go through src/lib/config.js from a node script instead.',
    ).toEqual([]);
  });

  it('the helper is the real reader and writer, and the matcher sees each shape', () => {
    const helper = readFileSync(join(REPO_ROOT, HARNESS_OWNER), 'utf-8');
    expect(helper).toMatch(/readProjectConfigFile\(/);
    expect(helper).toMatch(/updateProjectConfig\(/);
    for (const line of [
      "const configPath = join(projectDir, '.vibecarbon.json');",
      "const p = resolve(dir, '.vibecarbon', 'state.json');",
      ['const p = `$', '{projectDir}/.vibecarbon.json`;'].join(''),
      "execSync('cat .vibecarbon.json', { cwd });",
      'run: jq .environments .vibecarbon/state.json',
    ]) {
      expect(reachesByHand(line), line).toBe(true);
    }
    expect(reachesByHand("fail('no promoted IP in .vibecarbon/state.json to compare');")).toBe(
      false,
    );
    expect(isCommentLine('  # reads .vibecarbon.json')).toBe(true);
  });
});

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
    expect(handRolled("'`.vibecarbon/state.json`. Power users who want scripted deploys',")).toBe(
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
