/**
 * How the e2e checks reach a server over ssh, seen from the CLI's runner.
 *
 * replication.ts, pilot-light.ts, grafana-ready.ts, config-canary.ts and
 * backup-evidence.ts each run one fixed command as root and read what it
 * printed. This pins, per check, that the command goes through the CLI's own
 * `sshRun` (src/lib/ssh.js) as `bash -c <command>` with an ended stdin, its
 * time limit, whether a poll opts out of the runner's handling of an sshd that
 * has not started answering, and what the check makes of a clean exit and of a
 * failed one. It reaches each wrapper through the check's own entry point, so
 * it does not care where the wrapper lives.
 *
 * tests/unit/e2e/harness-ssh-first-call-after-restart.test.ts runs the same
 * path against the real runner.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sshRun = vi.hoisted(() => vi.fn());
vi.mock('../../../src/lib/ssh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/ssh.js')>()),
  sshRun,
}));

const { runBackupEvidenceChecks } = await import('../../e2e/checks/backup-evidence.js');
const { CONFIG_CANARY_SECRET, OAUTH_CANARY_CLIENT_ID, runConfigCanaryChecks } = await import(
  '../../e2e/checks/config-canary.js'
);
const { waitForGrafanaReady } = await import('../../e2e/checks/grafana-ready.js');
const { assertPilotLightStandby } = await import('../../e2e/checks/pilot-light.js');
const { runRemote } = await import('../../e2e/checks/replication.js');
const { resetSshReachability } = await import('../../e2e/utils/ssh-reachability.js');

const IP = '203.0.113.10';
const KEY = '/keys/id_ed25519';

/** One call of the runner: the command as `bash -c`, the limit, an ended stdin. */
const callFor = (remote: string, timeout: number, transportRetry = true) => [
  IP,
  KEY,
  ['bash', '-c', remote],
  { timeout, input: '', transportRetry },
];

/** What the runner rejects with when ssh, or the command behind it, exits non-zero. */
function exitError(status: number | null, stdout: string, stderr: string): Error {
  return Object.assign(new Error('Command failed: ssh ...'), { status, stdout, stderr });
}

beforeEach(() => {
  sshRun.mockReset();
  resetSshReachability();
});

describe('replication.ts runRemote', () => {
  const target = {
    ip: IP,
    sshKeyPath: KEY,
    mode: 'compose' as const,
    projectName: 'p',
    label: 'primary',
  };

  it('runs the command through the runner, 30 s limit, and returns its stdout', async () => {
    sshRun.mockResolvedValue('streaming');
    expect(await runRemote(target, 'psql -c "select 1"')).toEqual({
      ok: true,
      output: 'streaming',
    });
    expect(sshRun.mock.calls).toEqual([callFor('psql -c "select 1"', 30_000)]);
  });

  it('a remote exit is reported once, with trimmed stdout and stderr', async () => {
    sshRun.mockRejectedValue(exitError(2, ' partial \n', ' psql: FATAL \n'));
    expect(await runRemote(target, 'psql')).toEqual({
      ok: false,
      output: 'partial',
      error: '[psql] psql: FATAL',
      failureKind: 'remote',
    });
    expect(sshRun).toHaveBeenCalledTimes(1);
  });

  it('a failure with no stderr falls back to the error message', async () => {
    sshRun.mockRejectedValue(exitError(2, '', ''));
    expect((await runRemote(target, 'psql')).error).toBe('[psql] Command failed: ssh ...');
  });

  it('what the runner gave up on is ssh-transport, and the check asks once', async () => {
    // The runner has already waited on an sshd that was not answering; the
    // check adds no second wait of its own on top.
    sshRun.mockRejectedValue(exitError(255, '', 'Connection timed out during banner exchange'));
    expect(await runRemote(target, 'psql')).toMatchObject({
      ok: false,
      error: '[ssh-transport] Connection timed out during banner exchange',
      failureKind: 'ssh-transport',
    });
    expect(sshRun).toHaveBeenCalledTimes(1);
  });

  it('a call killed at its time limit is ssh-transport, and is not run again', async () => {
    sshRun.mockRejectedValue(exitError(null, '', ''));
    expect(await runRemote(target, 'psql')).toMatchObject({ failureKind: 'ssh-transport' });
    expect(sshRun).toHaveBeenCalledTimes(1);
  });
});

describe('pilot-light.ts assertPilotLightStandby', () => {
  it('reads each of its four listings as one kubectl command, 30 s limit', async () => {
    sshRun.mockResolvedValue('{"items":[]}');
    await assertPilotLightStandby(IP, { sshKeyPath: KEY });
    expect(sshRun).toHaveBeenCalledTimes(4);
    for (const [ip, key, argv, opts] of sshRun.mock.calls) {
      expect([ip, key]).toEqual([IP, KEY]);
      expect(argv.slice(0, 2)).toEqual(['bash', '-c']);
      expect(argv[2]).toMatch(/^KUBECONFIG=\/etc\/rancher\/k3s\/k3s\.yaml kubectl get .* -o json$/);
      expect(opts).toEqual({ timeout: 30_000, input: '', transportRetry: true });
    }
  });

  it('a kubectl exit fails every check with its stderr, one call each', async () => {
    sshRun.mockRejectedValue(exitError(1, '', ' error: the server is unavailable \n'));
    const results = await assertPilotLightStandby(IP, { sshKeyPath: KEY });
    expect(results.map((r) => r.status)).toEqual(['fail', 'fail', 'fail', 'fail']);
    for (const r of results) {
      expect(r.errorMessage).toContain('[kubectl] error: the server is unavailable');
    }
    expect(sshRun).toHaveBeenCalledTimes(4);
  });

  it('an ssh failure is named ssh-transport, one call each', async () => {
    sshRun.mockRejectedValue(exitError(255, '', 'Permission denied (publickey).'));
    const [first] = await assertPilotLightStandby(IP, { sshKeyPath: KEY });
    expect(first.errorMessage).toContain('[ssh-transport] Permission denied (publickey).');
    expect(sshRun).toHaveBeenCalledTimes(4);
  });
});

describe('grafana-ready.ts waitForGrafanaReady', () => {
  it('waits with the allowance plus 60 s as its limit and passes on a clean exit', async () => {
    sshRun.mockResolvedValue('deployment "grafana" successfully rolled out');
    const result = await waitForGrafanaReady(IP, KEY, { allowanceSeconds: 5 });
    expect(result.status).toBe('pass');
    expect(sshRun.mock.calls).toEqual([
      callFor(
        'KUBECONFIG=/etc/rancher/k3s/k3s.yaml kubectl -n vibecarbon-observability rollout status deployment/grafana --timeout=5s',
        65_000,
      ),
    ]);
  });

  it('on a failed wait, reports stdout then stderr, and reads the pods with a 30 s limit', async () => {
    sshRun
      .mockRejectedValueOnce(exitError(1, ' Waiting for rollout \n', ' error: timed out \n'))
      .mockResolvedValueOnce('grafana-1  0/1  Running');
    const result = await waitForGrafanaReady(IP, KEY, { allowanceSeconds: 5 });
    expect(result.status).toBe('fail');
    expect(result.errorMessage).toContain('Waiting for rollout\nerror: timed out');
    expect(result.details).toMatchObject({ pods: 'grafana-1  0/1  Running' });
    expect(sshRun.mock.calls[1][3]).toMatchObject({ timeout: 30_000 });
  });

  it('a failure that printed nothing reports the error message', async () => {
    sshRun.mockRejectedValue(exitError(null, '', ''));
    const result = await waitForGrafanaReady(IP, KEY, { allowanceSeconds: 5 });
    expect(result.errorMessage).toContain('Command failed: ssh ...');
    expect(result.details).toMatchObject({ pods: 'Command failed: ssh ...' });
  });
});

describe('config-canary.ts runConfigCanaryChecks', () => {
  it('reads each value with a 30 s limit, one attempt per probe of its poll', async () => {
    sshRun
      .mockResolvedValueOnce(CONFIG_CANARY_SECRET)
      .mockResolvedValueOnce(OAUTH_CANARY_CLIENT_ID);
    const results = await runConfigCanaryChecks(IP, KEY, 'proj', true);
    expect(results.map((r) => r.status)).toEqual(['pass', 'pass']);
    expect(sshRun.mock.calls).toEqual([
      callFor('docker exec proj-app printenv STRIPE_SECRET_KEY 2>/dev/null || true', 30_000, false),
      callFor('docker exec proj-app printenv GOOGLE_CLIENT_ID 2>/dev/null || true', 30_000, false),
    ]);
  });

  it('lets the ssh error through as thrown: a connect timeout ends the poll at once', async () => {
    // The runner's message carries its argv, ConnectTimeout option included;
    // only ssh's own "connect to host" line condemns the host.
    sshRun.mockRejectedValue(
      Object.assign(
        new Error(
          `Command failed: ssh -i <key> -o ConnectTimeout=10 -- root@${IP} bash -c x\n` +
            `ssh: connect to host ${IP} port 22: Connection timed out`,
        ),
        {
          status: 255,
          stdout: '',
          stderr: `ssh: connect to host ${IP} port 22: Connection timed out`,
        },
      ),
    );
    const results = await runConfigCanaryChecks(IP, KEY, 'proj', true);
    expect(results.map((r) => r.status)).toEqual(['fail', 'fail']);
    expect(results[0].details).toMatchObject({ sshUnreachable: true });
    // One attempt for the first value; the second is not tried on a dead host.
    expect(sshRun).toHaveBeenCalledTimes(1);
  });
});

describe('backup-evidence.ts runBackupEvidenceChecks', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'checks-ssh-exec-'));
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

  const run = () =>
    runBackupEvidenceChecks({
      masterIp: IP,
      sshKeyPath: KEY,
      projectDir: dir,
      projectName: 'proj',
      envPrefix: 'prod',
      isCompose: true,
      phase: 'verify-deploy',
    });

  it('runs the probe through the runner with a 60 s limit', async () => {
    sshRun.mockResolvedValue('WAL_SWITCH=skip:no-backup-target');
    const results = await run();
    expect(results.map((r) => r.status)).toEqual(['skip', 'skip']);
    expect(sshRun).toHaveBeenCalledTimes(1);
    const [ip, key, argv, opts] = sshRun.mock.calls[0];
    expect([ip, key]).toEqual([IP, KEY]);
    expect(argv.slice(0, 2)).toEqual(['bash', '-c']);
    expect(argv[2]).toContain('docker compose exec -T db');
    expect(opts).toEqual({ timeout: 60_000, input: '', transportRetry: true });
  });

  it('lets the ssh error through as thrown, so the failure names exit and stderr', async () => {
    sshRun.mockRejectedValue(
      exitError(255, '', 'ssh: connect to host port 22: Connection refused'),
    );
    const [archived, prefix] = await run();
    expect(archived.status).toBe('fail');
    expect(archived.errorMessage).toContain(
      'exit 255: ssh: connect to host port 22: Connection refused',
    );
    expect(prefix.status).toBe('skip');
  });
});
