/** scripts/check-comment-length.js: only added comment prose counts toward the cap. */
import { describe, expect, it } from 'vitest';
import { findLongAddedComments, MAX_LINES } from '../../../scripts/check-comment-length.js';

const header = (path: string) => [
  `diff --git a/${path} b/${path}`,
  `--- a/${path}`,
  `+++ b/${path}`,
];
const lines = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => `+${prefix} line ${i}`);

describe('findLongAddedComments', () => {
  it('flags an added run over the cap by its first line; one at the cap passes', () => {
    const diff = [
      ...header('src/a.js'),
      '@@ -1,0 +10,9 @@',
      ...lines(MAX_LINES + 1, '//'),
      '@@ -40,0 +50,8 @@',
      ...lines(MAX_LINES, '//'),
    ].join('\n');
    expect(findLongAddedComments(diff)).toEqual([`src/a.js:10 (${MAX_LINES + 1} lines)`]);
  });

  it('JSDoc tags, fences, blanks and directives are not prose', () => {
    const diff = [
      ...header('src/b.ts'),
      '@@ -1,0 +1,20 @@',
      '+/**',
      ...lines(MAX_LINES - 1, ' *'),
      '+ *',
      ...lines(10, ' * @param {string} x -'),
      '+ */',
      '+// biome-ignore lint/x: y',
    ].join('\n');
    expect(findLongAddedComments(diff)).toEqual([]);
  });

  it('a Why: docs/decisions pointer is not prose', () => {
    const diff = [
      ...header('src/p.js'),
      '@@ -0,0 +1,14 @@',
      ...lines(MAX_LINES, '//'),
      '+// Why: docs/decisions/2026-01-01-a.md',
      '+// and docs/decisions/2026-01-02-b.md',
    ].join('\n');
    expect(findLongAddedComments(diff)).toEqual([]);
  });

  it('code between comment lines splits the run; # comments count in shell and YAML, not a shebang', () => {
    const diff = [
      ...header('src/c.js'),
      '@@ -1,0 +1,11 @@',
      ...lines(5, '//'),
      '+const x = 1;',
      ...lines(5, '//'),
      ...header('carbon/x.sh'),
      '@@ -0,0 +1,10 @@',
      '+#!/bin/bash',
      ...lines(MAX_LINES + 1, '#'),
      ...header('docs/d.md'),
      '@@ -0,0 +1,10 @@',
      ...lines(10, '#'),
    ].join('\n');
    expect(findLongAddedComments(diff)).toEqual([`carbon/x.sh:2 (${MAX_LINES + 1} lines)`]);
  });
});
