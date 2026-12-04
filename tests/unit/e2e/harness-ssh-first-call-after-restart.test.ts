/**
 * The first harness ssh call after a step that restarted or resized a server.
 *
 * vultr/k8s, CI run 47266814350: `scale` passed, and 2 s later verify-scale's
 * WAL probe (backup-evidence.ts) failed with "Connection timed out during
 * banner exchange" on the resized master. The failure bundle reached the same
 * server over ssh 1 s after that. The probe went out on the harness's own
 * one-shot ssh, which read an sshd that has not started answering as a final
 * verdict; the CLI's runner (src/lib/ssh.js sshRun) does not, so a customer's
 * next command on that server would have gone through.
 *
 * This runs the harness's ssh calls against the real runner, with only the
 * process spawn (command.js) faked. checks-ssh-exec.test.ts pins each check's
 * call into the runner.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runCommandAsync = vi.hoisted(() => vi.fn());
vi.mock('../../../src/lib/command.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/command.js')>()),
  runCommandAsync,
}));
// The runner's wait before it asks again: not what this file measures.
vi.mock('node:timers/promises', () => ({ setTimeout: async () => undefined }));
vi.mock('../../../src/lib/cli/progress.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/cli/progress.js')>()),
  progressLog: vi.fn(),
}));

const { runBackupEvidenceChecks } = await import('../../e2e/checks/backup-evidence.js');
const { ONE_ATTEMPT, sshExecOnce, sshOutput } = await import('../../e2e/utils/ssh.js');

const IP = '203.0.113.10';
const KEY = '/keys/deploy_key_prod';

/** What ssh exits with when sshd accepted the connection and sent no banner in time. */
const bannerTimeout = () =>
  Object.assign(new Error(`Command failed: ssh ... root@${IP} ...`), {
    status: 255,
    stdout: '',
    stderr: 'Connection timed out during banner exchange\n',
  });

beforeEach(() => {
  runCommandAsync.mockReset();
});

describe('the WAL probe right after a resize', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'harness-ssh-first-call-'));
    writeFileSync(
      join(dir, '.vibecarbon.json'),
      JSON.stringify({
        environments: {
          prod: { backupS3: { bucket: 'b', region: 'nbg1', endpoint: 'https://x' } },
        },
      }),
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('an sshd that is not answering yet is not the verdict: the probe still runs', async () => {
    runCommandAsync
      .mockRejectedValueOnce(bannerTimeout())
      .mockResolvedValueOnce('WAL_SWITCH=skip:no-backup-target');
    const results = await runBackupEvidenceChecks({
      masterIp: IP,
      sshKeyPath: KEY,
      projectDir: dir,
      projectName: 'proj',
      envPrefix: 'prod',
      isCompose: false,
      phase: 'verify-scale',
    });
    // The probe's own answer, not "Could not run the WAL-switch probe".
    expect(results.map((r) => [r.checkName, r.status, r.errorMessage ?? ''])).toEqual([
      ['backup_walg_wal_archived', 'skip', ''],
      ['backup_walg_canonical_prefix', 'skip', ''],
    ]);
    expect(runCommandAsync).toHaveBeenCalledTimes(2);
    expect(runCommandAsync.mock.calls.every(([argv]) => argv[0] === 'ssh')).toBe(true);
  });
});

describe('the harness ssh call (utils/ssh.ts)', () => {
  it("connects as the CLI does: the env's pinned host keys and one shared connection", async () => {
    runCommandAsync.mockResolvedValue('ok');
    await sshOutput(IP, KEY, 'echo hi', 10_000);
    const [argv, options] = runCommandAsync.mock.calls[0];
    expect(argv).toContain('StrictHostKeyChecking=accept-new');
    expect(argv).toContain('UserKnownHostsFile=/keys/known_hosts_prod');
    expect(argv).toContain('ControlMaster=auto');
    expect(argv).not.toContain('UserKnownHostsFile=/dev/null');
    // After the `--`: the host, then the command as one quoted `bash -c` line.
    expect(argv.slice(argv.indexOf('--') + 1)).toEqual([`root@${IP}`, "'bash' '-c' 'echo hi'"]);
    expect(options).toMatchObject({ timeout: 10_000, input: '' });
  });

  it('a poll that is its own wait asks once per probe', async () => {
    runCommandAsync.mockRejectedValue(bannerTimeout());
    const res = await sshExecOnce(IP, KEY, 'true', 10_000, ONE_ATTEMPT);
    expect(res).toMatchObject({ ok: false, status: 255 });
    expect(res.stderr).toBe('Connection timed out during banner exchange');
    expect(runCommandAsync).toHaveBeenCalledTimes(1);
  });

  it('a remote command that ran and failed is reported after one call', async () => {
    runCommandAsync.mockRejectedValue(
      Object.assign(new Error('Command failed: ssh ...'), {
        status: 1,
        stdout: 'out\n',
        stderr: 'err\n',
      }),
    );
    expect(await sshExecOnce(IP, KEY, 'false')).toMatchObject({
      ok: false,
      status: 1,
      stdout: 'out',
      stderr: 'err',
    });
    expect(runCommandAsync).toHaveBeenCalledTimes(1);
  });
});
