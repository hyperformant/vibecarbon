/**
 * The walk over `updateProjectConfig(<mutator>, ...)` calls in source text,
 * shared by the censuses that read what a mutator does
 * (tests/unit/config/no-stale-save-census.test.ts and
 * tests/unit/config/project-key-census.test.ts).
 */

import { escapeRegExp } from './regexp.js';

/** A source file: its path from the walked root, and its text. */
export type Source = { rel: string; text: string };

/**
 * The config file's name as its own string token, or a path ending in it.
 * (Inside prose, as in a help line's `.vibecarbon.json`, it is a label.)
 */
export const CONFIG_FILE_LITERAL = /(['"])\.vibecarbon\.json\1|[/\\]\.vibecarbon\.json\b/;

/** Skip a string or template literal starting at i; returns the index after it. */
function skipString(text: string, i: number): number {
  const quote = text[i];
  let j = i + 1;
  while (j < text.length && text[j] !== quote) {
    if (text[j] === '\\') j += 2;
    else if (quote === '`' && text[j] === '$' && text[j + 1] === '{')
      j = matchClose(text, j + 1) + 1;
    else j += 1;
  }
  return j + 1;
}

/** Index of the bracket closing the one at `open`. */
export function matchClose(text: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack = [pairs[text[open]]];
  let i = open + 1;
  while (i < text.length && stack.length > 0) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(text, i);
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i = text.indexOf('\n', i);
      if (i < 0) return text.length;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i) + 2;
      continue;
    }
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === stack[stack.length - 1]) stack.pop();
    i += 1;
  }
  return i - 1;
}

export type Mutator = { at: string; param: string | null; body: string; inline: boolean };

/**
 * The other names a file calls the writer by: each `<name> = updateProjectConfig`,
 * a parameter's default that lets a test pass a stand-in. (An assigned call
 * result, `x = updateProjectConfig(...)`, is no alias.)
 */
function writerAliases(text: string): string[] {
  const bound = /\b([A-Za-z_$][\w$]*)\s*=\s*updateProjectConfig\b(?!\s*\()/g;
  return [...new Set([...text.matchAll(bound)].map((m) => m[1]))];
}

/** Every `updateProjectConfig(<mutator>, ...)` call's mutator, under that name or an alias of it. */
export function mutators({ rel, text }: Source): Mutator[] {
  const out: Mutator[] = [];
  // An alias is matched as a bare call only: `hash.update(` is another function.
  const aliases = writerAliases(text).map((name) => `|(?<![.\\w$])${escapeRegExp(name)}\\(`);
  const call = new RegExp(`\\bupdateProjectConfig\\(${aliases.join('')}`, 'g');
  for (let m = call.exec(text); m; m = call.exec(text)) {
    if (/function\s+$/.test(text.slice(Math.max(0, m.index - 12), m.index))) continue;
    const open = m.index + m[0].length - 1;
    const close = matchClose(text, open);
    const args = text.slice(open + 1, close);
    const at = `${rel}:${text.slice(0, m.index).split('\n').length}`;
    const arrow = /^\s*(?:\(\s*([A-Za-z_$][\w$]*)?\s*\)|([A-Za-z_$][\w$]*))\s*=>\s*/.exec(args);
    if (!arrow) {
      out.push({ at, param: null, body: args, inline: false });
      continue;
    }
    const param = arrow[1] ?? arrow[2] ?? null;
    let body = args.slice(arrow[0].length);
    if (body.startsWith('{') || body.startsWith('(')) {
      body = body.slice(0, matchClose(body, 0) + 1);
    }
    out.push({ at, param, body, inline: true });
  }
  return out;
}

/**
 * The top-level keys of the object literal opening at `open`: plain,
 * quoted and shorthand ones. A spread and a computed key name no key.
 */
export function objectLiteralKeys(text: string, open: number): string[] {
  const close = matchClose(text, open);
  const keys: string[] = [];
  let atKey = true;
  let i = open + 1;
  while (i < close) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') {
      i = text.indexOf('\n', i);
      if (i < 0) break;
    } else if (ch === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i) + 2;
    } else if (atKey && /\s/.test(ch)) {
      i += 1;
    } else if (atKey) {
      const key = /^(?:(['"])([^'"]+)\1|([A-Za-z_$][\w$]*))\s*[:,}(]/.exec(
        text.slice(i, close + 1),
      );
      if (key) keys.push(key[2] ?? key[3]);
      atKey = false; // the entry itself is skipped below, up to its comma
    } else if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(text, i);
    } else if (ch === '(' || ch === '[' || ch === '{') {
      i = matchClose(text, i) + 1;
    } else {
      atKey = ch === ',';
      i += 1;
    }
  }
  return keys;
}
