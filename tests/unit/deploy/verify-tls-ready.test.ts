/**
 * Every tier's verify-tls effect (effects/gates.js) reports the TLS state
 * instead of failing the deploy (a deploy reports its TLS state; it does not
 * wait out a CA). It looks for a trusted apex certificate for the first-look
 * budget, then sets ctx.tlsState, which the orchestrator persists as
 * envConfig.tls. A pending state is one warning naming the reason and
 * `vibecarbon status`; the compose server's tls-retry cron, or cert-manager on
 * k8s, finishes issuance in the background.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempDir } from '../../_shared/temp-dir.js';

const H = vi.hoisted(() => ({
  wait: vi.fn(),
  ssh: vi.fn(async () => 'time="..." level=error msg="unable to obtain ACME certificate"'),
  cron: vi.fn(async (..._args: unknown[]) => {}),
  // k8s: the cluster's issuer, its ACME watchdog and the kubectl it runs.
  identity: vi.fn(() => ({
    issuerName: 'letsencrypt-staging',
    dnsNames: ['app.example.com'],
    ca: 'staging',
  })),
  watchdog: vi.fn(async () => ({ action: 'none' })),
  makeWatchdog: vi.fn(),
  run: vi.fn(async (..._args: unknown[]) => ''),
}));

vi.mock('../../../src/lib/deploy/k8s/index.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    k8sTlsIdentity: H.identity,
    createAcmeIssuanceWatchdog: (opts: unknown) => {
      H.makeWatchdog(opts);
      return H.watchdog;
    },
  };
});

vi.mock('../../../src/lib/command.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, runCommandAsync: H.run };
});

vi.mock('../../../src/lib/deploy/tls-ready.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, waitForTrustedTls: H.wait };
});

// A silent spinner: the effect drives it, the test reads the warning.
vi.mock('../../../src/lib/cli/progress.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    spinner: () => ({ start: () => {}, message: () => {}, stop: () => {} }),
  };
});

vi.mock('../../../src/lib/deploy/compose/index.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, sshRunAsync: H.ssh, setupComposeBackupCron: H.cron };
});

const p = await import('@clack/prompts');
const { EFFECTS } = await import('../../../src/lib/deploy/effects/index.js');
const { TLS_FIRST_LOOK_BUDGET_MS, TLS_READY_MANUAL_BUDGET_MS } = await import(
  '../../../src/lib/deploy/tls-ready.js'
);

const ctx = (over: Record<string, unknown> = {}) =>
  ({
    domain: 'app.example.com',
    dnsProvider: 'hetzner',
    sshKeyPath: '/k',
    serverIp: '10.0.0.1',
    projectConfig: { projectName: 'myapp' },
    ...over,
  }) as Record<string, unknown> & { tlsState?: Record<string, unknown> };

let warn: ReturnType<typeof vi.spyOn>;
let exit: ReturnType<typeof vi.spyOn>;
const savedCa = process.env.ACME_CA_SERVER;

beforeEach(() => {
  H.wait.mockReset();
  H.ssh.mockClear();
  warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
  exit = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('process.exit called');
  }) as never);
});

afterEach(() => {
  warn.mockRestore();
  exit.mockRestore();
  if (savedCa === undefined) delete process.env.ACME_CA_SERVER;
  else process.env.ACME_CA_SERVER = savedCa;
});

describe('verifyTlsReady: untrusted on managed DNS', () => {
  beforeEach(() => {
    process.env.ACME_CA_SERVER = 'https://acme-staging-v02.api.letsencrypt.org/directory';
    H.wait.mockResolvedValue({
      trusted: false,
      reason: 'self-signed certificate',
      served: { subject: 'TRAEFIK DEFAULT CERT', issuer: 'TRAEFIK DEFAULT CERT' },
    });
  });

  it('waits the first-look budget, not the old 480s', async () => {
    await EFFECTS.verifyTlsReady(ctx());
    expect(H.wait).toHaveBeenCalledWith(
      'app.example.com',
      expect.objectContaining({ budgetMs: TLS_FIRST_LOOK_BUDGET_MS }),
    );
  });

  it('warns once: TLS pending, the reason and `vibecarbon status`', async () => {
    await EFFECTS.verifyTlsReady(ctx());
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = String(warn.mock.calls[0][0]);
    expect(msg).toContain('TLS pending');
    expect(msg).toContain('self-signed certificate');
    expect(msg).toContain('`vibecarbon status`');
    // The Traefik log tail travels with the warning, as it did with the abort.
    expect(msg).toContain('unable to obtain ACME certificate');
  });

  it('records a pending state with the CA the server .env carries', async () => {
    const c = ctx();
    await EFFECTS.verifyTlsReady(c);
    expect(c.tlsState).toMatchObject({
      state: 'pending',
      reason: 'self-signed certificate',
      ca: 'staging',
    });
    expect(Number.isNaN(Date.parse(String(c.tlsState?.checkedAt)))).toBe(false);
  });

  it('never exits or throws: the deploy finishes', async () => {
    await expect(EFFECTS.verifyTlsReady(ctx())).resolves.toBeUndefined();
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('verifyTlsReady: trusted', () => {
  it('records trusted on the prod CA, with no warning', async () => {
    delete process.env.ACME_CA_SERVER;
    H.wait.mockResolvedValue({ trusted: true, elapsedMs: 4_000 });
    const c = ctx();
    await EFFECTS.verifyTlsReady(c);
    expect(c.tlsState).toMatchObject({ state: 'trusted', ca: 'prod' });
    expect(c.tlsState).not.toHaveProperty('reason');
    expect(warn).not.toHaveBeenCalled();
    expect(H.ssh).not.toHaveBeenCalled();
  });
});

describe('verifyTlsReady: manual DNS', () => {
  it('keeps the short courtesy window and records pending', async () => {
    H.wait.mockResolvedValue({ trusted: false, reason: 'getaddrinfo ENOTFOUND', served: null });
    const c = ctx({ dnsProvider: 'manual' });
    await EFFECTS.verifyTlsReady(c);
    expect(H.wait).toHaveBeenCalledWith(
      'app.example.com',
      expect.objectContaining({ budgetMs: TLS_READY_MANUAL_BUDGET_MS }),
    );
    expect(c.tlsState).toMatchObject({ state: 'pending', reason: 'getaddrinfo ENOTFOUND' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('TLS pending');
  });

  it('says the retries run for 24 hours once DNS points here, then a deploy restarts them', async () => {
    H.wait.mockResolvedValue({ trusted: false, reason: 'getaddrinfo ENOTFOUND', served: null });
    await EFFECTS.verifyTlsReady(ctx({ dnsProvider: 'manual', environment: 'prod' }));
    const msg = String(warn.mock.calls[0][0]);
    expect(msg).toContain('every 30 minutes for 24 hours');
    expect(msg).toContain('Once app.example.com points at this server');
    // The command on its own indented line, nothing glued to it.
    expect(msg.split('\n')).toContain('  vibecarbon deploy prod');
  });
});

describe('verifyTlsReady: compose-ha', () => {
  it("names the cause from the role primary's Traefik log", async () => {
    H.wait.mockResolvedValue({ trusted: false, reason: 'self-signed certificate', served: null });
    const c = ctx({ serverIp: undefined, primary: { ip: '1.1.1.1' }, standby: { ip: '2.2.2.2' } });
    await EFFECTS.verifyTlsReady(c);
    expect(H.ssh).toHaveBeenCalledTimes(1);
    expect((H.ssh.mock.calls[0] as unknown[])[0]).toBe('1.1.1.1');
    expect(c.tlsState).toMatchObject({ state: 'pending' });
  });
});

/**
 * k8s and k8s-ha run the same look: the first-look budget (the health gate
 * already reached the domain), the ACME watchdog on the serving cluster, the
 * issuer's CA, and cert-manager as the one who retries.
 */
describe.each(['k8s', 'k8s-ha'])('verifyTlsReady: %s', (tier) => {
  let dir = '';
  /** The serving cluster's stack: single k8s's, or the role primary after a failover. */
  const serving = tier === 'k8s' ? 'prod' : 'prod-standby';
  const envConfig =
    tier === 'k8s'
      ? { deployMode: 'kubernetes' }
      : {
          deployMode: 'kubernetes',
          ha: {
            enabled: true,
            primary: { stack: 'prod-standby' },
            standby: { stack: 'prod-primary' },
          },
          secondaryRegion: 'hel1',
        };
  const k8sCtx = (over: Record<string, unknown> = {}) =>
    ctx({ tier, environment: 'prod', envConfig, serverIp: undefined, ...over });
  const kubeconfig = (stack: string) => join(dir, '.vibecarbon', `kubeconfig-${stack}`);

  beforeEach(() => {
    dir = createTempDir('vc-verify-tls-k8s-');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    mkdirSync(join(dir, '.vibecarbon'));
    // The tier's own files; on k8s-ha both sides', and the look must pick the serving one.
    for (const stack of tier === 'k8s' ? ['prod'] : ['prod-primary', 'prod-standby']) {
      writeFileSync(kubeconfig(stack), '');
    }
    H.makeWatchdog.mockClear();
    H.run.mockClear();
  });
  afterEach(() => {
    vi.mocked(process.cwd).mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it('looks for the first-look budget, even on manual DNS', async () => {
    H.wait.mockResolvedValue({ trusted: true, elapsedMs: 1_000 });
    await EFFECTS.verifyTlsReady(k8sCtx({ dnsProvider: 'manual' }));
    expect(H.wait).toHaveBeenCalledWith(
      'app.example.com',
      expect.objectContaining({ budgetMs: TLS_FIRST_LOOK_BUDGET_MS }),
    );
  });

  it("runs the ACME watchdog against the serving cluster's kubeconfig", async () => {
    H.wait.mockResolvedValue({ trusted: true, elapsedMs: 1_000 });
    await EFFECTS.verifyTlsReady(k8sCtx());
    const [, opts] = H.wait.mock.calls[0] as [string, Record<string, unknown>];
    expect(opts.onPoll).toBe(H.watchdog);
    const { runKubectl } = H.makeWatchdog.mock.calls[0][0] as {
      runKubectl: (argv: string[]) => Promise<string>;
    };
    await runKubectl(['get', 'orders']);
    expect((H.run.mock.calls[0] as unknown[])[0]).toEqual([
      'kubectl',
      '--kubeconfig',
      kubeconfig(serving),
      'get',
      'orders',
    ]);
  });

  it('no kubeconfig on disk: the look runs without a watchdog', async () => {
    rmSync(join(dir, '.vibecarbon'), { recursive: true, force: true });
    H.wait.mockResolvedValue({ trusted: true, elapsedMs: 1_000 });
    await EFFECTS.verifyTlsReady(k8sCtx());
    const [, opts] = H.wait.mock.calls[0] as [string, Record<string, unknown>];
    expect(opts.onPoll).toBeUndefined();
    expect(H.makeWatchdog).not.toHaveBeenCalled();
  });

  it("trusted: records the issuer's CA, with no warning", async () => {
    H.wait.mockResolvedValue({ trusted: true, elapsedMs: 1_000 });
    const c = k8sCtx();
    await EFFECTS.verifyTlsReady(c);
    expect(c.tlsState).toMatchObject({ state: 'trusted', ca: 'staging' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('pending: one warning that names cert-manager, no server log read, no exit', async () => {
    H.wait.mockResolvedValue({
      trusted: false,
      reason: 'order errored: 403 orderNotReady',
      served: { subject: 'TRAEFIK DEFAULT CERT', issuer: 'TRAEFIK DEFAULT CERT' },
    });
    const c = k8sCtx();
    await EFFECTS.verifyTlsReady(c);
    expect(c.tlsState).toMatchObject({
      state: 'pending',
      reason: 'order errored: 403 orderNotReady',
      ca: 'staging',
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = String(warn.mock.calls[0][0]);
    expect(msg).toMatch(/^TLS pending: app\.example\.com does not serve a trusted certificate yet/);
    expect(msg).toContain('order errored: 403 orderNotReady');
    expect(msg).toContain('cert-manager keeps retrying issuance');
    expect(msg).toContain('`vibecarbon status`');
    expect(msg).not.toContain('Traefik/ACME log tail');
    expect(msg).not.toContain('port 80');
    expect(msg).not.toContain('vibecarbon deploy prod');
    expect(msg).not.toContain('\u2014');
    expect(H.ssh).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('the retry cron gets the apex', () => {
  beforeEach(() => H.cron.mockClear());

  it('compose: setupBackupCron passes ctx.domain', async () => {
    await EFFECTS.setupBackupCron(ctx({ backupConfig: { schedule: '0 2 * * *' } }));
    expect(H.cron).toHaveBeenCalledWith(
      '10.0.0.1',
      '/k',
      'myapp',
      { schedule: '0 2 * * *' },
      { domain: 'app.example.com' },
    );
  });

  it('compose-ha: both nodes get it', async () => {
    await EFFECTS.setupBackupCron(
      ctx({
        primary: { ip: '1.1.1.1' },
        standby: { ip: '2.2.2.2' },
        onProgress: () => {},
      }),
    );
    expect(H.cron.mock.calls.map((c) => [c[0], c[4]])).toEqual([
      ['1.1.1.1', { domain: 'app.example.com' }],
      ['2.2.2.2', { domain: 'app.example.com' }],
    ]);
  });

  it('a failed install is a warning naming the server, and the other server still gets its cron', async () => {
    H.cron.mockImplementationOnce(async () => {
      throw new Error('crontab: permission denied');
    });
    await EFFECTS.setupBackupCron(
      ctx({ primary: { ip: '1.1.1.1' }, standby: { ip: '2.2.2.2' }, onProgress: () => {} }),
    );
    expect(H.cron.mock.calls.map((c) => c[0])).toEqual(['1.1.1.1', '2.2.2.2']);
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      'Scheduled backup cron install failed on primary 1.1.1.1 (deploy still succeeded): crontab: permission denied',
    ]);
  });

  it('compose: a failed install is the same warning, naming no role', async () => {
    H.cron.mockImplementationOnce(async () => {
      throw new Error('crontab: permission denied');
    });
    await EFFECTS.setupBackupCron(ctx());
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      'Scheduled backup cron install failed (deploy still succeeded): crontab: permission denied',
    ]);
  });
});
