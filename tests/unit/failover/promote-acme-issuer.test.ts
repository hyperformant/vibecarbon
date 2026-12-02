/**
 * Single-ACME-issuer policy — promote half (d4 runs 3/5 RCA, 2026-08-28;
 * HTTP-01 order 2026-11-04).
 *
 * Every certificate validates with HTTP-01, and Let's Encrypt fetches the
 * challenge from the address the domain resolves to, so a standby cluster
 * can never pass one. The deploy half points a pilot-standby's Certificate
 * at the local self-signed ClusterIssuer and stamps the REAL issuer name
 * into the `vibecarbon.dev/promote-issuer` annotation. On failover:
 *
 *   - restorePromotedTls, BEFORE the DNS flip, puts the env's saved
 *     certificate into the Secret and re-creates the Certificate on the ACME
 *     issuer, so the site serves it the moment DNS moves and cert-manager
 *     places no order;
 *   - promoteAcmeIssuer, AFTER the DNS flip, reads the annotation and
 *     patches issuerRef back, making the promoted cluster the SOLE ACME
 *     solver once the challenges reach it.
 *
 * Best-effort by contract: a promoted site serving on a self-signed cert is
 * strictly better than an aborted failover, so failures WARN loudly and the
 * reconverge redeploy repairs issuer ownership.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  k8sTlsSnapshotInputs,
  promoteAcmeIssuer,
  promoteTlsKubectl,
  restorePromotedTls,
} from '../../../src/failover.js';
import { renderTlsCertificateManifest } from '../../../src/lib/deploy/renderers/render-tls-certificate.mjs';
import { k8sSecretSerial, tlsSnapshotKey } from '../../../src/lib/deploy/tls-snapshot.js';
import { expectNoKeyLeak } from '../deploy/_no-key-leak.ts';
import { k8sSecretJson, k8sSecretJsonWithCa } from '../deploy/_tls-fixtures.ts';
import { certManagerLeaderStdout } from '../helpers/cert-manager-leader-fixture.js';

const CERT_JSON = (issuer: string, annotation?: string) =>
  JSON.stringify({
    metadata: annotation ? { annotations: { 'vibecarbon.dev/promote-issuer': annotation } } : {},
    spec: { issuerRef: { name: issuer, kind: 'ClusterIssuer' } },
  });

describe('promoteAcmeIssuer', () => {
  it('patches issuerRef to the annotated ACME issuer when the cert is on the standby self-signed issuer', async () => {
    const calls: string[][] = [];
    const kubectl = vi.fn(async (_ip: string, _key: string, argv: string[]) => {
      calls.push(argv);
      if (argv.includes('get'))
        return CERT_JSON('vibecarbon-standby-selfsigned', 'letsencrypt-staging');
      return '';
    });
    const result = await promoteAcmeIssuer({
      promotedIp: '203.0.113.9',
      sshKeyPath: '/k',
      deps: { kubectl },
    });
    expect(result.patched).toEqual(['vibecarbon/vibecarbon-tls']);
    const patch = calls.find((a) => a.includes('patch'));
    expect(patch).toBeDefined();
    expect(patch?.join(' ')).toContain('certificate');
    expect(patch?.join(' ')).toContain('vibecarbon-tls');
    expect(JSON.stringify(patch)).toContain('letsencrypt-staging');
  });

  it('no-ops when issuerRef already equals the annotated issuer (idempotent on re-promote)', async () => {
    const kubectl = vi.fn(async (_ip: string, _key: string, argv: string[]) => {
      if (argv.includes('get')) return CERT_JSON('letsencrypt-staging', 'letsencrypt-staging');
      return '';
    });
    const result = await promoteAcmeIssuer({
      promotedIp: '203.0.113.9',
      sshKeyPath: '/k',
      deps: { kubectl },
    });
    expect(result.patched).toEqual([]);
    expect(kubectl.mock.calls.some((c) => c[2].includes('patch'))).toBe(false);
  });

  it('skips a certificate with no promote annotation (pre-policy cluster) without patching', async () => {
    const kubectl = vi.fn(async (_ip: string, _key: string, argv: string[]) => {
      if (argv.includes('get')) return CERT_JSON('letsencrypt-staging');
      return '';
    });
    const result = await promoteAcmeIssuer({
      promotedIp: '203.0.113.9',
      sshKeyPath: '/k',
      deps: { kubectl },
    });
    expect(result.patched).toEqual([]);
    expect(kubectl.mock.calls.some((c) => c[2].includes('patch'))).toBe(false);
  });

  it('a missing certificate (standby never installed it) is skipped, never thrown', async () => {
    const kubectl = vi.fn(async () => {
      throw new Error('Error from server (NotFound): certificates.cert-manager.io not found');
    });
    await expect(
      promoteAcmeIssuer({ promotedIp: '203.0.113.9', sshKeyPath: '/k', deps: { kubectl } }),
    ).resolves.toMatchObject({ patched: [] });
  });

  it('any other kubectl failure warns and resolves — a promoted site on a self-signed cert beats an aborted failover', async () => {
    const warns: string[] = [];
    const kubectl = vi.fn(async () => {
      throw new Error('Unable to connect to the server: TLS handshake timeout');
    });
    await expect(
      promoteAcmeIssuer({
        promotedIp: '203.0.113.9',
        sshKeyPath: '/k',
        deps: { kubectl, warn: (m: string) => warns.push(m) },
      }),
    ).resolves.toMatchObject({ patched: [] });
    expect(warns.join('\n')).toMatch(/promote-issuer|issuer/i);
  });
});

// ============================================================================
// TLS certificate reuse, before the DNS flip: the promoted cluster serves the
// primary's certificate. With a valid snapshot from this env's own issuer,
// vibecarbon-tls is not re-pointed by a patch (cert-manager would then see a
// self-signed Secret and issue): its Certificate is deleted, the snapshot
// goes into the Secret, and the Certificate comes back on the ACME issuer,
// finding a Secret that matches it. Without one, nothing is touched until
// the promote after the flip. vibecarbon-tls is the only Certificate a
// deploy owns.
// ============================================================================

const TARGET = 'letsencrypt-staging';
const DNS = ['app.example.com'];
const S3 = { bucket: 'proj-backups', accessKey: 'AK', secretKey: 'SK', endpoint: 'https://s3' };
const SNAPSHOT_INPUTS = {
  s3Config: S3,
  projectName: 'proj',
  envName: 'prod',
  ca: 'staging',
  domain: 'app.example.com' as string | null,
};
const SNAP = k8sSecretJson({ dnsNames: DNS, days: 60, issuerName: TARGET });
const SNAP_KEY_B64 = JSON.parse(SNAP).data['tls.key'] as string;
const SNAP_CRT_B64 = JSON.parse(SNAP).data['tls.crt'] as string;
// The pilot standby's own Secret: issued by the local self-signed issuer.
const LIVE_STANDBY = k8sSecretJson({
  dnsNames: DNS,
  days: 80,
  issuerName: 'vibecarbon-standby-selfsigned',
  selfSigned: true,
});

const LIVE_CERT = (name: string) =>
  JSON.stringify({
    metadata: { name, annotations: { 'vibecarbon.dev/promote-issuer': TARGET } },
    spec: {
      secretName: name,
      issuerRef: { name: 'vibecarbon-standby-selfsigned', kind: 'ClusterIssuer' },
      dnsNames: DNS,
    },
  });

type Call = { via: 'kubectl' | 'quiet'; argv: string[]; opts: Record<string, unknown> };

interface Cluster {
  grafana?: boolean;
  /** Certificate/vibecarbon-tls is gone (a crash between the delete and the re-create). */
  certMissing?: boolean;
  liveSecret?: string;
  failOn?: (argv: string[]) => Error | null;
}

/** One recorder for both runners: the plain kubectl and the quiet one. */
function cluster({
  grafana = false,
  certMissing = false,
  liveSecret = LIVE_STANDBY,
  failOn,
}: Cluster = {}) {
  const calls: Call[] = [];
  const answer = async (via: Call['via'], argv: string[], opts: Record<string, unknown> = {}) => {
    calls.push({ via, argv, opts });
    const err = failOn?.(argv);
    if (err) throw err;
    if (argv[0] === 'get' && argv[1] === 'certificate') {
      if (
        (argv[2] === 'grafana-tls' && !grafana) ||
        (argv[2] === 'vibecarbon-tls' && certMissing)
      ) {
        throw new Error('Error from server (NotFound): certificates.cert-manager.io not found');
      }
      return LIVE_CERT(argv[2]);
    }
    if (argv[0] === 'get' && argv[1] === 'secret') return liveSecret;
    // The settled cert-manager leader (awaitCertManagerLeader's reads).
    const leader = certManagerLeaderStdout('kubectl', argv);
    if (leader !== null) return leader;
    return '';
  };
  const kubectl = vi.fn(
    (_ip: string, _key: string, argv: string[], opts?: Record<string, unknown>) =>
      answer('kubectl', argv, opts),
  );
  const quietKubectl = vi.fn((argv: string[], opts?: Record<string, unknown>) =>
    answer('quiet', argv, opts),
  );
  return { calls, kubectl, quietKubectl };
}

const mutations = (calls: Call[]) => calls.filter((c) => !c.argv.includes('get'));
/** Index of the cert-manager leader lease read. */
const leaseRead = (calls: Call[]) =>
  calls.findIndex((c) => c.argv.includes('lease') && c.argv.includes('cert-manager-controller'));
const argvs = (calls: Call[]) => calls.map((c) => c.argv);

/** The failover's certificate restore, before the DNS flip. */
function run(
  c: ReturnType<typeof cluster>,
  {
    snapshot = SNAPSHOT_INPUTS,
    read = vi.fn(async () => ({ text: SNAP })),
    warn,
    message,
    awaitLeader,
  }: {
    snapshot?: typeof SNAPSHOT_INPUTS;
    read?: ReturnType<typeof vi.fn>;
    warn?: (m: string) => void;
    message?: (m: string) => void;
    awaitLeader?: () => Promise<void>;
  } = {},
) {
  return restorePromotedTls({
    promotedIp: '203.0.113.9',
    sshKeyPath: '/k',
    snapshot,
    deps: {
      kubectl: c.kubectl,
      quietKubectl: c.quietKubectl,
      readSnapshot: read,
      ...(warn ? { warn } : {}),
      ...(message ? { message } : {}),
      ...(awaitLeader ? { awaitLeader } : {}),
    },
  });
}

/** The failover's issuer promote, after the DNS flip: it reads no snapshot. */
function promote(c: ReturnType<typeof cluster>, { warn }: { warn?: (m: string) => void } = {}) {
  return promoteAcmeIssuer({
    promotedIp: '203.0.113.9',
    sshKeyPath: '/k',
    deps: { kubectl: c.kubectl, ...(warn ? { warn } : {}) },
  });
}

/** The patch path's argv: the promote alone, on a fresh cluster. */
async function patchPathArgv(opts: Cluster = {}) {
  const c = cluster(opts);
  await promote(c);
  return argvs(c.calls);
}

/** Run the promote after a restore on the same cluster; its argv only. */
async function promoteAfter(c: ReturnType<typeof cluster>) {
  const before = c.calls.length;
  const result = await promote(c);
  return { result, argv: argvs(c.calls.slice(before)) };
}

describe('restorePromotedTls (before the DNS flip)', () => {
  it('restores the snapshot: delete Certificate, write Secret, re-create the Certificate on the ACME issuer', async () => {
    const c = cluster();
    const read = vi.fn(async () => ({ text: SNAP }));
    const { result } = await expectNoKeyLeak(SNAP, () => run(c, { read }));

    expect(result.restored).toEqual(['vibecarbon/vibecarbon-tls']);
    // The serial it restored (public) rides the result into the failover's line.
    expect(result.tls).toEqual({
      restored: true,
      reason: 'restored from the last snapshot',
      serial: k8sSecretSerial(SNAP),
    });

    // The snapshot key of this env and CA, read once with the DR client options.
    expect(read).toHaveBeenCalledTimes(1);
    const [s3, key, readOpts] = read.mock.calls[0] as unknown as [
      unknown,
      string,
      { clientOptions: { maxAttempts: number } },
    ];
    expect(s3).toEqual(S3);
    expect(key).toBe(
      tlsSnapshotKey({ projectName: 'proj', envName: 'prod', ca: 'staging', format: 'k8s-secret' }),
    );
    expect(readOpts.clientOptions.maxAttempts).toBe(1);

    const m = mutations(c.calls);
    expect(m.map((x) => [x.via, ...x.argv])).toEqual([
      [
        'kubectl',
        'delete',
        'certificate',
        'vibecarbon-tls',
        '-n',
        'vibecarbon',
        '--ignore-not-found',
      ],
      ['quiet', 'replace', '-f', '-'],
      ['kubectl', 'apply', '-f', '-'],
    ]);
    // The restored Secret carries the promote annotation's issuer.
    const secret = JSON.parse(String(m[1].opts.input));
    expect(secret.metadata.annotations['cert-manager.io/issuer-name']).toBe(TARGET);
    expect(secret.data['tls.key']).toBe(SNAP_KEY_B64);
    // The Certificate as the shared renderer renders it, on the ACME issuer.
    expect(m[2].opts.input).toBe(
      renderTlsCertificateManifest({ dnsNames: DNS, issuerName: TARGET, effectiveIssuer: TARGET }),
    );
    // The live Secret (key material) is read through the quiet runner only.
    expect(
      c.calls.filter((x) => x.argv[0] === 'get' && x.argv[1] === 'secret').map((x) => x.via),
    ).toEqual(['quiet']);
    // No patch of vibecarbon-tls, and no argv anywhere carries certificate data.
    expect(c.calls.some((x) => x.argv[0] === 'patch' && x.argv.includes('vibecarbon-tls'))).toBe(
      false,
    );
    for (const x of c.calls) {
      const joined = x.argv.join(' ');
      expect(joined.includes(SNAP_KEY_B64) || joined.includes(SNAP_CRT_B64)).toBe(false);
      expect(joined).not.toMatch(/BEGIN|PRIVATE KEY/);
    }
  });

  it('a read error that is not NotFound warns with its first line and says cert-manager issues after the flip', async () => {
    const c = cluster();
    const kubectl = vi.fn(async () => {
      throw new Error('ssh: connect to host 203.0.113.9 port 22: Connection refused\nsecond line');
    });
    const warn = vi.fn();
    const result = await restorePromotedTls({
      promotedIp: '203.0.113.9',
      sshKeyPath: '/k',
      snapshot: SNAPSHOT_INPUTS,
      deps: { kubectl, quietKubectl: c.quietKubectl, readSnapshot: vi.fn(), warn },
    });
    expect(result).toEqual({ restored: [] });
    expect(warn).toHaveBeenCalledTimes(1);
    const said = String(warn.mock.calls[0][0]);
    expect(said).toContain('Connection refused');
    expect(said).not.toContain('second line');
    expect(said).toContain('cert-manager issues a certificate after the flip');
    expect(c.calls).toEqual([]);
  });

  it('an absent live Secret is filled with create, never replace', async () => {
    const c = cluster({ liveSecret: '' });
    const result = await run(c);
    expect(result.tls?.restored).toBe(true);
    expect(mutations(c.calls).map((x) => x.argv[0])).toEqual(['delete', 'create', 'apply']);
  });

  it('a prod snapshot must chain to a trusted root', async () => {
    const { json, ca } = k8sSecretJsonWithCa({
      dnsNames: DNS,
      days: 60,
      issuerName: 'letsencrypt-prod',
    });
    const prodCert = (name: string) => LIVE_CERT(name).replaceAll(TARGET, 'letsencrypt-prod');
    for (const [roots, restored] of [
      [[ca as string], true],
      [[], false],
    ] as const) {
      const c = cluster();
      const kubectl = vi.fn(async (ip: string, key: string, argv: string[], o?: object) =>
        argv[0] === 'get' && argv[1] === 'certificate' && argv[2] === 'vibecarbon-tls'
          ? prodCert('vibecarbon-tls')
          : c.kubectl(ip, key, argv, o as Record<string, unknown>),
      );
      const result = await restorePromotedTls({
        promotedIp: '203.0.113.9',
        sshKeyPath: '/k',
        snapshot: { ...SNAPSHOT_INPUTS, ca: 'prod' },
        deps: {
          kubectl,
          quietKubectl: c.quietKubectl,
          readSnapshot: vi.fn(async () => ({ text: json })),
          trustRoots: roots,
        },
      });
      expect(result.tls?.restored).toBe(restored);
      expect(mutations(c.calls).some((x) => x.argv[0] === 'delete')).toBe(restored);
    }
  });

  it.each([
    ['no snapshot', { text: null, reason: 'no snapshot' }],
    ['an S3 timeout', { text: null, reason: 'S3 TimeoutError', timedOut: true }],
    [
      'an expired snapshot',
      { text: k8sSecretJson({ dnsNames: DNS, days: 3, issuerName: TARGET }) },
    ],
    [
      'a snapshot from another issuer',
      {
        text: k8sSecretJson({ dnsNames: DNS, days: 60, issuerName: 'letsencrypt-prod' }),
      },
    ],
    [
      'a snapshot for other names',
      { text: k8sSecretJson({ dnsNames: ['other.example.com'], days: 60, issuerName: TARGET }) },
    ],
  ])(
    '%s: nothing touched before the flip; the promote after it patches',
    async (_label, answer) => {
      const c = cluster();
      const result = await run(c, { read: vi.fn(async () => answer) });
      expect(mutations(c.calls)).toEqual([]);
      expect(c.quietKubectl).not.toHaveBeenCalled();
      expect(result.restored).toEqual([]);
      expect(result.tls?.restored).toBe(false);
      const after = await promoteAfter(c);
      expect(after.argv).toEqual(await patchPathArgv());
      expect(after.result.patched).toEqual(['vibecarbon/vibecarbon-tls']);
    },
  );

  it.each([
    ['no s3Config', { ...SNAPSHOT_INPUTS, s3Config: null }],
    ['no recorded CA', { ...SNAPSHOT_INPUTS, ca: null }],
  ])(
    '%s: no S3 read, nothing touched; the promote after the flip patches',
    async (_label, snapshot) => {
      const c = cluster();
      const read = vi.fn(async () => ({ text: SNAP }));
      // biome-ignore lint/suspicious/noExplicitAny: the null fields are the point.
      await run(c, { snapshot: snapshot as any, read });
      expect(read).not.toHaveBeenCalled();
      expect(mutations(c.calls)).toEqual([]);
      expect((await promoteAfter(c)).argv).toEqual(await patchPathArgv());
    },
  );

  it('touches only vibecarbon-tls, even with a retired grafana-tls on the cluster', async () => {
    // One certificate per name: grafana-tls is no longer deploy-owned. A
    // leftover one is removed by the reconverge redeploy, never re-pointed.
    const c = cluster({ grafana: true });
    const result = await run(c);
    expect(result.restored).toEqual(['vibecarbon/vibecarbon-tls']);
    await promote(c);
    expect(c.calls.some((x) => x.argv.includes('grafana-tls'))).toBe(false);
  });

  it.each([
    ['the S3 read throws', {}, true],
    [
      'the delete throws',
      { failOn: (a: string[]) => (a[0] === 'delete' ? new Error('ssh: timeout') : null) },
      false,
    ],
  ])(
    '%s: warns once, never throws, no patch before the flip; the promote after it patches',
    async (_label, opts, readThrows) => {
      const c = cluster(opts as Cluster);
      const warns: string[] = [];
      const read = readThrows
        ? vi.fn(async () => {
            throw new Error('boom');
          })
        : vi.fn(async () => ({ text: SNAP }));
      const result = await run(c, { read, warn: (m) => warns.push(m) });
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatch(/vibecarbon-tls/);
      expect(warns[0]).toMatch(/after the DNS flip/);
      expect(warns[0]).not.toMatch(/BEGIN|PRIVATE KEY/);
      expect(c.calls.some((x) => x.argv[0] === 'patch')).toBe(false);
      expect(result.restored).toEqual([]);
      // The patch path runs once DNS points at the promoted cluster.
      const after = await promoteAfter(c);
      expect(after.argv.at(-1)?.[0]).toBe('patch');
      expect(after.result.patched).toEqual(['vibecarbon/vibecarbon-tls']);
    },
  );

  it('the Certificate re-create throws after the delete: says there is no Certificate until the next deploy, prints the command, no patch', async () => {
    const c = cluster({
      failOn: (a: string[]) => (a[0] === 'apply' ? new Error('ssh: timeout') : null),
    });
    const warns: string[] = [];
    const messages: string[] = [];
    const result = await run(c, {
      warn: (m) => warns.push(m),
      message: (m) => messages.push(m),
    });
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/no Certificate on the promoted cluster until the next deploy/);
    expect(messages).toEqual(['vibecarbon deploy prod']);
    expect(c.calls.some((x) => x.argv[0] === 'patch' && x.argv.includes('vibecarbon-tls'))).toBe(
      false,
    );
    expect(result.restored).toEqual([]);
    // The Secret itself was restored before the re-create failed.
    expect(result.tls?.restored).toBe(true);
  });

  describe('Certificate NotFound with snapshot inputs (a resume after a crash between the delete and the re-create)', () => {
    const LIVE_RESTORED = k8sSecretJson({ dnsNames: DNS, days: 60, issuerName: TARGET });

    it('a valid live Secret: the Certificate is re-created from its issuer annotation and names', async () => {
      const c = cluster({ certMissing: true, liveSecret: LIVE_RESTORED });
      const warns: string[] = [];
      const { result } = await expectNoKeyLeak(LIVE_RESTORED, () =>
        run(c, { warn: (m) => warns.push(m) }),
      );
      expect(warns).toEqual([]);
      const m = mutations(c.calls);
      expect(m.map((x) => [x.via, ...x.argv])).toEqual([['kubectl', 'apply', '-f', '-']]);
      expect(m[0].opts.input).toBe(
        renderTlsCertificateManifest({
          dnsNames: DNS,
          issuerName: TARGET,
          effectiveIssuer: TARGET,
        }),
      );
      // Judged through the quiet runner only.
      expect(
        c.calls.filter((x) => x.argv[0] === 'get' && x.argv[1] === 'secret').map((x) => x.via),
      ).toEqual(['quiet']);
      expect(result.restored).toEqual(['vibecarbon/vibecarbon-tls']);
    });

    it('names come in the deploy order, not the Secret order, so the GitOps apply does not conflict', async () => {
      const reversed = k8sSecretJson({
        dnsNames: [...DNS].reverse(),
        days: 60,
        issuerName: TARGET,
      });
      const c = cluster({ certMissing: true, liveSecret: reversed });
      const result = await run(c);
      const [apply] = mutations(c.calls);
      expect(apply.opts.input).toBe(
        renderTlsCertificateManifest({
          dnsNames: DNS,
          issuerName: TARGET,
          effectiveIssuer: TARGET,
        }),
      );
      expect(result.restored).toEqual(['vibecarbon/vibecarbon-tls']);
    });

    it.each([
      ['no recorded domain', { ...SNAPSHOT_INPUTS, domain: null }, /no recorded domain/],
      [
        'a Secret for other names than the deploy renders',
        { ...SNAPSHOT_INPUTS, domain: 'other.example.com' },
        /live Secret names differ from the deploy names/,
      ],
    ])('%s: nothing is re-created; warns and prints the deploy command', async (_l, snap, re) => {
      const c = cluster({ certMissing: true, liveSecret: LIVE_RESTORED });
      const warns: string[] = [];
      const messages: string[] = [];
      const result = await run(c, {
        snapshot: snap,
        warn: (m) => warns.push(m),
        message: (m) => messages.push(m),
      });
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatch(re);
      expect(messages).toEqual(['vibecarbon deploy prod']);
      expect(mutations(c.calls)).toEqual([]);
      expect(result.restored).toEqual([]);
    });

    it.each([
      ['the standby self-signed Secret', LIVE_STANDBY],
      ['no Secret', ''],
      ['an expired Secret', k8sSecretJson({ dnsNames: DNS, days: 3, issuerName: TARGET })],
    ])(
      '%s: warns that the Certificate is missing and prints the deploy command',
      async (_l, live) => {
        const c = cluster({ certMissing: true, liveSecret: live });
        const warns: string[] = [];
        const messages: string[] = [];
        const result = await run(c, {
          warn: (m) => warns.push(m),
          message: (m) => messages.push(m),
        });
        expect(warns).toHaveLength(1);
        expect(warns[0]).toMatch(/vibecarbon\/vibecarbon-tls is missing/);
        expect(messages).toEqual(['vibecarbon deploy prod']);
        expect(mutations(c.calls)).toEqual([]);
        expect(result.restored).toEqual([]);
      },
    );

    it('the promote after the flip skips a missing Certificate quietly (it reads no snapshot)', async () => {
      const c = cluster({ certMissing: true });
      const warns: string[] = [];
      const result = await promote(c, { warn: (m) => warns.push(m) });
      expect(warns).toEqual([]);
      expect(result.patched).toEqual([]);
      expect(c.quietKubectl).not.toHaveBeenCalled();
    });
  });

  it('promoteTlsKubectl: the live Secret read is bounded at 30s, the write at 60s', async () => {
    const made: Array<{ timeoutMs: number; calls: string[][] }> = [];
    const makeQuiet = (_ip: string, _key: string, { timeoutMs }: { timeoutMs: number }) => {
      const rec = { timeoutMs, calls: [] as string[][] };
      made.push(rec);
      return async (argv: string[]) => {
        rec.calls.push(argv);
        return '';
      };
    };
    const runner = promoteTlsKubectl('203.0.113.9', '/k', { makeQuiet });
    await runner(['get', 'secret', 'vibecarbon-tls', '-n', 'vibecarbon', '-o', 'json']);
    await runner(['replace', '-f', '-'], { input: '{}' });
    const byTimeout = Object.fromEntries(made.map((r) => [r.timeoutMs, r.calls.map((a) => a[0])]));
    expect(byTimeout).toEqual({ 30000: ['get'], 60000: ['replace'] });
  });

  it('a Certificate already on its ACME issuer is left alone: no snapshot read', async () => {
    const read = vi.fn(async () => ({ text: SNAP }));
    const kubectl = vi.fn(async (_ip: string, _key: string, argv: string[]) => {
      if (argv.includes('get')) return CERT_JSON(TARGET, TARGET);
      return '';
    });
    const result = await restorePromotedTls({
      promotedIp: '203.0.113.9',
      sshKeyPath: '/k',
      snapshot: SNAPSHOT_INPUTS,
      deps: { kubectl, quietKubectl: vi.fn(), readSnapshot: read },
    });
    expect(result.restored).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });
});

/**
 * The promotion writes the restored Secret and the Certificate only once the
 * promoted cluster's cert-manager controller is settled (rollout complete,
 * lease on a current-ReplicaSet pod): the same wait the deploy runs
 * (readiness.js awaitCertManagerLeader), over the promotion's ssh kubectl.
 */
describe('restorePromotedTls waits for a settled cert-manager leader', () => {
  it('restore path: the lease is read before the delete, the Secret write and the Certificate apply', async () => {
    const c = cluster();
    await run(c);
    const lease = leaseRead(c.calls);
    const firstMutation = c.calls.findIndex((x) => x.argv[0] === 'delete');
    expect(lease).toBeGreaterThan(-1);
    expect(firstMutation).toBeGreaterThan(lease);
    // Over the promotion's own ssh kubectl, without the leading token.
    expect(c.calls[lease].via).toBe('kubectl');
    expect(c.calls[lease].argv[0]).toBe('-n');
  });

  it('resume path: the lease is read before the Certificate is re-created', async () => {
    const c = cluster({
      certMissing: true,
      liveSecret: k8sSecretJson({ dnsNames: DNS, days: 60, issuerName: TARGET }),
    });
    await run(c);
    const lease = leaseRead(c.calls);
    const apply = c.calls.findIndex((x) => x.argv[0] === 'apply');
    expect(lease).toBeGreaterThan(-1);
    expect(apply).toBeGreaterThan(lease);
  });

  it('a leader that never settles stops the restore before anything is deleted', async () => {
    const c = cluster();
    const warns: string[] = [];
    const result = await run(c, {
      warn: (m) => warns.push(m),
      awaitLeader: async () => {
        throw new Error('The cert-manager controller did not settle as leader within 180s');
      },
    });
    expect(c.calls.some((x) => x.argv[0] === 'delete')).toBe(false);
    expect(c.calls.some((x) => x.argv[0] === 'create' || x.argv[0] === 'replace')).toBe(false);
    expect(warns.join('\n')).toMatch(/did not settle as leader/);
    expect(result.tls?.restored).toBe(false);
  });

  it('resume path: a leader that never settles leaves the Certificate missing and says how to fix it', async () => {
    const c = cluster({
      certMissing: true,
      liveSecret: k8sSecretJson({ dnsNames: DNS, days: 60, issuerName: TARGET }),
    });
    const warns: string[] = [];
    const msgs: string[] = [];
    const result = await run(c, {
      warn: (m) => warns.push(m),
      message: (m) => msgs.push(m),
      awaitLeader: async () => {
        throw new Error('The cert-manager controller did not settle as leader within 180s');
      },
    });
    expect(c.calls.some((x) => x.argv[0] === 'apply')).toBe(false);
    expect(warns.join('\n')).toMatch(/did not settle as leader/);
    expect(msgs).toEqual(['vibecarbon deploy prod']);
    expect(result.restored).toEqual([]);
  });
});

describe('k8sTlsSnapshotInputs', () => {
  it('resolves the backup S3 config without prompting, with the recorded CA', async () => {
    const resolveS3 = vi.fn(async () => S3);
    const envConfig = { domain: 'app.example.com', tls: { state: 'trusted', ca: 'staging' } };
    const r = await k8sTlsSnapshotInputs({
      envName: 'prod',
      envConfig,
      projectName: 'proj',
      deps: { resolveS3 },
    });
    expect(r).toEqual({ ...SNAPSHOT_INPUTS, domain: 'app.example.com' });
    expect(resolveS3).toHaveBeenCalledWith({
      isCompose: false,
      envName: 'prod',
      projectName: 'proj',
      envConfig,
      skipPrompts: true,
    });
  });

  it('no recorded CA: nothing resolved, never a guess', async () => {
    const resolveS3 = vi.fn(async () => S3);
    const r = await k8sTlsSnapshotInputs({
      envName: 'prod',
      envConfig: {},
      projectName: 'proj',
      deps: { resolveS3 },
    });
    expect(r.ca).toBeNull();
    expect(r.s3Config).toBeNull();
    expect(resolveS3).not.toHaveBeenCalled();
  });

  it('a throwing resolve is no S3 config, never a throw', async () => {
    const r = await k8sTlsSnapshotInputs({
      envName: 'prod',
      envConfig: { tls: { ca: 'prod' } },
      projectName: 'proj',
      deps: {
        resolveS3: async () => {
          throw new Error('no creds');
        },
      },
    });
    expect(r).toMatchObject({ s3Config: null, ca: 'prod' });
  });
});
