/**
 * runCreate hands the e2e admin password to `vibecarbon create` as its own
 * argument, and prints `<hidden>` wherever the command is shown: the
 * `[cli-runner]` header on stdout and in the scenario log, and the perf label.
 *
 * Outside a scenario context e2eCliEnv refuses (no runnerCidr) right after the
 * header is written, so this reads the header without spawning the CLI.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCreate } from '../../../tests/e2e/utils/cli-runner.js';
import { createTempDir } from '../../_shared/temp-dir.js';

describe('runCreate', () => {
  it('shows the admin password as <hidden> in the logged command', async () => {
    const dir = createTempDir('vc-cli-runner-hidden-');
    const logPath = join(dir, 'scenario.log');
    const PASSWORD = 'vc-sentinel-admin-password';
    await expect(
      runCreate('acme', {
        cwd: join(dir, 'never-created'),
        adminEmail: 'admin@example.test',
        adminPassword: PASSWORD,
        logPath,
        echo: false,
      }),
    ).rejects.toThrow(/runnerCidr/);
    const header = readFileSync(logPath, 'utf-8');
    expect(header).toContain(
      'create acme -y -admin-email admin@example.test -admin-password <hidden> (cwd: ',
    );
    expect(header).not.toContain(PASSWORD);
  });
});
