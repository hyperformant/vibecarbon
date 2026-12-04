#!/usr/bin/env node
/**
 * Pre-commit guard: a commit adds no comment longer than MAX_LINES lines of
 * prose. A comment states the current rule and why; the incident, run ids and
 * dates behind it go in the PR message, where git keeps them (AGENTS.md).
 * Only added lines count, so long comments already in the tree pass until
 * someone grows them. JSDoc tags (`@param` onward) are not prose.
 *
 * Exit 1 on a finding, 0 otherwise.
 */
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const MAX_LINES = 12;
export const SCOPE = ['src', 'carbon', 'tests', 'scripts', 'git-hooks', '.github'];

const SLASH = /\.(c|m)?[jt]sx?$/;
const HASH = /(\.(sh|ya?ml)|(^|\/)Dockerfile[^/]*|(^|\/)git-hooks\/[^/.]+)$/;
const DIRECTIVE = /(eslint-|biome-ignore|@ts-|istanbul|c8 )/;
// A decision pointer is a link, not prose.
const POINTER = /^(Why: |and )docs\/decisions\//;

/** The comment syntax of `path`: a regex for a comment line, or null to skip the file. */
function commentLine(path) {
  if (SLASH.test(path)) return /^\s*(\/\/|\/\*|\*)/;
  if (HASH.test(path)) return /^\s*#(?!!)/;
  return null;
}

/** Whether a comment line counts as prose (not a tag, fence or directive). */
function isProse(text) {
  const body = text.replace(/^\s*(\/\/+|\/\*+|\*\/|\*|#+)\s?/, '').replace(/\*\/\s*$/, '').trim();
  return body !== '' && !DIRECTIVE.test(body) && !POINTER.test(body);
}

/**
 * The runs of consecutive added comment lines in a `git diff --unified=0`
 * that hold more than MAX_LINES lines of prose, as `path:firstLine (N lines)`.
 * @param {string} diff
 * @returns {string[]}
 */
export function findLongAddedComments(diff) {
  const found = [];
  let path = null;
  let isComment = null;
  let inHeader = false;
  let line = 0;
  let run = null;
  const close = () => {
    if (run && run.prose > MAX_LINES) found.push(`${run.path}:${run.start} (${run.prose} lines)`);
    run = null;
  };
  for (const text of diff.split('\n')) {
    if (text.startsWith('diff --git ')) {
      close();
      inHeader = true;
      path = null;
    } else if (inHeader && text.startsWith('+++ ')) {
      path = text.startsWith('+++ b/') ? text.slice(6) : null;
      isComment = path && commentLine(path);
    } else if (text.startsWith('@@')) {
      close();
      inHeader = false;
      line = Number(/^@@ -\S+ \+(\d+)/.exec(text)?.[1] ?? 0);
    } else if (!inHeader && isComment && text.startsWith('+')) {
      const added = text.slice(1);
      if (isComment.test(added)) {
        run ??= { path, start: line, prose: 0, tags: false };
        if (/^\s*\/\*\*/.test(added)) run.tags = false;
        if (/^\s*\*?\s*@\w/.test(added.replace(/^\s*\/\*\*/, ''))) run.tags = true;
        if (!run.tags && isProse(added)) run.prose += 1;
      } else {
        close();
      }
      line += 1;
    }
  }
  close();
  return found;
}

function main() {
  const diff = spawnSync(
    'git',
    [
      'diff',
      '--cached',
      '--no-color',
      '--no-ext-diff',
      '--unified=0',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--diff-filter=ACMR',
      '--',
      ...SCOPE.map((path) => `:(top)${path}`),
      ':(top,exclude)tests/fixtures',
    ],
    { encoding: 'utf-8', maxBuffer: 512 * 1024 * 1024 },
  );
  if (diff.status !== 0) {
    console.error(`could not read the staged diff to check comment length: ${diff.stderr.trim()}`);
    process.exit(1);
  }
  const found = findLongAddedComments(diff.stdout);
  if (found.length === 0) return;
  console.error(
    [
      `commit stopped: a comment over ${MAX_LINES} lines. keep the current rule and why; the story behind it goes in the PR message.`,
      ...found.map((at) => `  ${at}`),
      'an explanation that truly needs the room belongs in docs/internals.md, with a one-line pointer here.',
    ].join('\n'),
  );
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
