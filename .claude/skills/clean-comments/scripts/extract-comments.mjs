#!/usr/bin/env node
/**
 * Lists every comment in the repo's tracked source files as one JSON object
 * per line: { id, file, start, end, lines, trailing, protected, text }.
 *
 * JS/TS (js, mjs, cjs, ts, tsx, jsx) comments come from the oxc parser,
 * so `//` inside strings, regexes and template literals is never a comment.
 * Adjacent `//` lines with nothing between them form one block. Shell, YAML,
 * Dockerfile, TOML and proto use full-line `#` (or `//` for proto) comments;
 * SQL uses full-line `--`. Inline `#` after code is skipped there, since a
 * line regex cannot tell it from a `#` inside a string.
 *
 * `protected` names why a comment is not prose to judge (a lint or type
 * directive, a license header); the skill never edits those. `typeTags`
 * marks a JSDoc block whose type tags tsc reads: its prose is judged, its
 * tag lines are never removed.
 *
 * Usage:
 *   node extract-comments.mjs [--out FILE] [--summary] [paths...]
 *   node extract-comments.mjs --self-test
 * Paths default to every tracked file (git ls-files), which skips ignored
 * and generated files.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

// shortcut: oxc-parser is not a direct dependency; it is resolved through knip
// (a direct devDependency that ships it). If knip drops it, add oxc-parser as
// a devDependency and import it directly.
const { parseSync } = createRequire(join(realpathSync('node_modules/knip'), 'package.json'))(
  'oxc-parser',
);

const JS_EXT = /\.(c|m)?(j|t)sx?$/;
const HASH_FILE = /(\.(sh|bash|ya?ml|toml)$)|(^|\/)Dockerfile[^/]*$|(^|\/)\.[a-z]*rc$/;
const SQL_EXT = /\.sql$/;
const PROTO_EXT = /\.proto$/;
const SKIP = /(^|\/)(node_modules|dist|build|coverage)\/|\.d\.ts$|\.snap$|\.min\.js$/;

const DIRECTIVE =
  /^\s*(\/\/\/\s*<reference|(\/\/|\/\*)\s*(biome-ignore|eslint-|@ts-|prettier-ignore|istanbul|c8 |v8 |jshint|global |#region|#endregion|@vitest-environment|@jsx)|#!|#\s*(syntax=|shellcheck|yaml-language-server|escape=|check=)|--\s*migrate:)/;
const LICENSE = /SPDX-License-Identifier|Copyright \(c\)|@license/i;
const JSDOC_TYPE_TAG =
  /@(type|typedef|param\s*\{|returns?\s*\{|template|satisfies|import|callback|property\s*\{|prop\s*\{|enum|implements|extends|augments|this\s*\{|overload)\b/;

/** Why `text` is not prose to classify, or null. */
export function protectedReason(text) {
  if (DIRECTIVE.test(text)) return 'directive';
  if (LICENSE.test(text)) return 'license';
  return null;
}

/** True when a JSDoc block carries type tags that tsc reads; its prose is still judged. */
export function hasTypeTags(text) {
  return text.startsWith('/**') && JSDOC_TYPE_TAG.test(text);
}

function lineOf(starts, pos) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** JS/TS comments as blocks, from the parser (strings, regexes, templates and JSX text excluded). */
export function jsComments(file, text) {
  const { comments } = parseSync(file, text);
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  // A hashbang is not a comment (some oxc versions report it as one).
  const raw = comments.filter((c) => !text.startsWith('#!', c.start)).map((c) => {
    const start = lineOf(starts, c.start);
    return {
      start,
      end: lineOf(starts, c.end - 1),
      single: c.type === 'Line',
      trailing: text.slice(starts[start - 1], c.start).trim() !== '',
      text: text.slice(c.start, c.end),
    };
  });
  return mergeLineComments(raw);
}

/** Full-line comments starting with `marker` (#, --, //) as blocks. */
export function lineComments(text, marker) {
  const raw = [];
  text.split('\n').forEach((line, i) => {
    const body = line.trimStart();
    // A shebang is not a comment; merged into the header below it, it would
    // mark the whole header as a directive.
    if (i === 0 && body.startsWith('#!')) return;
    if (body.startsWith(marker)) {
      raw.push({ start: i + 1, end: i + 1, single: true, trailing: false, text: body });
    }
  });
  return mergeLineComments(raw);
}

/** Joins consecutive full-line single-line comments into one block. */
function mergeLineComments(raw) {
  const out = [];
  for (const c of raw) {
    const prev = out.at(-1);
    if (prev?.single && c.single && !prev.trailing && !c.trailing && c.start === prev.end + 1) {
      prev.end = c.end;
      prev.text += `\n${c.text}`;
    } else {
      out.push({ ...c });
    }
  }
  return out.map(({ single, ...c }) => c);
}

export function commentsIn(file, text) {
  if (JS_EXT.test(file)) return jsComments(file, text);
  if (SQL_EXT.test(file)) return lineComments(text, '--');
  if (PROTO_EXT.test(file)) return lineComments(text, '//');
  if (HASH_FILE.test(file)) return lineComments(text, '#');
  return [];
}

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
}

function selfTest() {
  const assert = (cond, msg) => {
    if (!cond) throw new Error(`self-test: ${msg}`);
  };
  const src = [
    '#!/usr/bin/env node',
    '// one',
    '// two',
    "const url = 'http://x'; // trailing",
    'const t = `a ${b} // not a comment`;',
    'function f() {',
    '  run();',
    '  // before brace',
    '}',
    '/** @param {string} a */',
    'function g(a) {}',
    '// biome-ignore lint: reason',
    'const re = /\\/\\//;',
  ].join('\n');
  const got = jsComments('x.js', src);
  const texts = got.map((c) => c.text);
  assert(texts.includes('// one\n// two'), 'adjacent // lines merge');
  assert(got.find((c) => c.text === '// trailing')?.trailing, 'trailing comment flagged');
  assert(!texts.some((c) => c.includes('not a comment')), 'template text is not a comment');
  assert(texts.includes('// before brace'), 'comment before a closing brace is found');
  assert(!texts.some((c) => c.includes('\\/')), 'regex is not a comment');
  assert(protectedReason('/** @param {string} a */') === null, 'jsdoc prose is judged');
  assert(hasTypeTags('/** @param {string} a */'), 'jsdoc type tags flagged');
  assert(protectedReason('// biome-ignore lint: reason') === 'directive', 'directive protected');
  assert(protectedReason('#!/usr/bin/env node') === 'directive', 'shebang protected');
  assert(protectedReason('// plain prose') === null, 'prose not protected');
  const sh = lineComments('# a\n# b\necho "#x"\n  # c\n', '#');
  assert(sh.length === 2 && sh[0].end === 2 && sh[1].start === 4, 'shell blocks');
  console.log('self-test: ok');
}

function main(argv) {
  if (argv.includes('--self-test')) return selfTest();
  const outIdx = argv.indexOf('--out');
  const out = outIdx >= 0 ? argv[outIdx + 1] : null;
  const summary = argv.includes('--summary');
  const paths = argv.filter((a, i) => !a.startsWith('--') && (outIdx < 0 || i !== outIdx + 1));
  const files = (paths.length ? paths : trackedFiles()).filter((f) => !SKIP.test(f));

  const rows = [];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const c of commentsIn(file, text)) {
      const lines = c.end - c.start + 1;
      rows.push({
        id: `${file}:${c.start}`,
        file,
        start: c.start,
        end: c.end,
        lines,
        trailing: c.trailing,
        protected: protectedReason(c.text),
        typeTags: hasTypeTags(c.text),
        text: c.text,
      });
    }
  }
  const jsonl = rows.map((r) => JSON.stringify(r)).join('\n');
  if (out) writeFileSync(out, `${jsonl}\n`);
  else if (!summary) console.log(jsonl);

  if (summary) {
    const sum = (list) => list.reduce((n, r) => n + r.lines, 0);
    const judged = rows.filter((r) => !r.protected);
    console.error(
      `${rows.length} comment blocks (${sum(rows)} lines) in ${new Set(rows.map((r) => r.file)).size} files; ` +
        `${judged.length} blocks (${sum(judged)} lines) to classify, ${rows.length - judged.length} protected`,
    );
    const byTop = new Map();
    for (const r of judged) {
      const top = r.file.split('/').slice(0, 2).join('/');
      byTop.set(top, (byTop.get(top) ?? 0) + r.lines);
    }
    for (const [dir, n] of [...byTop].sort((a, b) => b[1] - a[1]).slice(0, 25)) {
      console.error(`  ${String(n).padStart(7)}  ${dir}`);
    }
  }
}

import { pathToFileURL } from 'node:url';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
