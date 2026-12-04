/**
 * The e2e HTTPS transports verify the certificate, and the checks that ride
 * them wait for ssl_valid (CodeQL #106 and #107: dnsSafeFetch and
 * waitForHealthy turned verification off).
 *
 *   - the trust choice, on real handshakes against a loopback server with a
 *     throwaway CA: dnsSafeFetch, waitForHealthy and ssl_valid all refuse
 *     the certificate while its root is untrusted, and all accept it once
 *     the root is added to Node's default store, the store
 *     trustLetsEncryptStagingRoots extends with the staging roots. So the
 *     three trust exactly the same roots. A certificate for another name is
 *     refused even when its root is trusted;
 *   - the gate: ssl_valid's verdict opens or closes it; closed, the checks
 *     that need a trusted certificate are reported blocked by ssl_valid
 *     (skip, never fail) and never run, while the database checks over SSH
 *     still run;
 *   - the census: no HTTPS transport under tests/e2e/checks turns
 *     verification off or brings its own roots, and runVerificationChecks
 *     runs ssl_valid first and keeps every HTTPS check behind its gate.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';
import { cleanupTempDir, createTempDir } from '../../_shared/temp-dir.js';
import type { VerificationResult } from '../../e2e/scenarios/types.js';
import { withResolutionPin } from '../../e2e/utils/dns-pin.js';

// The check modules' HTTPS transport, watched: a closed gate must make no call.
vi.mock('../../e2e/checks/health.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../e2e/checks/health.js')>();
  return { ...actual, dnsSafeFetch: vi.fn(actual.dnsSafeFetch) };
});

const health = await import('../../e2e/checks/health.js');
const { checkSslValid, dnsSafeFetch, waitForHealthy, tlsGateFrom, blockedByTls, behindTlsGate } =
  health;

const DOMAIN = 'vctest.example.test';

const opensslAvailable = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const handshakeSkip = !opensslAvailable
  ? 'openssl is not on PATH'
  : typeof tls.setDefaultCACertificates !== 'function'
    ? `Node ${process.version} has no tls.setDefaultCACertificates()`
    : null;

describe.skipIf(handshakeSkip)('the trust choice, on real handshakes', () => {
  let dir: string;
  let caPem: string;
  let originalDefaults: string[];
  let server: https.Server;
  let port: number;

  const openssl = (args: string[]) =>
    execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });

  beforeAll(async () => {
    dir = createTempDir('vctest-tls-gate-');
    openssl([
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      'ca.key',
      '-out',
      'ca.pem',
      '-days',
      '1',
      '-subj',
      '/CN=vctest throwaway root',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
    ]);
    openssl([
      'req',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      'leaf.key',
      '-out',
      'leaf.csr',
      '-subj',
      `/CN=${DOMAIN}`,
    ]);
    writeFileSync(
      join(dir, 'leaf.ext'),
      `subjectAltName=DNS:${DOMAIN}\nbasicConstraints=CA:FALSE\n`,
    );
    openssl([
      'x509',
      '-req',
      '-in',
      'leaf.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-out',
      'leaf.pem',
      '-days',
      '1',
      '-extfile',
      'leaf.ext',
    ]);
    caPem = readFileSync(join(dir, 'ca.pem'), 'utf8');
    originalDefaults = tls.getCACertificates('default');
    server = https.createServer(
      { key: readFileSync(join(dir, 'leaf.key')), cert: readFileSync(join(dir, 'leaf.pem')) },
      (_req, res) => res.end('{"status":"ok"}'),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  // The three transports share https.globalAgent, whose TLS session cache lets
  // a later handshake resume an earlier trusted one and skip chain
  // verification; each test gets a fresh agent so every handshake is full.
  const originalAgent = https.globalAgent;
  afterEach(() => {
    tls.setDefaultCACertificates(originalDefaults);
    https.globalAgent.destroy();
    https.globalAgent = new https.Agent(originalAgent.options);
  });

  afterAll(async () => {
    tls.setDefaultCACertificates(originalDefaults);
    https.globalAgent.destroy();
    https.globalAgent = originalAgent;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupTempDir(dir);
  });

  const loopback = async () => '127.0.0.1';
  const PIN = { domain: DOMAIN, ip: '127.0.0.1', reason: 'vctest loopback' };

  /** What each transport makes of the loopback server, as the verify step calls it. */
  const outcomes = async () => {
    const fetched = await dnsSafeFetch(`https://${DOMAIN}:${port}/api/health`, undefined, {
      resolveIp: loopback,
    }).then(
      (res) => `ok ${res.status}`,
      (err: NodeJS.ErrnoException) => `refused ${err.code}`,
    );
    const waited = await withResolutionPin(PIN, () =>
      waitForHealthy(DOMAIN, 300, 50, '/api/health', port),
    );
    const ssl = await checkSslValid(DOMAIN, {
      port,
      resolvePublic: loopback,
      sleep: async () => {},
    });
    return { fetched, waited, ssl: ssl.status };
  };

  it('all three refuse a certificate whose root is not trusted', async () => {
    expect(await outcomes()).toEqual({
      fetched: expect.stringMatching(/^refused (UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED)/),
      waited: false,
      ssl: 'fail',
    });
  }, 30_000);

  it('all three accept it once its root is in the default store, the one the staging roots join', async () => {
    tls.setDefaultCACertificates([...tls.getCACertificates('default'), caPem]);
    expect(await outcomes()).toEqual({ fetched: 'ok 200', waited: true, ssl: 'pass' });
  }, 30_000);

  it('a trusted root does not make a certificate for another name pass', async () => {
    tls.setDefaultCACertificates([...tls.getCACertificates('default'), caPem]);
    const other = await dnsSafeFetch(`https://other.example.test:${port}/`, undefined, {
      resolveIp: loopback,
    }).then(
      () => 'ok',
      (err: NodeJS.ErrnoException) => err.code,
    );
    expect(other).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
  }, 30_000);
});

describe('the TLS gate', () => {
  const sslPass: VerificationResult = { checkName: 'ssl_valid', status: 'pass' };
  const sslFail: VerificationResult = {
    checkName: 'ssl_valid',
    status: 'fail',
    errorMessage: 'certificate not trusted after 180s of trusted retries\nUnderlying: x',
  };

  it('ssl_valid passing opens it; anything else closes it with ssl_valid’s reason', () => {
    expect(tlsGateFrom(sslPass)).toEqual({ open: true, reason: '' });
    expect(tlsGateFrom(sslFail)).toEqual({ open: false, reason: sslFail.errorMessage });
    expect(tlsGateFrom({ checkName: 'ssl_valid', status: 'skip' })).toEqual({
      open: false,
      reason: 'ssl_valid skip',
    });
  });

  it('closed, a gated check is a skip blocked by ssl_valid, never a fail, and never runs', async () => {
    const run = vi.fn(async () => [{ checkName: 'x', status: 'fail' } as VerificationResult]);
    const results = await behindTlsGate(tlsGateFrom(sslFail), ['a_check', 'b_check'], run);
    expect(run).not.toHaveBeenCalled();
    expect(results).toEqual([
      {
        checkName: 'a_check',
        status: 'skip',
        responseTimeMs: 0,
        errorMessage:
          'blocked by ssl_valid, which has not passed: certificate not trusted after 180s of trusted retries',
        details: { blockedBy: 'ssl_valid' },
      },
      blockedByTls('b_check', tlsGateFrom(sslFail)),
    ]);
  });

  it('open, the checks run as they are', async () => {
    const own = [{ checkName: 'a_check', status: 'fail' } as VerificationResult];
    expect(await behindTlsGate(tlsGateFrom(sslPass), ['a_check'], async () => own)).toBe(own);
  });

  it('runHealthChecks reports its three HTTPS checks blocked, and ssl_valid as it was', async () => {
    const results = await health.runHealthChecks(DOMAIN, { ssl: sslFail });
    expect(results.map((r) => [r.checkName, r.status])).toEqual([
      ['api_health', 'skip'],
      ['auth_health', 'skip'],
      ['unknown_path_not_found', 'skip'],
      ['ssl_valid', 'fail'],
    ]);
    expect(results.at(-1)).toBe(sslFail);
  });

  it('runAppFunctionalChecks blocks auth and the upload, and still runs the database checks', async () => {
    const { runAppFunctionalChecks, AUTH_CHECK_NAMES } = await import(
      '../../e2e/checks/app-functional.js'
    );
    vi.mocked(dnsSafeFetch).mockClear();
    const { results, adminJar } = await runAppFunctionalChecks({
      domain: DOMAIN,
      db: 'no ssh key for this test',
      adminEmail: 'admin@example.test',
      adminPassword: 'vctest-password',
      tls: tlsGateFrom(sslFail),
    });
    expect(adminJar).toBeUndefined();
    expect(dnsSafeFetch).not.toHaveBeenCalled();
    const blocked = results.filter((r) => r.details?.blockedBy === 'ssl_valid');
    expect(blocked.map((r) => r.checkName)).toEqual([...AUTH_CHECK_NAMES, 'file_upload_roundtrip']);
    expect(blocked.every((r) => r.status === 'skip')).toBe(true);
    // The SSH side ran: it reports the missing handle itself.
    const db = results.filter((r) => r.checkName.startsWith('db_'));
    expect(db.length).toBeGreaterThan(0);
    expect(db.every((r) => r.errorMessage?.includes('no ssh key for this test'))).toBe(true);
  });

  it('every auth check runAuthChecks makes is in AUTH_CHECK_NAMES', async () => {
    const { AUTH_CHECK_NAMES } = await import('../../e2e/checks/app-functional.js');
    const src = readRepoFile('tests', 'e2e', 'checks', 'app-functional.ts');
    const body = src.slice(src.indexOf('async function runAuthChecks('));
    const named = new Set(
      [...body.slice(0, body.indexOf('\n}\n')).matchAll(/skip\('(\w+)'/g)].map((m) => m[1]),
    );
    expect([...named].every((n) => (AUTH_CHECK_NAMES as readonly string[]).includes(n))).toBe(true);
    expect(named.size).toBeGreaterThanOrEqual(4);
  });
});

describe('census', () => {
  const stripComments = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

  it('no HTTPS transport in tests/e2e/checks turns verification off or brings its own roots', () => {
    const health = stripComments(readRepoFile('tests', 'e2e', 'checks', 'health.ts'));
    // Two strict transports (dnsSafeFetch, waitForHealthy) and ssl_valid's
    // attempt, whose untrusted call is diagnostics that can never pass.
    expect(health.match(/rejectUnauthorized: true/g)).toHaveLength(2);
    expect(health.match(/^\s+rejectUnauthorized,$/gm)).toHaveLength(1);
    expect(health).not.toMatch(/rejectUnauthorized: false/);
    expect(health).not.toMatch(/\bca:/);
    for (const file of [
      'app-functional.ts',
      'app-api.ts',
      'feature-observability.ts',
      'tls-reuse.ts',
    ]) {
      const src = stripComments(readRepoFile('tests', 'e2e', 'checks', file));
      expect(src, file).not.toMatch(/rejectUnauthorized: false/);
    }
  });

  it('runVerificationChecks runs ssl_valid first and keeps every HTTPS check behind its gate', () => {
    const src = readRepoFile('tests', 'e2e', 'scenarios', '_run-lifecycle.ts');
    const start = src.indexOf('async function runVerificationChecks(');
    const body = src.slice(start, src.indexOf('\n  }\n', start));
    const at = (needle: string) => {
      const i = body.indexOf(needle);
      expect(i, needle).toBeGreaterThan(-1);
      return i;
    };
    const gate = at('const tls = tlsGateFrom(ssl);');
    expect(at('await checkSslValid(config.domain')).toBeLessThan(gate);
    expect(gate).toBeLessThan(at('waitForHealthy('));
    expect(body).toContain('!tls.open || (await waitForHealthy(config.domain');
    expect(body).toContain(
      '!tls.open ||\n          (await waitForHealthy(\n            apiDomain,',
    );
    expect(body).toContain('runHealthChecks(config.domain, { ssl })');
    expect(body).toMatch(/behindTlsGate\(tls, APP_API_CHECK_NAMES, \(\) =>\s+runAppApiChecks\(/);
    expect(body).toMatch(
      /behindTlsGate\(tls, \['frontend_render'\], \(\) =>\s+runFrontendSmokeChecks\(/,
    );
    expect(body).toMatch(
      /behindTlsGate\(tls, OBSERVABILITY_CHECK_NAMES, \(\) =>\s+runObservabilityChecks\(/,
    );
    expect(body).toMatch(/runAppFunctionalChecks\(\{[\s\S]*?\btls,\n\s+\}\)/);
    expect(body).toMatch(
      /tls\.open \? await recordTlsReused\(stepName\) : blockedByTls\('tls_reused', tls\)/,
    );
    expect(body).toMatch(
      /tls\.open\s+\? checkServedIsSecret\([^)]*\)\s+: blockedByTls\('tls_served_is_secret', tls\)/,
    );
    // Each gated runner is called nowhere else in the body.
    for (const runner of [
      'runAppApiChecks(',
      'runFrontendSmokeChecks(',
      'runObservabilityChecks(',
      'recordTlsReused(',
      'checkServedIsSecret(',
    ]) {
      expect(body.split(runner).length - 1, runner).toBe(1);
    }
  });
});
