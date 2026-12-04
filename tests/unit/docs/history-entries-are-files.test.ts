/** A decision is a file in docs/decisions/, never a dated entry in docs/history.md. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { REPO_ROOT } from '../../_shared/source-files.js';

it('docs/history.md holds no dated timeline entry', () => {
  const entries = readFileSync(join(REPO_ROOT, 'docs/history.md'), 'utf-8')
    .split('\n')
    .filter((line) => /^#{2,4} \d{4}-\d{2}-\d{2}/.test(line));
  expect(entries, 'move each into docs/decisions/YYYY-MM-DD-<slug>.md').toEqual([]);
});
