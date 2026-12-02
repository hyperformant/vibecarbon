#!/usr/bin/env node
/**
 * Pre-commit guard: a commit adds no em dash to this repo's user copy (the
 * CLI in src/, the template in carbon/, docs/, README.md). The house voice
 * reads it as machine-written. AGENTS.md says so; this holds it. Hyphens and
 * en dashes (a range like 1–3) are fine.
 *
 * Only the lines a commit adds or changes count, so the dashes already in the
 * tree never need a sweep: a line loses its dash when someone edits it.
 *
 * This repo only. It lives in scripts/ and git-hooks/, which `create` never
 * copies: a generated project writes its copy however it likes.
 *
 * Exit 1 on a finding, 0 otherwise.
 */
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const USER_COPY = ['src', 'carbon', 'docs', 'README.md'];
const DASH = /—/;

/**
 * The lines a `git diff --unified=0` adds that hold an em dash, as `path:line`.
 * @param {string} diff
 * @returns {string[]}
 */
export function findAddedEmDashes(diff) {
  const found = [];
  let path = null;
  let line = 0;
  let inHeader = false;
  for (const text of diff.split('\n')) {
    if (text.startsWith('diff --git ')) {
      inHeader = true;
      path = null;
    } else if (inHeader && text.startsWith('+++ ')) {
      path = text.startsWith('+++ b/') ? text.slice(6) : null;
    } else if (text.startsWith('@@')) {
      inHeader = false;
      line = Number(/^@@ -\S+ \+(\d+)/.exec(text)?.[1] ?? 0);
    } else if (!inHeader && path && text.startsWith('+')) {
      if (DASH.test(text)) found.push(`${path}:${line}`);
      line += 1;
    }
  }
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
      ...USER_COPY.map((path) => `:(top)${path}`),
    ],
    { encoding: 'utf-8', maxBuffer: 512 * 1024 * 1024 },
  );
  if (diff.status !== 0) {
    console.error(`could not read the staged diff to check for em dashes: ${diff.stderr.trim()}`);
    process.exit(1);
  }
  const found = findAddedEmDashes(diff.stdout);
  if (found.length === 0) return;
  console.error(
    [
      'commit stopped: an em dash in user copy, which this repo reads as machine-written.',
      ...found.map((at) => `  ${at}`),
      'rewrite each with a period, comma, colon or parentheses. lines you did not change are left alone.',
    ].join('\n'),
  );
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
