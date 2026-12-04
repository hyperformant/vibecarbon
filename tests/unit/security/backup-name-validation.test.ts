import { describe, expect, it } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';

/**
 * A short-option cluster that carries tar's -P (--absolute-names): `-P`,
 * `-xPf`, `-oP`. Every letter counts, so no cluster slips through.
 */
const SHORT_P_CLUSTER = /(^|\s)-[A-Za-z]*P[A-Za-z]*(\s|$)/;

describe('C-4: the -P cluster guard itself', () => {
  it('finds -P in any short-option cluster, and nothing in long options', () => {
    for (const hit of ['tar -P -xzf a', 'tar -xPzf a', 'tar -oP -xzf a', 'tar xzf a -Pv']) {
      expect(hit).toMatch(SHORT_P_CLUSTER);
    }
    for (const miss of ['tar -xzf a --no-same-owner', 'tar --preserve-permissions -xzf a']) {
      expect(miss).not.toMatch(SHORT_P_CLUSTER);
    }
  });
});

describe('C-4: tar extraction uses safety flags', () => {
  // GNU tar strips leading `/` by default — the unsafe opt-in is `-P` /
  // `--absolute-names`. Assert that opt-in is NEVER present and that the
  // valid `--no-xattrs --no-same-owner` hardening flags ARE present.
  // (An earlier iteration required `--no-absolute-names`, which is not a
  // real GNU tar option and fails at extraction time.)

  it('compose/index.js tar invocations include --no-xattrs and --no-same-owner, never --absolute-names', async () => {
    const src = readRepoFile('src', 'lib', 'deploy', 'compose', 'index.js');
    const tarInvocations = src.match(/tar[\s\S]{0,200}(xzf|-xzf)/g) || [];
    expect(tarInvocations.length).toBeGreaterThan(0);
    for (const inv of tarInvocations) {
      expect(inv).toContain('--no-xattrs');
      expect(inv).toContain('--no-same-owner');
      expect(inv).not.toMatch(/--absolute-names\b/);
      expect(inv).not.toMatch(SHORT_P_CLUSTER);
    }
  });
});
