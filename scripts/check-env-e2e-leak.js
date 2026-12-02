#!/usr/bin/env node
/**
 * Pre-commit guard: no file git tracks, or is about to commit, holds a value
 * from tests/.env.e2e.
 *
 * tests/.env.e2e holds the real cloud credentials the e2e runs use. It is
 * gitignored, but a value copied out of it (into a test, a log pasted as a
 * fixture, a doc) is not. This reads the file with the repo's one dotenv
 * dialect (parseDotenv, src/lib/dotenv.js), takes every value of 12
 * characters or more, and looks for each in every blob of git's index: the
 * staged files and every tracked one, which is exactly what the commit will
 * hold. Inside a hook git points GIT_INDEX_FILE at the commit's own index
 * (`git commit -- <paths>` and `git commit -a` build a temporary one), and
 * the inherited environment carries it here.
 *
 * A finding names the key and the file and never the value. The values stay
 * in this process: never on an argv, in a file or in a message.
 *
 * No tests/.env.e2e (CI, a fresh clone): nothing to compare, exit 0 silently.
 *
 * Exit 1 on a finding, 0 otherwise.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDotenv } from '../src/lib/dotenv.js';

/** Shorter values (a region, a flag) are too common to mean a leak. */
export const MIN_VALUE_LENGTH = 12;

/** The env file, from the repository root. */
export const ENV_E2E = join('tests', '.env.e2e');

/**
 * The values worth looking for, by key: every one of MIN_VALUE_LENGTH
 * characters or more.
 *
 * @param {string} text the env file's contents
 * @returns {Array<{key: string, value: string}>}
 */
export function secretValues(text) {
  return Object.entries(parseDotenv(text))
    .filter(([, value]) => value.length >= MIN_VALUE_LENGTH)
    .map(([key, value]) => ({ key, value }));
}

/**
 * Every (key, path) where a file holds a value. Each value is looked for as
 * bytes, so a binary file is searched too.
 *
 * @param {Array<{key: string, value: string}>} values
 * @param {Array<{path: string, content: Buffer}>} files
 * @returns {Array<{key: string, path: string}>}
 */
export function findLeaks(values, files) {
  const needles = values.map(({ key, value }) => ({ key, bytes: Buffer.from(value, 'utf8') }));
  const leaks = [];
  for (const { path, content } of files) {
    for (const { key, bytes } of needles) {
      if (content.indexOf(bytes) !== -1) leaks.push({ key, path });
    }
  }
  return leaks;
}

/**
 * What the hook prints for findings: the keys and the files, never a value.
 *
 * @param {Array<{key: string, path: string}>} leaks
 * @returns {string}
 */
export function leakMessage(leaks) {
  return [
    'commit stopped: a value from tests/.env.e2e is in a file git tracks or is about to commit.',
    ...leaks.map(({ key, path }) => `  ${key} is in ${path}`),
    'take the value out of each file (and unstage it), so a credential never reaches a commit.',
    'the values themselves are never printed.',
  ].join('\n');
}

/**
 * The index's files: each path with its staged content. Blobs are read once
 * each (`git cat-file --batch`), whatever number of paths share one.
 *
 * @param {string} cwd
 * @returns {Array<{path: string, content: Buffer}>}
 */
export function indexFiles(cwd) {
  const listed = spawnSync('git', ['ls-files', '--stage', '-z'], { cwd, maxBuffer: 1 << 30 });
  if (listed.status !== 0) {
    throw new Error(`git ls-files failed: ${String(listed.stderr).trim()}`);
  }
  /** @type {Array<{path: string, sha: string}>} */
  const entries = [];
  for (const record of listed.stdout.toString('utf8').split('\0')) {
    // `<mode> <sha> <stage>\t<path>`; a submodule (160000) has no blob here.
    const match = record.match(/^(\d+) ([0-9a-f]+) \d+\t(.*)$/s);
    if (match && match[1] !== '160000') entries.push({ path: match[3], sha: match[2] });
  }
  const shas = [...new Set(entries.map((e) => e.sha))];
  if (shas.length === 0) return [];
  const batch = spawnSync('git', ['cat-file', '--batch'], {
    cwd,
    input: `${shas.join('\n')}\n`,
    maxBuffer: 2 ** 31,
  });
  if (batch.status !== 0) {
    throw new Error(`git cat-file failed: ${String(batch.stderr).trim()}`);
  }
  /** @type {Map<string, Buffer>} */
  const blobs = new Map();
  const out = batch.stdout;
  let at = 0;
  while (at < out.length) {
    const eol = out.indexOf(0x0a, at);
    const header = out.toString('utf8', at, eol).split(' ');
    if (header[1] === 'missing') {
      at = eol + 1;
      continue;
    }
    const size = Number(header[2]);
    blobs.set(header[0], out.subarray(eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  return entries.map(({ path, sha }) => ({ path, content: blobs.get(sha) ?? Buffer.alloc(0) }));
}

/**
 * The check, for the repository at `root`: the findings, or [] when there is
 * no env file.
 *
 * @param {string} root
 * @returns {Array<{key: string, path: string}>}
 */
export function checkRepo(root) {
  const envPath = join(root, ENV_E2E);
  if (!existsSync(envPath)) return [];
  const values = secretValues(readFileSync(envPath, 'utf8'));
  if (values.length === 0) return [];
  return findLeaks(values, indexFiles(root));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  const root = top.status === 0 ? top.stdout.trim() : process.cwd();
  const leaks = checkRepo(root);
  if (leaks.length > 0) {
    console.error(leakMessage(leaks));
    process.exit(1);
  }
}
