import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { composeBackupCmd } from '../../../src/lib/deploy/compose/index.js';
import { REPO_ROOT } from '../../_shared/source-files.js';

const SCRIPT_PATH = join(REPO_ROOT, 'carbon/backup/compose-backup.sh');

describe('composeBackupCmd', () => {
  it('routes through compose-backup.sh with an explicit RETAIN binding to bash', () => {
    const cmd = composeBackupCmd('/opt/x', 5);
    expect(cmd).toContain('cd /opt/x');
    expect(cmd).toContain('RETAIN=5');
    expect(cmd).toContain('bash backup/compose-backup.sh');
    // RETAIN must bind to `bash` (a real command), not the `cd` builtin where
    // the assignment would be discarded.
    expect(cmd).toMatch(/RETAIN=5 bash backup\/compose-backup\.sh/);
  });

  it('defaults RETAIN to 7 when omitted', () => {
    expect(composeBackupCmd('/opt/x')).toContain('RETAIN=7');
  });

  it('rejects non-positive / non-integer retain values (falls back to 7)', () => {
    // @ts-expect-error — exercising runtime guard with a bad value
    expect(composeBackupCmd('/opt/x', '5; rm -rf /')).toContain('RETAIN=7');
    expect(composeBackupCmd('/opt/x', 0)).toContain('RETAIN=7');
    expect(composeBackupCmd('/opt/x', -3)).toContain('RETAIN=7');
    expect(composeBackupCmd('/opt/x', 2.5)).toContain('RETAIN=7');
  });
});

describe('compose-backup.sh (the single source of truth)', () => {
  const script = readFileSync(SCRIPT_PATH, 'utf-8');

  it('connects as the superuser and runs a guarded wal-g base backup', () => {
    expect(script).toContain('PGUSER=postgres');
    expect(script).toContain('pg_is_in_recovery');
    expect(script).toContain('wal-g backup-push');
    expect(script).toContain('wal-g delete before FIND_FULL');
    expect(script).toContain('--confirm');
  });

  it('skips cleanly (exit 0) when S3 credentials are absent', () => {
    expect(script).toContain('AWS_ACCESS_KEY_ID');
    expect(script).toMatch(/AWS_SECRET_ACCESS_KEY[\s\S]*exit 0/);
  });

  it('honours the host-provided RETAIN with a 7 default', () => {
    expect(script).toMatch(/RETAIN.*:-7/);
  });
});
