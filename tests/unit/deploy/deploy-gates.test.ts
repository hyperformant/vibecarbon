/**
 * Every tier's last gates are one definition each (effects/gates.js), run as
 * the same plan steps: verify-health, then verify-tls, then snapshot-tls.
 * What each asks is its runtime's: the app on the role primary over SSH
 * (compose, compose-ha), or the public URL (k8s, k8s-ha); the compose
 * server's acme.json, or the serving cluster's Secret/vibecarbon-tls.
 *
 * verify-tls on every tier: verify-tls-ready.test.ts. The k8s snapshot's
 * own rules (serials, re-issue check): k8s-tls-phase.test.ts.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempDir } from '../../_shared/temp-dir.js';

const H = vi.hoisted(() => ({
  appHealth: vi.fn(),
  composeSnap: vi.fn(async (..._args: unknown[]) => {}),
  fetch: vi.fn(),
  run: vi.fn(async (..._args: unknown[]) => ''),
  k8sSnap: vi.fn(async (..._args: unknown[]) => ({ ok: true, serial: 'AB01' })),
  reissue: vi.fn(async (..._args: unknown[]) => {}),
  spins: [] as string[],
}));

vi.mock('../../../src/lib/deploy/compose/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  verifyAppHealth: H.appHealth,
}));
vi.mock('../../../src/lib/deploy/compose/tls-restore.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  snapshotComposeTlsNow: H.composeSnap,
}));
vi.mock('../../../src/lib/deploy/public-domain-probe.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  fetchPublicDomain: H.fetch,
  publicCurlResolveArgs: async () => [],
}));
vi.mock('../../../src/lib/command.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  runCommandAsync: H.run,
}));
vi.mock('../../../src/lib/deploy/k8s/index.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  k8sTlsIdentity: () => ({ dnsNames: ['app.example.com'], ca: 'prod' }),
  snapshotK8sTlsSecret: H.k8sSnap,
  checkReissueAfterRestore: H.reissue,
  liveK8sTlsSecretSerial: async () => null,
  // A runner that names the kubeconfig it would read.
  quietKubectl: (env: Record<string, string>) =>
    Object.assign(async () => '', { kubeconfig: env.KUBECONFIG }),
}));
// The served serial a trusted snapshot compares: never a real handshake here.
vi.mock('../../../src/lib/deploy/tls-ready.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  probeTlsTrustOnce: async () => ({ trusted: true, serialNumber: null }),
}));
vi.mock('../../../src/lib/cli/progress.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  spinner: () => ({
    start: (m: string) => H.spins.push(`start ${m}`),
    stop: (m: string) => H.spins.push(`stop ${m}`),
    error: (m: string) => H.spins.push(`error ${m}`),
    message: () => {},
  }),
  progressLog: () => {},
}));

const p = await import('@clack/prompts');
const { EFFECTS } = await import('../../../src/lib/deploy/effects/index.js');
const { planDeploy } = await import('../../../src/lib/deploy/plan/deploy-plan.js');
const { runPlan } = await import('../../../src/lib/deploy/plan/runner.js');

const DOMAIN = 'app.example.com';
const UNHEALTHY = {
  healthy: false,
  status: 'fail',
  details: 'Health probe failed after 9 attempts (last status: fail)',
};

/** Each tier's ctx as the orchestrator hands its plan (deployCtx and the tier's own keys). */
function tierCtx(tier: string, over: Record<string, unknown> = {}) {
  const base = {
    tier,
    domain: DOMAIN,
    dnsProvider: 'hetzner',
    environment: 'prod',
    projectConfig: { projectName: 'proj' },
    sshKeyPath: '/k',
    s3Config: { accessKey: 'AK', secretKey: 'SK', endpoint: 'https://s3', region: 'eu' },
    backupS3Config: { bucket: 'proj-backups', region: 'nbg1', endpoint: 'https://nbg1.s3' },
  };
  const own: Record<string, Record<string, unknown>> = {
    compose: { serverIp: '10.0.0.1', envConfig: {} },
    'compose-ha': { primary: { ip: '10.0.0.1' }, standby: { ip: '10.0.0.2' }, envConfig: {} },
    k8s: {
      envConfig: { deployMode: 'kubernetes' },
      primaryResult: { masterIp: '10.0.0.1', tlsRestoredAt: '2026-11-01T10:00:05Z' },
    },
    'k8s-ha': {
      // After a failover: the standby stack serves.
      envConfig: {
        deployMode: 'kubernetes',
        secondaryRegion: 'hel1',
        ha: {
          enabled: true,
          primary: { stack: 'prod-standby' },
          standby: { stack: 'prod-primary' },
        },
      },
      primaryResult: { masterIp: '10.0.0.1', tlsRestoredAt: '2026-11-01T10:00:05Z' },
    },
  };
  return { ...base, ...own[tier], ...over } as Record<string, unknown>;
}

let dir = '';
let exit: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  dir = createTempDir('vc-deploy-gates-');
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  H.spins.length = 0;
  for (const fn of [H.appHealth, H.composeSnap, H.fetch, H.run, H.k8sSnap, H.reissue]) {
    fn.mockClear();
  }
  exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
    throw new Error(`process.exit(${code})`);
  }) as never);
  error = vi.spyOn(p.log, 'error').mockImplementation(() => {});
  warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
  vi.spyOn(p.log, 'info').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('verify-health: compose and compose-ha ask the app on the role primary', () => {
  it.each([
    ['compose', '10.0.0.1'],
    ['compose-ha', '10.0.0.1'],
  ])('%s: probes %s over SSH and says the app serves', async (tier, ip) => {
    H.appHealth.mockResolvedValue({ healthy: true, status: '200', details: '' });
    await EFFECTS.verifyHealth(tierCtx(tier));
    expect(H.appHealth).toHaveBeenCalledTimes(1);
    expect(H.appHealth).toHaveBeenCalledWith(ip, '/k', 'proj', { domain: DOMAIN });
    expect(H.fetch).not.toHaveBeenCalled();
    expect(H.spins).toEqual([
      'start Waiting for app to start serving requests',
      'stop App is serving requests (HTTP 200)',
    ]);
  });

  it('an unhealthy app fails both tiers the same way: one error, a throw, never an exit', async () => {
    // A throw lets the deploy's finally blocks run (the bundle's removal, the
    // deploy log's flush); the CLI's entry handler exits 1 on it.
    const seen: Record<string, unknown> = {};
    for (const tier of ['compose', 'compose-ha']) {
      H.spins.length = 0;
      error.mockClear();
      H.appHealth.mockResolvedValue(UNHEALTHY);
      await expect(EFFECTS.verifyHealth(tierCtx(tier))).rejects.toThrow(
        /^App health probe failed: status fail$/,
      );
      seen[tier] = { spins: [...H.spins], errors: error.mock.calls.map((c) => c[0]) };
    }
    expect(exit).not.toHaveBeenCalled();
    expect(seen['compose-ha']).toEqual(seen.compose);
    expect(seen.compose).toEqual({
      spins: [
        'start Waiting for app to start serving requests',
        'error App not serving requests (status: fail)',
      ],
      errors: [`Deploy produced an unhealthy app (probe status: fail):\n${UNHEALTHY.details}`],
    });
  });

  it('a probe that throws stops the spinner and rethrows', async () => {
    H.appHealth.mockRejectedValue(new Error('ssh: connection refused'));
    await expect(EFFECTS.verifyHealth(tierCtx('compose-ha'))).rejects.toThrow(
      'ssh: connection refused',
    );
    expect(H.spins.at(-1)).toBe('error App health probe errored');
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('verify-health: k8s and k8s-ha ask the public URL', () => {
  it.each(['k8s', 'k8s-ha'])(
    '%s: probes https://<domain>/api/health without verification',
    async (tier) => {
      H.fetch.mockResolvedValue({ ok: true, status: 200 });
      await EFFECTS.verifyHealth(tierCtx(tier));
      expect(H.appHealth).not.toHaveBeenCalled();
      expect(H.fetch).toHaveBeenCalledTimes(1);
      const [url, , opts] = H.fetch.mock.calls[0] as [string, unknown, Record<string, unknown>];
      expect(url).toBe(`https://${DOMAIN}/api/health`);
      expect(opts).toEqual({ verifyTls: false });
      expect(H.spins[0]).toMatch(/^start Probing .*app\.example\.com\/api\/health/);
      expect(H.spins.at(-1)).toBe('stop App is serving requests (HTTP 200)');
    },
  );

  it.each(['k8s', 'k8s-ha'])(
    '%s without a domain: nothing to probe, nothing printed',
    async (tier) => {
      await EFFECTS.verifyHealth(tierCtx(tier, { domain: null }));
      expect(H.fetch).not.toHaveBeenCalled();
      expect(H.spins).toEqual([]);
    },
  );

  it('a public probe that never reaches 2xx throws with its reason after a cluster dump, never exits', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    H.fetch.mockResolvedValue({ ok: false, status: 503 });
    const gate = EFFECTS.verifyHealth(tierCtx('k8s-ha'));
    const settled = expect(gate).rejects.toThrow(
      /^Public health probe failed: last HTTP status 503 after \d+ attempts over 1200s$/,
    );
    await vi.advanceTimersByTimeAsync(1_200_000);
    await settled;
    expect(exit).not.toHaveBeenCalled();
    expect(H.spins.at(-1)).toMatch(
      /^stop Public health probe failed against .*; last HTTP status 503/,
    );
    expect(String(error.mock.calls[0][0])).toMatch(
      /^Deploy completed but the app is not serving traffic\.\n[\s\S]*--- DNS \(dig \+short app\.example\.com\) ---/,
    );
    // The reason is the last line on stdout too, for the e2e runner's tail.
    expect(String(log.mock.calls.at(-1)?.[0])).toMatch(
      /FAIL: public health probe never reached 2xx; last HTTP status 503/,
    );
  });
});

describe('snapshot-tls: what each runtime saves', () => {
  it.each([
    ['compose', '10.0.0.1'],
    ['compose-ha', '10.0.0.1'],
  ])("%s: the role primary's acme.json (%s)", async (tier, ip) => {
    await EFFECTS.snapshotTls(tierCtx(tier));
    expect(H.composeSnap).toHaveBeenCalledWith({ ip, sshKeyPath: '/k', projectName: 'proj' });
    expect(H.k8sSnap).not.toHaveBeenCalled();
  });

  it('compose: a failed snapshot is one warning, never a throw', async () => {
    H.composeSnap.mockRejectedValueOnce(new Error('ssh timed out'));
    await expect(EFFECTS.snapshotTls(tierCtx('compose-ha'))).resolves.toBeUndefined();
    expect(String(warn.mock.calls[0][0])).toMatch(
      /^TLS certificate snapshot not saved \(ssh timed out\)\. The deploy still succeeded/,
    );
  });

  it.each([
    ['k8s', 'prod'],
    ['k8s-ha', 'prod-standby'],
  ])(
    "%s: the serving cluster's Secret (kubeconfig-%s), and the re-issue check",
    async (tier, stack) => {
      mkdirSync(join(dir, '.vibecarbon'));
      for (const s of ['prod', 'prod-primary', 'prod-standby']) {
        if (tier === 'k8s' ? s === 'prod' : s !== 'prod') {
          writeFileSync(join(dir, '.vibecarbon', `kubeconfig-${s}`), '');
        }
      }
      await EFFECTS.snapshotTls(tierCtx(tier));
      expect(H.composeSnap).not.toHaveBeenCalled();
      expect(H.k8sSnap).toHaveBeenCalledTimes(1);
      expect(H.k8sSnap.mock.calls[0][0]).toMatchObject({
        projectName: 'proj',
        envName: 'prod',
        ca: 'prod',
        s3Config: { bucket: 'proj-backups', region: 'nbg1', endpoint: 'https://nbg1.s3' },
      });
      // The restore this deploy made on the serving cluster is checked for a re-issue.
      expect(H.reissue).toHaveBeenCalledTimes(1);
      expect(H.reissue.mock.calls[0][0]).toMatchObject({
        restoredAt: '2026-11-01T10:00:05Z',
        environment: 'prod',
      });
      // Both read the serving cluster's kubeconfig.
      const kubeconfig = join(dir, '.vibecarbon', `kubeconfig-${stack}`);
      const read = (call: unknown[]) =>
        ((call[0] as Record<string, unknown>).runKubectl as unknown as { kubeconfig: string })
          .kubeconfig;
      expect(read(H.k8sSnap.mock.calls[0])).toBe(kubeconfig);
      expect(read(H.reissue.mock.calls[0])).toBe(kubeconfig);
      expect(warn).not.toHaveBeenCalled();
    },
  );
});

/**
 * compose-ha gained the health gate (it had none): an unhealthy primary now
 * fails its deploy at verify-health, before the TLS gate and before
 * finalize-config marks the environment deployed.
 */
describe('compose-ha: the plan fails the deploy on an unhealthy primary', () => {
  it('stops at verify-health with compose’s error and message; nothing after it runs', async () => {
    H.appHealth.mockResolvedValue(UNHEALTHY);
    const ran: string[] = [];
    const steps = planDeploy('compose-ha');
    const stubs = Object.fromEntries(
      steps
        .filter((s) => s.effect !== 'verifyHealth')
        .map((s) => [s.effect, async () => void ran.push(s.name)]),
    );
    await expect(
      runPlan(steps, tierCtx('compose-ha'), { ...stubs, verifyHealth: EFFECTS.verifyHealth }),
    ).rejects.toThrow(/^\[step:verify-health\] App health probe failed: status fail$/);
    expect(exit).not.toHaveBeenCalled();
    expect(H.appHealth).toHaveBeenCalledWith('10.0.0.1', '/k', 'proj', { domain: DOMAIN });
    expect(error.mock.calls.map((c) => c[0])).toEqual([
      `Deploy produced an unhealthy app (probe status: fail):\n${UNHEALTHY.details}`,
    ]);
    // Everything before it ran (or was when-skipped), nothing after it did.
    const names = steps.map((s) => s.name);
    const gate = names.indexOf('verify-health');
    expect(ran).toContain('verify-streaming');
    expect(ran.every((n) => names.indexOf(n) < gate)).toBe(true);
    for (const after of ['verify-tls', 'snapshot-tls', 'setup-backup-cron', 'finalize-config']) {
      expect(ran).not.toContain(after);
    }
  });
});
