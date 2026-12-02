import { describe, expect, it } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';

/**
 * Regression guard for the dead-silence window right after the credential
 * lines ("✓ Using S3 credentials …").
 *
 * Between those lines and the first plan output, the orchestrator awaits
 * ensureOperatorIpAccess (an external IP-echo HTTP round-trip plus a Hetzner
 * firewall patch) and shouldSkipWithVerify('s3-setup') (three S3 bucket HEAD
 * probes). On a slow uplink that is seconds of dead air with no spinner —
 * the terminal just sits on a bare cursor and the deploy looks hung. This is
 * a source-level guard (the pre-plan flow has no unit harness — it's only
 * exercised in e2e, which doesn't look at TTY output).
 */
describe('deploy pre-plan phase keeps a spinner over its network waits', () => {
  const src = readRepoFile('src/lib/deploy/orchestrator.js');

  it('starts a spinner before awaiting ensureOperatorIpAccess', () => {
    const start = src.indexOf('accessSpinner.start(');
    const call = src.indexOf('ensureOperatorIpAccess({');
    // The call is timed, and the timed wrapper must itself come after the start.
    const timed = src.indexOf("perfAsync('deploy.preamble.operatorIpAccess'");
    expect(start).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(-1);
    expect(timed).toBeGreaterThan(-1);
    expect(start).toBeLessThan(timed);
    expect(timed).toBeLessThan(call);
  });

  it('routes operator-ip onMessage through progressLog, not p.log.info (raw writes shred an active spinner)', () => {
    expect(src).toMatch(/onMessage:\s*\(msg\)\s*=>\s*progressLog\(msg\)/);
    expect(src).not.toMatch(/onMessage:\s*\(msg\)\s*=>\s*p\.log\.info\(msg\)/);
  });

  it('stops the operator-ip spinner on the failure path too (a thrown error mid-spinner corrupts the error output)', () => {
    expect(src).toMatch(/accessSpinner\.stop\([^)]*,\s*1\)/);
  });

  it('covers the s3-setup bucket verification probes with a spinner', () => {
    const start = src.indexOf("s3Spinner.start('Verifying S3 buckets')");
    const verify = src.indexOf("shouldSkipWithVerify('s3-setup'");
    expect(start).toBeGreaterThan(-1);
    expect(verify).toBeGreaterThan(-1);
    expect(start).toBeLessThan(verify);
  });
});

/**
 * Regression guard for CONCURRENT spinner overlap (deploy output garble like
 * `Creating DNS records...◒ Provisioni◇` and `Pointing → IP◒ Creating DNS`).
 *
 * setupSimple() starts its OWN internal clack spinner unless the caller passes
 * `onProgress` (`const s = onProgress ? null : spinner()`). Two call paths must
 * suppress it or a second animation loop fights the foreground spinner over the
 * one TTY line:
 *   1. the background DNS warm-up (runs concurrently with "Provisioning VPS"),
 *   2. the compose-dns-update effect (already owns a "Pointing → IP" spinner).
 * The k8s floating-IP update is sequential/foreground and correctly keeps its
 * internal spinner — do NOT require onProgress there.
 */
describe('deploy DNS writes never run a second spinner concurrently', () => {
  const orch = readRepoFile('src/lib/deploy/orchestrator.js');
  const effects = readRepoFile('src/lib/deploy/effects/index.js');

  it('the background DNS warm-up suppresses setupSimple’s internal spinner', () => {
    // The 0.0.0.0 warm-up write must pass onProgress so no spinner animates
    // under the concurrent "Provisioning VPS" spinner.
    expect(orch).toMatch(
      /updateDnsIp\(dnsToken, dnsZoneId, domain, '0\.0\.0\.0', \{\s*onProgress:/,
    );
  });

  it('the compose-dns-update effect routes DNS progress to its own spinner', () => {
    // It already owns dnsSpinner ("Pointing → IP") — setupSimple must not start
    // a second one; its progress beat updates the existing spinner's message.
    expect(effects).toMatch(/updateDnsIp\(dnsToken, dnsZoneId, domain, serverIp, \{\s*onProgress:/);
  });

  it('the k8s early A-record write (under deployK3s’s spinner) suppresses setupSimple’s spinner', () => {
    const k8sDns = readRepoFile('src/lib/deploy/k8s/dns-record.js');
    expect(k8sDns).toMatch(/early = write\(infra, \{ onProgress: /);
  });

  it('the HA early writes (under the boot and cluster spinners) suppress setupHA’s spinner', () => {
    const composeHa = readRepoFile('src/lib/deploy/effects/compose-ha.js');
    expect(composeHa).toMatch(
      /ctx\.dnsUpdatePromise = writeComposeHaRecords\(ctx, \{ onProgress: /,
    );
    expect(composeHa).toMatch(/writeHaRecords\([^)]*ctx\.nodes, \{[^}]*onProgress,/);
    const k8sHa = readRepoFile('src/lib/deploy/effects/k8s-ha.js');
    expect(k8sHa).toMatch(
      /\/\/ Silent: the cluster spinners own the line\.\s*\{ onProgress: \(\) => \{\} \}/,
    );
    // The one writer hands it to setupHA.
    expect(readRepoFile('src/lib/deploy/dns-result.js')).toMatch(
      /setupHA\(\s*dns\.dnsToken,\s*dns\.dnsZoneId,\s*dns\.domain,[\s\S]*?\{ onProgress \},?\s*\)/,
    );
  });

  // A backend's setup function either guards its own spinner or comes from
  // dnsBackend in dns-backend-helpers.js, which hands the whole flow to the
  // shared one there, whose guard is then the one that runs.
  const helpers = readRepoFile('src/lib/dns-backend-helpers.js');
  const bodyOf = (source: string, fn: string) => {
    const start = source.search(new RegExp(`^(?:export )?async function ${fn}\\(`, 'm'));
    if (start === -1) return '';
    const rest = source.slice(start);
    const end = rest.indexOf('\n}\n');
    return end === -1 ? rest : rest.slice(0, end);
  };
  const factory = (() => {
    const start = helpers.indexOf('export function dnsBackend(');
    return start === -1 ? '' : helpers.slice(start, start + helpers.slice(start).indexOf('\n}\n'));
  })();
  const fromFactory = (source: string, fn: string) =>
    new RegExp(`export const \\{[^}]*\\b${fn}\\b[^}]*\\} = dnsBackend\\(`).test(source);
  const runningBody = (source: string, fn: string, shared: string) =>
    fromFactory(source, fn) ? bodyOf(helpers, shared) : bodyOf(source, fn);

  it('dnsBackend hands each setup to its shared flow', () => {
    expect(factory).toMatch(/async setupSimple\([^)]*\) \{\s*return setupApexAndWildcard\(/);
    expect(factory).toMatch(/async setupHA\([^)]*\) \{\s*return setupHaRecords\(/);
  });

  it('setupHA honors onProgress by skipping its internal spinner (EVERY registered backend)', async () => {
    const { DNS_PROVIDERS } = await import('../../../src/lib/dns-provider.js');
    for (const [id, row] of Object.entries(DNS_PROVIDERS)) {
      const provider = readRepoFile('src/lib', row.modulePath.replace(/^\.\//, ''));
      const body = runningBody(provider, 'setupHA', 'setupHaRecords');
      expect(body, id).toMatch(/const s = onProgress \? null : spinner\(\)/);
      expect(body, id).not.toMatch(/\bs\.(start|stop|message)\(/);
    }
  });

  it('setupSimple honors onProgress by skipping its internal spinner (EVERY registered backend)', async () => {
    // Registry walk (was a two-file hand-list — seam-audit hazard H17): a new
    // DNS backend that starts its own spinner under onProgress would garble
    // the caller-owned line, and a hand-list would never see it.
    const { DNS_PROVIDERS } = await import('../../../src/lib/dns-provider.js');
    for (const [id, row] of Object.entries(DNS_PROVIDERS)) {
      const provider = readRepoFile('src/lib', row.modulePath.replace(/^\.\//, ''));
      const body = runningBody(provider, 'setupSimple', 'setupApexAndWildcard');
      expect(body, id).toMatch(/const s = (?:options\.)?onProgress \? null : spinner\(\)/);
      expect(body, id).not.toMatch(/\bs\.(start|stop|message)\(/);
    }
  });

  it('the shared setup flows are the ones the backends hand off to (the walk reads real code)', async () => {
    const { DNS_PROVIDERS } = await import('../../../src/lib/dns-provider.js');
    const delegating = Object.entries(DNS_PROVIDERS).filter(([, row]) => {
      const provider = readRepoFile('src/lib', row.modulePath.replace(/^\.\//, ''));
      return fromFactory(provider, 'setupSimple');
    });
    expect(delegating.map(([id]) => id).sort()).toEqual([
      'digitalocean',
      'hetzner',
      'linode',
      'scaleway',
      'vultr',
    ]);
  });
});
