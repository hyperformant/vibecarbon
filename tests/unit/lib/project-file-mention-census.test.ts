import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

/**
 * Census: a message names the file that holds what it talks about.
 *
 * The project file is two files. An environment's record, the operator
 * addresses and the retired key ids are in `.carbon8/state.json`; the
 * project's own settings are in `.carbon8.json`. A line that tells someone
 * their environment "stays in .carbon8.json", or to add a field to its
 * entry there, sends them to a file that no longer holds it.
 *
 * So `.carbon8.json` may be named, outside comments, only by the modules
 * listed here, each for a key the committed file does hold. Any other module
 * that names it is talking about state, or needs a row and a reason.
 *
 * Two of the listed modules, destroy.js and configure.js, hold both kinds of
 * sentence, so the list alone cannot tell a new wrong one from a right one
 * there. Their rows carry the number of lines that name the file: a new
 * mention fails until someone has read it and counted it in.
 */

const SRC = join(REPO_ROOT, 'src');
const CONFIG_NAME = /\.carbon8\.json/;
const isComment = (line: string) => /^\s*(\/\/|\*|\/\*)/.test(line);

/** The lines of one module that name the committed file outside a comment. */
const mentions = (text: string) =>
  text.split('\n').filter((line) => !isComment(line) && CONFIG_NAME.test(line));

const MAY_NAME_CONFIG: Record<string, { why: string; lines?: number }> = {
  [join('lib', 'config.js')]: {
    why: 'owns both paths, and its own errors say which file to fix',
  },
  [join('lib', 'state-copy.js')]: {
    why: '`stateStore`, where the state copy lives, is a committed key; its other lines name the state file',
    lines: 1,
  },
  [join('lib', 'state-passphrase.js')]: {
    why: 'the passphrase fingerprint (`stateEncryption`) is committed so a team shares it',
  },
  [join('lib', 'iac', 'state-error.js')]: {
    why: 'tells a teammate to pull the committed fingerprint',
  },
  [join('lib', 'deploy', 'orchestrator.js')]: {
    why: 'tells the operator to commit `stateStore`, a config key the first deploy adds; its environment lines name the state file',
    lines: 1,
  },
  'remove.js': {
    why: 'the installed add-ons (`services`) are a committed config key',
    lines: 1,
  },
  [join('lib', 'deploy', 'delta.js')]: {
    why: 'classifies a changed repo path as the config file, never opens it',
  },
  'upgrade.js': {
    why: 'its dry run says the fingerprint would be recorded in the committed file',
  },
  'configure.js': {
    why: '`projectName` and `cicdEnabled` are config keys; its environment lines name the state file',
    lines: 3,
  },
  'destroy.js': {
    why: 'the `stateEncryption` hints are about the committed file; its environment lines name the state file',
    lines: 11,
  },
};

const sources = sourceFiles(SRC, { exts: ['.js'] }).map((file) => ({
  rel: relative(SRC, file),
  text: readFileSync(file, 'utf-8'),
}));

describe('a message names the file that holds what it talks about', () => {
  it('only the listed modules name .carbon8.json outside a comment', () => {
    const offenders = sources
      .filter(({ rel }) => !(rel in MAY_NAME_CONFIG))
      .flatMap(({ rel, text }) => mentions(text).map((line) => `${rel}: ${line.trim()}`));
    expect(
      offenders,
      'An environment record, operatorCidrs and retiredAppKeys are in .carbon8/state.json: ' +
        'name that file. For a sentence about a config key, add the module to MAY_NAME_CONFIG ' +
        'with the reason.',
    ).toEqual([]);
  });

  it('every row still names the file, and has a reason', () => {
    for (const [rel, { why }] of Object.entries(MAY_NAME_CONFIG)) {
      expect(why.length, rel).toBeGreaterThan(20);
      const src = sources.find((s) => s.rel === rel);
      expect(
        src && mentions(src.text).length > 0,
        `${rel} no longer names .carbon8.json: drop its row`,
      ).toBe(true);
    }
  });

  it('a module that holds both kinds names the committed file on a counted number of lines', () => {
    for (const [rel, { lines }] of Object.entries(MAY_NAME_CONFIG)) {
      if (lines === undefined) continue;
      const found = mentions(sources.find((s) => s.rel === rel)?.text ?? '');
      expect(
        found.length,
        `${rel} names .carbon8.json on these lines. Each must be about a config key ` +
          `(an environment's record is in .carbon8/state.json); then update the count:\n` +
          found.map((line) => `  ${line.trim()}`).join('\n'),
      ).toBe(lines);
    }
  });

  it('the matcher sees a message and skips a comment', () => {
    expect(mentions("p.log.error('not found in .carbon8.json');")).toHaveLength(1);
    expect(mentions(['const m = `the entry in .carbon8.json`', ';'].join(''))).toHaveLength(1);
    expect(mentions('  // read from .carbon8.json under its lock')).toEqual([]);
    expect(mentions(' * @param {object} config - .carbon8.json, merged')).toEqual([]);
    expect(mentions("p.log.info('recorded in .carbon8/state.json');")).toEqual([]);
  });
});
