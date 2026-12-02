import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';

/**
 * No workflow pipes a downloaded script into a shell. OpenSSF Scorecard flags
 * each one ("downloadThenRun not pinned by hash"): get.pulumi.com in test.yml
 * and e2e-us-perf.yml, and helm's get-helm-3 in e2e-us-perf.yml. Tools come
 * from a pinned setup action, or from an archive verified against the
 * checksum file the same release publishes.
 */
const PIPE_TO_SHELL = /\|\s*(sudo\s+)?(ba|z|da)?sh\b/;

describe('workflows run no downloaded script', () => {
  const files = readdirSync('.github/workflows').filter((f) => f.endsWith('.yml'));

  it.each(files)('%s has no curl|sh', (file) => {
    const offenders = readRepoFile(`.github/workflows/${file}`)
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .filter((line) => /\b(curl|wget)\b/.test(line) && PIPE_TO_SHELL.test(line));
    expect(offenders).toEqual([]);
  });
});
