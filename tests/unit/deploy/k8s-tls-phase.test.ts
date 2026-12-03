/**
 * The k8s side of every tier's gates (effects/gates.js).
 *
 * Health gate: is the app reachable and healthy from the public internet? TLS
 * verification is off for this probe only (the trust verdict is the TLS
 * gate's), SNI is pinned to the domain and resolution stays on public DNS.
 * Its 20 minute budget and its hard failure are unchanged.
 *
 * TLS gate: the look every tier runs (verify-tls-ready.test.ts covers it on
 * k8s, with the ACME watchdog). A trusted k8s domain then saves a snapshot
 * from the serving cluster (snapshot-tls, snapshotK8sTls, here).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRepoFile, stripComments } from '../../_shared/source-files.js';
import { loadSourceTree, maskSource } from '../helpers/runtime-reach-walk.js';
import { expectNoKeyLeak } from './_no-key-leak.ts';
import { k8sSecretJson } from './_tls-fixtures.ts';

const p = await import('@clack/prompts');
const { snapshotK8sTls } = await import('../../../src/lib/deploy/effects/gates.js');
const { publicProbeConnect } = await import('../../../src/lib/deploy/public-domain-probe.js');

const GATES = readRepoFile('src/lib/deploy/effects/gates.js');
const SRC = readRepoFile('src/lib/deploy/orchestrator.js');

const DOMAIN = 'app.example.com';
const IDENTITY = {
  issuerName: 'letsencrypt-staging',
  dnsNames: [DOMAIN, `*.${DOMAIN}`],
  ca: 'staging',
};
// The uploads bucket's store, and the backups bucket in another region: the
// snapshot goes to the backups bucket at ITS endpoint (an environment an older
// CLI put in another region's bucket keeps it there).
const S3 = { accessKey: 'AK', secretKey: 'SK', endpoint: 'https://s3', region: 'eu' };
const BACKUPS = { bucket: 'proj-backups', region: 'nbg1', endpoint: 'https://nbg1.s3' };

function harness() {
  const snapshot = vi.fn(async () => ({ ok: true, serial: 'AB01' }));
  // What the domain serves and what Secret/vibecarbon-tls holds: the same
  // certificate unless a test says otherwise.
  const servedSerial = vi.fn(async (): Promise<string | null> => 'AB01');
  const secretSerial = vi.fn(async (): Promise<string | null> => 'AB01');
  const kubectlFor = vi.fn((kubeconfig: string) => {
    const run = vi.fn(async () => '');
    Object.assign(run, { kubeconfig });
    return run;
  });
  const deps = {
    snapshot,
    kubectlFor,
    identity: vi.fn(() => IDENTITY),
    kubeconfigExists: vi.fn(() => true),
    servedSerial,
    secretSerial,
  };
  return { deps, snapshot, kubectlFor, servedSerial, secretSerial };
}

const ARGS = {
  domain: DOMAIN,
  environment: 'prod',
  projectName: 'proj',
  kubeconfig: '/proj/.vibecarbon/kubeconfig-prod-primary',
  s3Config: S3,
  backupS3Config: BACKUPS,
};

let warn: ReturnType<typeof vi.spyOn>;
let info: ReturnType<typeof vi.spyOn>;
let exit: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
  info = vi.spyOn(p.log, 'info').mockImplementation(() => {});
  exit = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('process.exit called');
  }) as never);
});
afterEach(() => {
  warn.mockRestore();
  info.mockRestore();
  exit.mockRestore();
});

describe('health gate', () => {
  it('turns TLS verification off, pins SNI to the domain, keeps public DNS', () => {
    const off = publicProbeConnect(DOMAIN, { verifyTls: false });
    expect(off.rejectUnauthorized).toBe(false);
    expect(off.servername).toBe(DOMAIN);
    expect(typeof off.lookup).toBe('function');
  });

  it('verification stays on by default', () => {
    const on = publicProbeConnect(DOMAIN, {});
    expect(on.rejectUnauthorized).toBeUndefined();
    expect(on.servername).toBe(DOMAIN);
    expect(typeof on.lookup).toBe('function');
  });

  it('the k8s health probe keeps its 20 minute budget and runs without verification or watchdog', () => {
    const gate = GATES.slice(GATES.indexOf('async function verifyHealth('));
    expect(gate.slice(0, gate.indexOf('\n}\n'))).toMatch(
      /probePublicHealth\(ctx\.domain, \{ timeoutMs: 1_200_000, verifyTls: false \}\)/,
    );
    // The probe has no watchdog hook: the TLS gate owns the ACME watchdog.
    const probe = GATES.slice(GATES.indexOf('async function probePublicHealth('));
    expect(probe.slice(0, probe.indexOf('\n}\n'))).not.toMatch(/onPoll/);
  });

  it('the snapshot and the watchdog read the serving cluster kubeconfig', () => {
    expect(GATES).toMatch(
      /const servingKubeconfig = \(ctx\) =>\s*resolveKubeconfigPath\(process\.cwd\(\), ctx\.environment, ctx\.envConfig\)\.path;/,
    );
    const snap = GATES.slice(GATES.indexOf('async function snapshotTls('));
    expect(snap.slice(0, snap.indexOf('\n}\n'))).toMatch(/kubeconfig: servingKubeconfig\(ctx\),/);
  });

  it('the only verification opt-out of the public probe is the verifyTls: false branch', () => {
    // The probe's socket options live in public-domain-probe.js, the one path
    // every probe of the app's domain takes; the gates and the orchestrator have none.
    expect(SRC.match(/rejectUnauthorized/g) ?? []).toHaveLength(0);
    expect(GATES.match(/rejectUnauthorized/g) ?? []).toHaveLength(0);
    const probeSrc = readRepoFile('src/lib/deploy/public-domain-probe.js');
    expect(probeSrc.match(/rejectUnauthorized/g) ?? []).toHaveLength(1);
    expect(probeSrc).toMatch(/if \(verifyTls === false\) \{[^}]*rejectUnauthorized = false/);
  });
});

describe('census: the verification opt-out is passed exactly once in src/', () => {
  it('`verifyTls: false` appears once as code (the k8s health gate), comments and strings aside', () => {
    const hits = loadSourceTree('src').flatMap((f) =>
      (maskSource(f.src).match(/verifyTls:\s*false/g) ?? []).map(() => f.path),
    );
    expect(hits).toEqual(['src/lib/deploy/effects/gates.js']);
  });
});

describe('snapshot-tls on k8s (snapshotK8sTls)', () => {
  it('snapshots the serving cluster once, to the backups bucket at its own endpoint', async () => {
    const h = harness();
    await snapshotK8sTls({ ...ARGS, deps: h.deps });
    expect(h.snapshot).toHaveBeenCalledTimes(1);
    const [snapArgs] = h.snapshot.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(snapArgs).toMatchObject({
      projectName: 'proj',
      envName: 'prod',
      ca: 'staging',
      dnsNames: IDENTITY.dnsNames,
      s3Config: {
        accessKey: 'AK',
        secretKey: 'SK',
        bucket: 'proj-backups',
        region: 'nbg1',
        endpoint: 'https://nbg1.s3',
      },
    });
    // Never the uploads store's host or region.
    const written = snapArgs.s3Config as Record<string, unknown>;
    expect(written.endpoint).not.toBe(S3.endpoint);
    expect(written.region).not.toBe(S3.region);
    expect((snapArgs.runKubectl as unknown as { kubeconfig: string }).kubeconfig).toBe(
      ARGS.kubeconfig,
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('a saved snapshot names the serial it saved', async () => {
    const h = harness();
    await snapshotK8sTls({ ...ARGS, deps: h.deps });
    expect(info.mock.calls.map((c) => String(c[0]))).toContain(
      'TLS certificate snapshot saved (serial AB01).',
    );
  });

  it('one certificate per name: a served serial other than the live Secret is one warning', async () => {
    const h = harness();
    h.servedSerial.mockResolvedValue('CD02');
    await snapshotK8sTls({ ...ARGS, deps: h.deps });
    expect(h.servedSerial).toHaveBeenCalledWith(DOMAIN);
    expect(
      (h.secretSerial.mock.calls[0] as unknown as [{ kubeconfig: string }])[0].kubeconfig,
    ).toBe(ARGS.kubeconfig);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('app.example.com serves certificate serial CD02');
    expect(line).toContain('Secret vibecarbon-tls holds serial AB01');
    expect(line).toContain('`vibecarbon diagnose prod`');
    expect(line).not.toContain('—');
  });

  it('serials compare by value, whatever their spelling', async () => {
    const h = harness();
    h.servedSerial.mockResolvedValue('00:ab:01');
    await snapshotK8sTls({ ...ARGS, deps: h.deps });
    expect(warn).not.toHaveBeenCalled();
  });

  it('an unread serial on either side is no warning (it proves nothing)', async () => {
    for (const side of ['servedSerial', 'secretSerial'] as const) {
      warn.mockClear();
      const h = harness();
      h[side].mockResolvedValue(null);
      await snapshotK8sTls({ ...ARGS, deps: h.deps });
      expect(warn).not.toHaveBeenCalled();
    }
    const h = harness();
    h.servedSerial.mockRejectedValue(new Error('ECONNRESET'));
    await snapshotK8sTls({ ...ARGS, deps: h.deps });
    expect(warn).not.toHaveBeenCalled();
  });

  it('a failed snapshot is one warning and never a throw or an exit', async () => {
    const h = harness();
    h.snapshot.mockResolvedValue({ ok: false, reason: 'S3 AccessDenied' } as never);
    await expect(snapshotK8sTls({ ...ARGS, deps: h.deps })).resolves.toBeUndefined();
    expect(exit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(
      /TLS certificate snapshot not saved \(S3 AccessDenied\)/,
    );
  });

  it('no kubeconfig on disk: no snapshot runner, one warning', async () => {
    const h = harness();
    h.deps.kubeconfigExists = vi.fn(() => false);
    await snapshotK8sTls({ ...ARGS, deps: h.deps });
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.servedSerial).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(
      /^TLS certificate snapshot not saved \(no kubeconfig at \/proj\/\.vibecarbon\/kubeconfig-prod-primary\)\./,
    );
  });

  it('a snapshot leaks no key material', async () => {
    const live = k8sSecretJson({ dnsNames: IDENTITY.dnsNames, issuerName: IDENTITY.issuerName });
    const h = harness();
    const { snapshotK8sTlsSecret } = await import('../../../src/lib/deploy/k8s/tls-restore.js');
    h.deps.snapshot = vi.fn((args: Record<string, unknown>) =>
      snapshotK8sTlsSecret({
        ...(args as never),
        runKubectl: async () => live,
        deps: { write: async () => ({ ok: false, reason: 'S3 AccessDenied' }) },
      }),
    ) as never;
    await expectNoKeyLeak(live, () => snapshotK8sTls({ ...ARGS, deps: h.deps }));
  });
});

describe('snapshot-tls on k8s: re-issue of a restored certificate (tls-reissue-watch.js)', () => {
  const RESTORED_AT = '2026-11-01T10:00:05.400Z';

  it('a deploy that restored a snapshot runs the one-shot check on the serving cluster', async () => {
    const h = harness();
    const reissueCheck = vi.fn(async () => {});
    await snapshotK8sTls({
      ...ARGS,
      tlsRestoredAt: RESTORED_AT,
      deps: { ...h.deps, reissueCheck },
    });
    expect(reissueCheck).toHaveBeenCalledTimes(1);
    const [args] = reissueCheck.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(args).toMatchObject({ restoredAt: RESTORED_AT, domain: DOMAIN, environment: 'prod' });
    expect((args.runKubectl as unknown as { kubeconfig: string }).kubeconfig).toBe(ARGS.kubeconfig);
    (args.warn as (m: string) => void)('re-issued');
    expect(warn).toHaveBeenCalledWith('re-issued');
  });

  it('the check warns end to end when a request follows the restore', async () => {
    const h = harness();
    const cert = JSON.stringify({
      metadata: { name: 'vibecarbon-tls', creationTimestamp: '2026-11-01T10:00:07Z' },
      status: { revision: 1, conditions: [] },
    });
    const requests = JSON.stringify({
      items: [
        {
          metadata: {
            name: 'vibecarbon-tls-1',
            creationTimestamp: '2026-11-01T10:00:07Z',
            annotations: { 'cert-manager.io/certificate-name': 'vibecarbon-tls' },
          },
        },
      ],
    });
    const events = JSON.stringify({
      items: [
        {
          reason: 'Issuing',
          message: 'Issuing certificate as Secret does not exist',
          lastTimestamp: '2026-11-01T10:00:07Z',
        },
      ],
    });
    h.deps.kubectlFor = vi.fn(() =>
      vi.fn(async (argv: string[]) => {
        const a = argv.join(' ');
        if (a.includes('get certificaterequests')) return requests;
        if (a.includes('get certificate ')) return cert;
        if (a.includes('get events')) return events;
        return '';
      }),
    ) as never;
    await snapshotK8sTls({ ...ARGS, tlsRestoredAt: RESTORED_AT, deps: h.deps });
    const lines = warn.mock.calls.map((c) => String(c[0]));
    const line = lines.find((l) => l.includes('CertificateRequest vibecarbon-tls-1'));
    expect(line).toContain('Issuing certificate as Secret does not exist');
    expect(line).toContain('`vibecarbon diagnose prod`');
  });

  it('no restore or no kubeconfig: no check', async () => {
    const reissueCheck = vi.fn(async () => {});
    const h1 = harness();
    await snapshotK8sTls({ ...ARGS, deps: { ...h1.deps, reissueCheck } });
    const h2 = harness();
    h2.deps.kubeconfigExists = vi.fn(() => false);
    await snapshotK8sTls({
      ...ARGS,
      tlsRestoredAt: RESTORED_AT,
      deps: { ...h2.deps, reissueCheck },
    });
    expect(reissueCheck).not.toHaveBeenCalled();
  });

  it('a pending TLS never reaches the snapshot step (snapshot-tls runs on trusted only)', async () => {
    const { planDeploy } = await import('../../../src/lib/deploy/plan/deploy-plan.js');
    for (const tier of ['k8s', 'k8s-ha'] as const) {
      const step = planDeploy(tier).find((s) => s.name === 'snapshot-tls');
      expect(step?.when?.({ tlsState: { state: 'pending' } } as never)).toBe(false);
    }
  });

  it('the snapshot step hands it the restore time of the cluster serving the domain', () => {
    const snap = GATES.slice(GATES.indexOf('async function snapshotTls('));
    expect(snap.slice(0, snap.indexOf('\n}\n'))).toMatch(
      /tlsRestoredAt: ctx\.primaryResult\?\.tlsRestoredAt \?\? null,/,
    );
    // Both k8s tiers fill ctx.primaryResult: deployK3s's return, or the HA primary's.
    expect(readRepoFile('src/lib/deploy/effects/k8s.js')).toMatch(
      /ctx\.primaryResult = await perfAsync\('deploy\.k3s\.full'/,
    );
    expect(readRepoFile('src/lib/deploy/effects/k8s-ha.js')).toMatch(/ctx\.primaryResult = \{/);
  });
});

describe('deploy timing records (k3s.js)', () => {
  const K3S = readRepoFile('src/lib/deploy/k8s/k3s.js');

  it('the restore records its write, and the apply records the Certificate and the controller', () => {
    const restore = K3S.indexOf('restoreK8sTlsSecret({');
    const wrote = K3S.indexOf('tlsRestoreTimingLine(timingKubectl, tlsRestoredAt)');
    const apply = K3S.indexOf('applyKustomization(baseDir,');
    const after = K3S.indexOf('tlsApplyTimingLines(timingKubectl)');
    expect(restore).toBeGreaterThan(-1);
    expect(wrote).toBeGreaterThan(restore);
    expect(apply).toBeGreaterThan(wrote);
    expect(after).toBeGreaterThan(apply);
    // Stamped only when the restore wrote the Secret.
    expect(K3S.slice(restore, wrote)).toMatch(
      /if \(tlsRestore\.restored\) \{\s*tlsRestoredAt = new Date\(\)\.toISOString\(\);/,
    );
  });

  it('deployK3s returns the restore time its apply resolved to', () => {
    // applyK3sManifests' own value is run in k3s-apply-manifests-ordering.test.ts;
    // deployK3s cannot be driven, so its pass-through is read from its code.
    const code = stripComments(K3S.slice(K3S.indexOf('async function deployK3sSteps(')));
    expect(code).toMatch(/\btlsRestoredAt = applied\?\.tlsRestoredAt\b/);
    expect(code.slice(code.lastIndexOf('return {'))).toMatch(/[{,]\s*tlsRestoredAt\s*[,:}]/);
  });
});
