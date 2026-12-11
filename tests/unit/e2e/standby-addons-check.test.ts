/**
 * Primary-only add-on e2e checks: name-list parsing, the lists read from the
 * standby policy, and skip-when-nothing-is-enabled (the e2e matrix is stock,
 * so there they all skip; a run given `--features` with the add-ons proves
 * them; no SSH is involved, the remote is injected).
 */
import { describe, expect, it } from 'vitest';
import { withBuiltInRedis } from '../../e2e/checks/feature-redis.js';
import type { RemoteRun } from '../../e2e/checks/ha-integrity.js';
import {
  buildN8nKeyFingerprintCommand,
  checkN8nKeyShared,
  checkPromotedAddonsReady,
  checkPromotedPrimaryOnlyRunning,
  checkStandbyPrimaryOnlyAbsent,
  enabledAddons,
  parseContainerStates,
  parseN8nKeyFingerprint,
  parseReadyDeployments,
} from '../../e2e/checks/standby-addons.js';

const KEY = '/tmp/key';
const IP = '203.0.113.20';
const P = 'quorum';
const FEATURES = ['observability', 'n8n', 'metabase', 'redis'];

function runner(output: string, ok = true): RemoteRun & { calls: string[] } {
  const calls: string[] = [];
  const run = (async (_ip: string, remote: string) => {
    calls.push(remote);
    return ok ? { ok: true, output } : { ok: false, output: '', error: 'boom' };
  }) as RemoteRun & { calls: string[] };
  run.calls = calls;
  return run;
}
const ps = (...names: string[]) => `${names.join('\n')}\nPROBE_DONE`;
const base = { mode: 'compose-ha' as const, projectName: P, sshKeyPath: KEY, features: FEATURES };

describe('parseContainerStates', () => {
  const names = (output: string | null | undefined) => {
    const states = parseContainerStates(output);
    return states ? [...states.keys()] : null;
  };
  it('returns the names without the sentinel', () => {
    expect(names(ps('quorum-db', 'quorum-app'))).toEqual(['quorum-db', 'quorum-app']);
  });
  it('is null without the sentinel (a truncated or empty read proves nothing)', () => {
    expect(names('quorum-db\n')).toBeNull();
    expect(names('')).toBeNull();
    expect(names(undefined)).toBeNull();
  });
  it('an empty list with the sentinel is an empty list', () => {
    expect(names('PROBE_DONE')).toEqual([]);
  });
});

describe('feature selection', () => {
  it('enabledAddons keeps only declared add-ons', () => {
    expect(enabledAddons(['n8n', 'bogus'])).toEqual(['n8n']);
  });
  it('the stock set enables no add-on', () => {
    expect(enabledAddons([])).toEqual([]);
  });
  it('every k8s deploy runs Redis, and compose only with `--features redis`', () => {
    for (const mode of ['k8s', 'k8s-ha'] as const) {
      expect(withBuiltInRedis(mode, [])).toEqual(['redis']);
      expect(withBuiltInRedis(mode, ['redis', 'n8n'])).toEqual(['redis', 'n8n']);
    }
    for (const mode of ['compose', 'compose-ha'] as const) {
      expect(withBuiltInRedis(mode, [])).toEqual([]);
      expect(withBuiltInRedis(mode, ['redis'])).toEqual(['redis']);
    }
  });
});

describe('standby_primary_only_absent', () => {
  it('passes when no scaled add-on container exists (setup containers included)', async () => {
    const run = runner(ps('quorum-db', 'quorum-app', 'quorum-redis'));
    const r = await checkStandbyPrimaryOnlyAbsent({ ...base, standbyIp: IP, run });
    expect(r.status).toBe('pass');
    expect(run.calls[0]).toContain('docker ps -a');
  });
  it('fails naming a leftover add-on container or setup', async () => {
    const r = await checkStandbyPrimaryOnlyAbsent({
      ...base,
      standbyIp: IP,
      run: runner(ps('quorum-db', 'quorum-n8n', 'quorum-metabase-setup')),
    });
    expect(r.status).toBe('fail');
    expect(r.errorMessage).toContain('quorum-n8n');
    expect(r.errorMessage).toContain('quorum-metabase-setup');
  });
  it('skips with no primary-only add-on enabled', async () => {
    const run = runner(ps());
    const r = await checkStandbyPrimaryOnlyAbsent({
      ...base,
      features: ['observability', 'redis'],
      standbyIp: IP,
      run,
    });
    expect(r.status).toBe('skip');
    expect(run.calls).toEqual([]);
  });
  it('fails on a missing handle, a failed read, or an unreadable list', async () => {
    const never = runner(ps());
    expect(
      (await checkStandbyPrimaryOnlyAbsent({ ...base, standbyIp: null, run: never })).status,
    ).toBe('fail');
    expect(
      (
        await checkStandbyPrimaryOnlyAbsent({
          ...base,
          sshKeyPath: null,
          standbyIp: IP,
          run: never,
        })
      ).status,
    ).toBe('fail');
    expect(never.calls).toEqual([]);
    expect(
      (await checkStandbyPrimaryOnlyAbsent({ ...base, standbyIp: IP, run: runner('', false) }))
        .status,
    ).toBe('fail');
    expect(
      (await checkStandbyPrimaryOnlyAbsent({ ...base, standbyIp: IP, run: runner('quorum-db') }))
        .status,
    ).toBe('fail');
  });
});

describe('promoted_primary_only_running', () => {
  const up = (name: string, state = 'running') => `${name}\t${state}`;
  it('parses name and state per line', () => {
    const out = ps(up('quorum-n8n'), up('quorum-metabase', 'restarting'));
    expect([...(parseContainerStates(out) as Map<string, string>)]).toEqual([
      ['quorum-n8n', 'running'],
      ['quorum-metabase', 'restarting'],
    ]);
    expect(parseContainerStates('quorum-n8n\trunning')).toBeNull();
  });
  it('passes when n8n and metabase run (setups are not required)', async () => {
    const run = runner(
      ps(up('quorum-db'), up('quorum-app'), up('quorum-n8n'), up('quorum-metabase')),
    );
    const r = await checkPromotedPrimaryOnlyRunning({ ...base, primaryIp: IP, run });
    expect(r.status).toBe('pass');
    expect(run.calls[0]).not.toContain('-a ');
    expect(run.calls[0]).toContain('{{.State}}');
  });
  it('a restarting container does not pass (docker ps lists it, but it is not serving)', async () => {
    const r = await checkPromotedPrimaryOnlyRunning({
      ...base,
      primaryIp: IP,
      run: runner(ps(up('quorum-n8n'), up('quorum-metabase', 'restarting'))),
    });
    expect(r.status).toBe('fail');
    expect(r.errorMessage).toContain('quorum-metabase (restarting)');
    expect(r.errorMessage).not.toContain('quorum-n8n');
  });
  it('fails naming the add-on that is not running', async () => {
    const r = await checkPromotedPrimaryOnlyRunning({
      ...base,
      primaryIp: IP,
      run: runner(ps(up('quorum-db'), up('quorum-n8n'))),
    });
    expect(r.status).toBe('fail');
    expect(r.errorMessage).toContain('quorum-metabase');
    expect(r.errorMessage).not.toContain('quorum-n8n,');
  });
  it('skips with none enabled and fails without a handle', async () => {
    expect(
      (await checkPromotedPrimaryOnlyRunning({ ...base, features: [], primaryIp: IP })).status,
    ).toBe('skip');
    expect((await checkPromotedPrimaryOnlyRunning({ ...base, primaryIp: null })).status).toBe(
      'fail',
    );
  });
});

describe('promoted_addons_ready', () => {
  const deployments = (...items: Array<[string, number | undefined]>) =>
    JSON.stringify({
      items: items.map(([name, readyReplicas]) => ({
        metadata: { name },
        status: readyReplicas === undefined ? {} : { readyReplicas },
      })),
    });
  const k8s = { ...base, mode: 'k8s-ha' as const };
  it('parses ready deployments, null when unparseable', () => {
    expect([...(parseReadyDeployments(deployments(['n8n', 1], ['x', 0])) as Set<string>)]).toEqual([
      'n8n',
    ]);
    expect(parseReadyDeployments('nope')).toBeNull();
    expect(parseReadyDeployments('{}')).toBeNull();
  });
  /** A fake clock: sleep advances it, so the deadline is reached without waiting. */
  const clock = () => {
    let t = 0;
    const sleeps: number[] = [];
    return {
      now: () => t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
      sleeps,
    };
  };
  /** Answers each read with the next output in turn (the last one repeats). */
  const sequence = (...outputs: string[]): RemoteRun & { calls: string[] } => {
    const calls: string[] = [];
    const run = (async (_ip: string, remote: string) => {
      calls.push(remote);
      return { ok: true, output: outputs[Math.min(calls.length - 1, outputs.length - 1)] };
    }) as RemoteRun & { calls: string[] };
    run.calls = calls;
    return run;
  };
  it('passes when every carbon8 add-on deployment is ready', async () => {
    const run = runner(deployments(['n8n', 1], ['metabase', 2], ['redis', 1], ['app', 2]));
    const c = clock();
    expect((await checkPromotedAddonsReady({ ...k8s, primaryIp: IP, run, ...c })).status).toBe(
      'pass',
    );
    expect(c.sleeps).toEqual([]);
  });
  it('waits for a slow add-on (metabase cold start) to become ready within the deadline', async () => {
    const run = sequence(
      deployments(['n8n', 1], ['metabase', 0], ['redis', 1]),
      deployments(['n8n', 1], ['metabase', 0], ['redis', 1]),
      deployments(['n8n', 1], ['metabase', 1], ['redis', 1]),
    );
    const c = clock();
    const r = await checkPromotedAddonsReady({ ...k8s, primaryIp: IP, run, ...c });
    expect(r.status).toBe('pass');
    expect(run.calls).toHaveLength(3);
  });
  it('fails at the single 600s deadline naming a zero, absent, or status-less deployment', async () => {
    const run = sequence(deployments(['n8n', 0], ['redis', undefined]));
    const c = clock();
    const r = await checkPromotedAddonsReady({ ...k8s, primaryIp: IP, run, ...c });
    expect(r.status).toBe('fail');
    for (const n of ['n8n', 'metabase', 'redis']) expect(r.errorMessage).toContain(n);
    expect(r.errorMessage).toContain('600s');
    expect(c.now()).toBeGreaterThanOrEqual(600_000);
    // One deadline: the polling stops at it, it never grows.
    expect(c.now()).toBeLessThan(600_000 + 15_000);
  });
  it('a failed or unreadable read fails at once, it does not keep polling', async () => {
    const c = clock();
    const bad = await checkPromotedAddonsReady({
      ...k8s,
      primaryIp: IP,
      run: sequence(deployments(['n8n', 0]), 'garbage'),
      ...c,
    });
    expect(bad.status).toBe('fail');
    expect(bad.errorMessage).toContain('unreadable');
    expect(c.sleeps).toHaveLength(1);
  });
  it('checks the built-in Redis on k8s-ha with no add-on enabled', async () => {
    const stock = { ...k8s, features: [], primaryIp: IP, ...clock() };
    const ready = await checkPromotedAddonsReady({
      ...stock,
      run: runner(deployments(['redis', 1])),
    });
    expect(ready).toMatchObject({ status: 'pass', details: { deployments: ['redis'] } });
    const down = await checkPromotedAddonsReady({
      ...stock,
      run: runner(deployments(['redis', 0])),
    });
    expect(down.status).toBe('fail');
    expect(down.errorMessage).toContain('redis');
  });
  it('skips with no add-on enabled off k8s and fails without a handle or on bad reads', async () => {
    expect((await checkPromotedAddonsReady({ ...base, features: [], primaryIp: IP })).status).toBe(
      'skip',
    );
    expect((await checkPromotedAddonsReady({ ...k8s, primaryIp: null })).status).toBe('fail');
    expect(
      (await checkPromotedAddonsReady({ ...k8s, primaryIp: IP, run: runner('', false) })).status,
    ).toBe('fail');
    expect(
      (await checkPromotedAddonsReady({ ...k8s, primaryIp: IP, run: runner('garbage') })).status,
    ).toBe('fail');
  });
});

describe('n8n_key_shared', () => {
  const FP_A = 'a'.repeat(64);
  const FP_B = 'b'.repeat(64);
  const probe = (fp: string) => `FP=${fp}\nPROBE_DONE`;
  /** Answers the primary and the standby from a per-IP table. */
  const perIp = (table: Record<string, { ok: boolean; output: string }>): RemoteRun =>
    (async (ip: string) => ({ error: 'boom', ...table[ip] })) as RemoteRun;
  const P_IP = '203.0.113.1';
  const S_IP = '203.0.113.2';
  const o = { ...base, primaryIp: P_IP, standbyIp: S_IP };

  it('parses fingerprints, MISSING, and unreadable output', () => {
    expect(parseN8nKeyFingerprint(probe(FP_A))).toBe(FP_A);
    expect(parseN8nKeyFingerprint(probe('MISSING'))).toBe('MISSING');
    expect(parseN8nKeyFingerprint('FP=abc\nPROBE_DONE')).toBeNull();
    expect(parseN8nKeyFingerprint(`FP=${FP_A}`)).toBeNull();
  });
  it('the command fingerprints remotely and never prints the value', () => {
    for (const mode of ['compose-ha', 'k8s-ha'] as const) {
      const cmd = buildN8nKeyFingerprintCommand(mode, P);
      expect(cmd).toContain('sha256sum');
      expect(cmd).toContain('N8N_ENCRYPTION_KEY');
      expect(cmd).not.toMatch(/echo "?\$v/);
    }
    expect(buildN8nKeyFingerprintCommand('k8s-ha', P)).toContain('carbon8-infra-secrets');
    expect(buildN8nKeyFingerprintCommand('compose-ha', P)).toContain('/opt/quorum/.env');
  });
  it('passes on equal fingerprints', async () => {
    const run = perIp({
      [P_IP]: { ok: true, output: probe(FP_A) },
      [S_IP]: { ok: true, output: probe(FP_A) },
    });
    expect((await checkN8nKeyShared({ ...o, run })).status).toBe('pass');
  });
  it('fails on different fingerprints without leaking values', async () => {
    const run = perIp({
      [P_IP]: { ok: true, output: probe(FP_A) },
      [S_IP]: { ok: true, output: probe(FP_B) },
    });
    const r = await checkN8nKeyShared({ ...o, run });
    expect(r.status).toBe('fail');
    expect(r.errorMessage).toContain('differs');
  });
  it('fails when missing on either side', async () => {
    for (const [a, b] of [
      ['MISSING', FP_A],
      [FP_A, 'MISSING'],
    ]) {
      const run = perIp({
        [P_IP]: { ok: true, output: probe(a) },
        [S_IP]: { ok: true, output: probe(b) },
      });
      const r = await checkN8nKeyShared({ ...o, run });
      expect(r.status).toBe('fail');
      expect(r.errorMessage).toContain('missing');
    }
  });
  it('fails when a side is unreadable or unreachable', async () => {
    const good = { ok: true, output: probe(FP_A) };
    expect(
      (
        await checkN8nKeyShared({
          ...o,
          run: perIp({ [P_IP]: good, [S_IP]: { ok: true, output: 'junk' } }),
        })
      ).status,
    ).toBe('fail');
    expect(
      (
        await checkN8nKeyShared({
          ...o,
          run: perIp({ [P_IP]: good, [S_IP]: { ok: false, output: '' } }),
        })
      ).status,
    ).toBe('fail');
    expect((await checkN8nKeyShared({ ...o, standbyIp: null })).status).toBe('fail');
  });
  it('skips only when n8n is not enabled', async () => {
    expect((await checkN8nKeyShared({ ...o, features: ['metabase', 'redis'] })).status).toBe(
      'skip',
    );
  });
});
