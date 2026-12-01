/**
 * What a command changed in the project and left uncommitted, said once at
 * its end with the command that commits it.
 *
 * Proof run 3 (2026-12-01): `configure cicd` printed "Next: `git add
 * .github/workflows .nvmrc && git commit && git push`" on every run, the
 * fully committed ones too, and never named the other files it had changed:
 * the image references in docker-compose.prod.yml and k8s/, and
 * .vibecarbon.json (cicdEnabled, the GitHub owner and repo, and the cicd
 * record once Flux has the cluster).
 *
 * So the command reads the files it may write before it starts
 * (snapshotFiles), and at its end names exactly those whose content changed
 * since and that git still shows as uncommitted (modified, or new and not
 * ignored). A file committed during the run (configure cicd's own k8s/
 * commit) is not named, and a run that changed nothing names nothing.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitSafeEnv } from './command.js';

/** A file's content, or null when it is not there. */
function contentOf(cwd, rel) {
  const path = join(cwd, rel);
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * The content of each file a command may write, before it writes any.
 *
 * @param {string} cwd - the project
 * @param {readonly string[]} paths - relative to the project
 * @returns {Map<string, string|null>}
 */
export function snapshotFiles(cwd, paths) {
  return new Map(paths.map((rel) => [rel, contentOf(cwd, rel)]));
}

/**
 * Does git show this path as uncommitted: changed against HEAD (staged or
 * not), or new and not ignored? A repo with no commit yet shows every file
 * as new. When git gives no answer, yes: the line then errs on naming it.
 *
 * @param {string} cwd
 * @param {string} rel
 * @returns {boolean}
 */
function isUncommitted(cwd, rel) {
  try {
    const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=all', '--', rel], {
      cwd,
      env: gitSafeEnv(),
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() !== '';
  } catch {
    return true;
  }
}

/**
 * The files snapshotted that this run changed and git still shows as
 * uncommitted, in the snapshot's order.
 *
 * @param {string} cwd
 * @param {Map<string, string|null>} snapshot - snapshotFiles's
 * @returns {string[]}
 */
export function uncommittedChanges(cwd, snapshot) {
  return [...snapshot]
    .filter(([rel, before]) => contentOf(cwd, rel) !== before)
    .map(([rel]) => rel)
    .filter((rel) => isUncommitted(cwd, rel));
}

/**
 * The line that names them and the command that commits and pushes exactly
 * those, on its own last line so it copies whole. Null when there are none:
 * nothing to say.
 *
 * @param {string[]} files - uncommittedChanges's
 * @param {string} message - the commit message the command uses
 * @returns {string|null}
 */
export function uncommittedChangesLine(files, message) {
  if (files.length === 0) return null;
  const one = files.length === 1;
  const named =
    files.length <= 2
      ? files.join(' and ')
      : `${files.slice(0, -1).join(', ')} and ${files.at(-1)}`;
  return (
    `this run changed ${named}, and ${one ? 'it is' : 'they are'} not committed yet. commit and ` +
    `push ${one ? 'it' : 'them'} so your repo holds what this run set up:\n` +
    `git add ${files.join(' ')} && git commit -m "${message}" && git push`
  );
}
