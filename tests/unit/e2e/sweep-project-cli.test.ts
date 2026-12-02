/**
 * sweep-project.ts keeps going when one provider fails, says which provider it
 * is working on, and exits 1 naming every provider that failed or could not
 * list. Run as a real process against a fake provider module is not possible
 * without tokens, so this pins the entry point's outline from its source.
 */
import { expect, it } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';

const src = readRepoFile('tests/e2e/sweep-project.ts');

it('announces each provider before it sweeps, so a stall names itself', () => {
  expect(src).toMatch(/\$\{id\}\): sweeping\.\.\./);
  expect(src.indexOf('sweeping...')).toBeLessThan(src.indexOf('await sweepProjectOrphans'));
});

it('catches one provider and goes on, then exits 1 with the list', () => {
  expect(src).toMatch(/try \{[\s\S]*await sweepProjectOrphans[\s\S]*\} catch/);
  expect(src).toMatch(/failed\.push\(/);
  expect(src).toMatch(/process\.exit\(1\)/);
});

it('loads the network defaults', () => {
  expect(src).toMatch(/applyNetworkDefaults\(\);/);
});
