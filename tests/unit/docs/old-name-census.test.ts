/**
 * The product is Carbon8. Its name before 2026-12-06 appears in no tracked
 * file's text and no tracked path, except the files listed here, each with
 * the reason it keeps the old name.
 * Why: docs/decisions/2026-12-06-the-product-is-carbon8.md
 */
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../_shared/source-files.js';

// Spelled in two parts so this file is not a hit itself.
const OLD_NAME = ['vibe', 'carbon'].join('');

const KEEPS_THE_OLD_NAME = [
  // The record of the rename.
  'docs/decisions/2026-12-06-the-product-is-carbon8.md',
  // Image build inputs: a change moves a pinned fingerprint and needs the
  // image rebuilt and published. package.json's repository.url moves with
  // their source label (tests/unit/deploy/oci-image-metadata.test.ts).
  'docker/carbon-autoscaler/Dockerfile',
  'docker/node-runtime/Dockerfile',
  'docker/postgres-walg/Dockerfile',
  'docker/postgres-walg/db-entrypoint.sh',
  'docker/postgres-walg/postgresql.conf',
  'docker/wal-g/Dockerfile',
  'package.json',
  // Releases up to v0.56.0 fetch the version channel under the old repo name.
  'scripts/version-channel.mjs',
  'tests/unit/lib/version-channel-lines.test.ts',
  // Results dbs written before the rename name a column after the product.
  'tests/e2e/metrics/db.ts',
  'tests/unit/metrics/old-version-column.test.ts',
  // Byte-for-byte copies of released files, and a recorded corpus.
  'tests/fixtures/build-workflow-075a91df.yml',
  'tests/fixtures/version-channel-v0.54.1/src/lib/images.js',
  'tests/fixtures/version-channel-v0.54.1/src/lib/version-channel.js',
  'tests/fixtures/version-channel-v0.55.2/src/lib/images.js',
  'tests/fixtures/version-channel-v0.55.2/src/lib/version-channel.js',
  'tests/integration/cli/upgrade/fixtures/security-invariants-37bce2b8.test.ts.txt',
  'tests/unit/fixtures/tag-encoding-corpus.json',
];

const git = (...args: string[]) => {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
  } catch (err) {
    // git grep exits 1 when nothing matches.
    if ((err as { status?: number }).status === 1) return '';
    throw err;
  }
};
const lines = (text: string) => text.split('\n').filter(Boolean);

describe('the old product name', () => {
  it('is in no tracked file but the listed ones', () => {
    expect(lines(git('grep', '-il', OLD_NAME)).sort()).toEqual([...KEEPS_THE_OLD_NAME].sort());
  });

  it('is in no tracked path', () => {
    expect(lines(git('ls-files')).filter((p) => p.toLowerCase().includes(OLD_NAME))).toEqual([]);
  });
});
