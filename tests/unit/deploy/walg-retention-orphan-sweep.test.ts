import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sourceFiles } from '../../_shared/source-files.js';

/**
 * An interrupted wal-g backup-push leaves a base_.../ with no
 * `_backup_stop_sentinel.json` (written last), and `wal-g delete before` then
 * fails on every run (run 33287840597, 2026-08-30); a retry cannot heal a
 * missing object. wal-g's own `delete garbage BACKUPS` removes such leftovers.
 *
 * Census: every `wal-g delete before` in carbon/ is preceded in the same file
 * by the garbage sweep.
 */

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CARBON = join(ROOT, 'carbon');
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'build']);

// CODE lines only — a doc comment naming `wal-g delete before` is not a call
// site (the raw-ssh-opts census was fooled by exactly this once).
function codeOf(file: string): string {
  return readFileSync(file, 'utf-8')
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');
}

describe('wal-g retention call sites sweep sentinel-less orphans first', () => {
  const retainSites = sourceFiles(CARBON, {
    exts: ['.sh', '.yaml', '.yml'],
    skip: SKIP_DIRS,
  }).filter((f) => codeOf(f).includes('wal-g delete before'));

  it('census still sees the two known retention surfaces', () => {
    // Sanity: if a refactor moves these, the census below is guarding nothing.
    const rels = retainSites.map((f) => f.slice(CARBON.length + 1)).sort();
    expect(rels).toContain('backup/compose-backup.sh');
    expect(rels).toContain('k8s/base/backup/cronjob.yaml');
  });

  it.each(retainSites.map((f) => [f.slice(CARBON.length + 1), f] as const))(
    '%s runs `delete garbage BACKUPS --confirm` before `delete before`',
    (_rel, file) => {
      const body = codeOf(file);
      const sweep = body.indexOf('wal-g delete garbage BACKUPS --confirm');
      const retain = body.indexOf('wal-g delete before');
      expect(
        sweep,
        'no orphan sweep — an interrupted backup-push wedges retention forever ' +
          '(see 2026-08-30 hetzner compose backup RCA)',
      ).toBeGreaterThan(-1);
      expect(sweep, 'the sweep must run BEFORE delete before').toBeLessThan(retain);
    },
  );
});
