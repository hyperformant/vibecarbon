/**
 * Unit tests for runKubectlWithRetry / KUBECTL_TRANSIENT_PATTERN.
 *
 * A freshly-bootstrapped k3s control plane can drop an http2 connection
 * mid-RPC during applyK3sManifests, surfacing as a `http2: client
 * connection lost` stderr on an otherwise-valid kubectl call — the helper
 * retries those signatures so a single transient doesn't kill the entire
 * deploy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';

// vi.useFakeTimers() does not fake `node:timers/promises` (sinon limitation),
// so route runWithRetry's sleep through the faked global setTimeout — mirrors
// tests/unit/lib/retry.test.ts. Without this, the 2s/4s backoff between
// retries runs as REAL wall-clock delay.
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms?: number, value?: unknown) =>
    new Promise((resolve) => setTimeout(() => resolve(value), ms)),
}));

const spawnMock = vi.fn();
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    spawn: (...args: unknown[]) => spawnMock(...args),
  };
});

const { applyKustomization, runKubectlWithRetry, KUBECTL_TRANSIENT_PATTERN } = await import(
  '../../../src/lib/deploy/k8s/k3s.js'
);

/** Minimal ChildProcess stand-in for runCommandAsync's silent:true path. */
function fakeChild(code: number, stdout = '', stderr = '') {
  const writtenStdin: string[] = [];
  const child = {
    stdin: {
      write: (data: string) => {
        writtenStdin.push(data);
        return true;
      },
      end: () => {},
    },
    stdout: {
      on(event: string, cb: (chunk: Buffer) => void) {
        if (event === 'data' && stdout) queueMicrotask(() => cb(Buffer.from(stdout)));
        return child;
      },
    },
    stderr: {
      on(event: string, cb: (chunk: Buffer) => void) {
        if (event === 'data' && stderr) queueMicrotask(() => cb(Buffer.from(stderr)));
        return child;
      },
    },
    on(event: string, cb: (...a: unknown[]) => void) {
      if (event === 'close') {
        // Let any queued stdout/stderr 'data' microtasks flush first so
        // runCommandAsync's accumulated buffers are populated before close.
        Promise.resolve()
          .then(() => Promise.resolve())
          .then(() => cb(code));
      }
      return child;
    },
    writtenStdin,
  };
  return child;
}

function ok(stdout = '') {
  return fakeChild(0, stdout);
}
function fail(stderr: string) {
  return fakeChild(1, '', stderr);
}

// pollUntil/runWithRetry schedule a NEW timer after each attempt, so a single
// runAllTimersAsync can't drain the chain — advance the clock in fixed steps
// and stop as soon as the promise actually settles. Mirrors retry.test.ts.
async function settled<T>(p: Promise<T>) {
  let done = false;
  const r = p.then(
    (v) => {
      done = true;
      return { ok: true as const, v };
    },
    (e) => {
      done = true;
      return { ok: false as const, e };
    },
  );
  while (!done) {
    await vi.advanceTimersByTimeAsync(1000);
  }
  return r;
}

beforeEach(() => {
  spawnMock.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('KUBECTL_TRANSIENT_PATTERN', () => {
  it('matches the http2-connection-lost signature observed in 2026-04-29 k8s-ha runs', () => {
    const stderr =
      'E0429 07:33:32.023375 2067683 request.go:1196] "Unexpected error when reading response body" err="http2: client connection lost"\nerror: unexpected error when reading response body. Please retry. Original error: http2: client connection lost';
    expect(KUBECTL_TRANSIENT_PATTERN.test(stderr)).toBe(true);
  });

  it('matches each transient signature individually', () => {
    for (const sig of [
      'http2: client connection lost',
      'connection reset by peer',
      'context deadline exceeded',
      'unexpected EOF',
      'i/o timeout',
      'TLS handshake error',
      'unexpected error when reading response body',
      // cross-cluster API blip (k8s-ha standby control-plane)
      'read tcp 192.168.8.157:51002->77.42.19.162:6443: read: connection timed out',
    ]) {
      expect(KUBECTL_TRANSIENT_PATTERN.test(sig)).toBe(true);
    }
  });

  it('matches the apiserver→webhook broken-pipe (DO k8s restore re-deploy, run 32659821814)', () => {
    // The apiserver's own transport to the (admission-proven) cert-manager
    // webhook dropped mid-write and surfaced through kubectl as a server-side
    // InternalError. The ladder existed at the apply site and never engaged:
    // no pattern knew the `broken pipe` spelling. Verbatim capture:
    const stderr =
      'Error from server (InternalError): error when creating ' +
      '"/tmp/vibecarbon-e2e-56f929b0/citest-k8s/k8s/infra/cert-manager-resources": ' +
      'Internal error occurred: failed calling webhook "webhook.cert-manager.io": ' +
      'failed to call webhook: Post "https://cert-manager-webhook.cert-manager.svc:443/validate?timeout=30s": ' +
      'write tcp 127.0.0.1:39360->127.0.0.1:6443: write: broken pipe';
    expect(KUBECTL_TRANSIENT_PATTERN.test(stderr)).toBe(true);
  });

  it('does NOT blanket-match webhook failures — a webhook 500 stays fatal', () => {
    // Only the transport spelling is transient. A webhook that answers with
    // an error is a real regression (admission was already proven upstream).
    for (const sig of [
      'failed calling webhook "webhook.cert-manager.io": received 500 Internal Server Error',
      'admission webhook "webhook.cert-manager.io" denied the request: spec.acme.solvers: Invalid value',
    ]) {
      expect(KUBECTL_TRANSIENT_PATTERN.test(sig)).toBe(false);
    }
  });

  it('does not match a regular kubectl 404 / not-found error', () => {
    expect(
      KUBECTL_TRANSIENT_PATTERN.test('Error from server (NotFound): deployment "foo" not found'),
    ).toBe(false);
  });

  it('does not match a typical YAML parse error', () => {
    expect(
      KUBECTL_TRANSIENT_PATTERN.test('error: error parsing STDIN: error converting YAML to JSON'),
    ).toBe(false);
  });
});

describe('runKubectlWithRetry', () => {
  it('runs kubectl once when the first attempt succeeds', async () => {
    const child = ok('namespace/vibecarbon created\n');
    spawnMock.mockReturnValueOnce(child);
    await settled(runKubectlWithRetry(['apply', '-f', '-'], { env: {}, input: 'yaml' }));
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnMock.mock.calls[0];
    expect(cmd).toBe('kubectl');
    expect(args).toEqual(['apply', '-f', '-']);
    expect(opts.stdio).toBe('pipe');
    // `input` is written to the child's stdin (not passed as a spawn option
    // — that's the runCommandAsync contract).
    expect(child.writtenStdin.join('')).toBe('yaml');
  });

  it('retries on transient http2 error and succeeds on the second attempt', async () => {
    spawnMock.mockReturnValueOnce(fail('http2: client connection lost'));
    spawnMock.mockReturnValueOnce(ok());
    const r = await settled(runKubectlWithRetry(['apply', '-f', '-'], { env: {} }));
    expect(r.ok).toBe(true);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('retries `connection refused` — the apiserver-mid-cycle wording (2026-08-07 sweep)', async () => {
    spawnMock.mockReturnValueOnce(
      fail(
        'The connection to the server 10.43.0.1:443 was refused - dial tcp 10.43.0.1:443: connect: connection refused',
      ),
    );
    spawnMock.mockReturnValueOnce(ok());
    const r = await settled(runKubectlWithRetry(['get', 'nodes'], { env: {} }));
    expect(r.ok).toBe(true);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('matches transient wording arriving on the MESSAGE when stderr is empty (haystack join)', async () => {
    // runCommandAsync always assigns stderr (empty string when nothing was
    // written) — the old `err.stderr ?? err.message` never fell through, so
    // an empty-stderr failure could never match any pattern.
    const child = fail('');
    spawnMock.mockReturnValueOnce(child);
    spawnMock.mockReturnValueOnce(ok());
    // Simulate the transient text landing in the thrown message only: an
    // empty-stderr close builds `Command failed: kubectl …` — inject the
    // wording via the argv so it lands in the message.
    const r = await settled(
      runKubectlWithRetry(['get', 'pods', '--context=connection timed out'], { env: {} }),
    );
    expect(r.ok).toBe(true);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('throws immediately on a non-transient error without retrying', async () => {
    spawnMock.mockReturnValueOnce(fail('Error from server (Forbidden): forbidden'));
    const r = await settled(
      runKubectlWithRetry(['apply', '-f', '-'], { env: {}, description: 'apply forbidden' }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.e.message).toMatch(/apply forbidden failed.*forbidden/i);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after 3 transient attempts and throws with stderr tail', async () => {
    spawnMock
      .mockReturnValueOnce(fail('http2: client connection lost'))
      .mockReturnValueOnce(fail('http2: client connection lost'))
      .mockReturnValueOnce(fail('http2: client connection lost (final)'));
    const r = await settled(
      runKubectlWithRetry(['apply', '-f', '-'], { env: {}, description: 'final retry' }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.e.message).toMatch(/final retry failed.*http2: client connection lost/i);
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });

  it('returns captured stdout when captureStdout=true', async () => {
    spawnMock.mockReturnValueOnce(ok('["arg1","--nodes={{ARG_PLACEHOLDER}}"]'));
    const r = await settled(
      runKubectlWithRetry(['get', 'deploy/cluster-autoscaler', '-o', 'jsonpath=...'], {
        env: {},
        captureStdout: true,
      }),
    );
    expect(r).toEqual({ ok: true, v: '["arg1","--nodes={{ARG_PLACEHOLDER}}"]' });
  });

  it('passes env through to the exec layer (e.g. KUBECONFIG)', async () => {
    spawnMock.mockReturnValueOnce(ok());
    await settled(
      runKubectlWithRetry(['version'], {
        env: { KUBECONFIG: '/tmp/kubeconfig-e4-primary' },
      }),
    );
    const opts = spawnMock.mock.calls[0][2];
    expect(opts.env).toEqual({ KUBECONFIG: '/tmp/kubeconfig-e4-primary' });
  });
});

// The webhook warm-up and psql lifecycle opt-in suites that lived here are
// REMOVED with the ladders they tested (band-aid removal, 2026-08-16): the
// admission probe and the pg-accepting gate close those windows at the
// source, and their incident shapes are preserved verbatim in
// tests/unit/deploy/k8s-readiness.test.ts.

describe('applyKustomization', () => {
  // `kubectl apply` costs round trips per object, so from a laptop 130 ms from
  // the cluster the same manifests took 27.1 s against 4.5 s on the master
  // (real k3s on Hetzner, 2026-11-05). Applying there leaves a deploy's time
  // depending on the servers, not on where the operator happens to sit.
  const master = { ip: '203.0.113.7', sshKeyPath: '/keys/id' };
  const env = { KUBECONFIG: '/tmp/local-kubeconfig' } as NodeJS.ProcessEnv;
  const rendered = 'kind: Namespace\n---\nkind: Secret\n';

  const callOf = (index: number) => {
    const [cmd, args, opts] = spawnMock.mock.calls[index];
    return { cmd, args: args as string[], opts };
  };

  it('renders on this machine, because the directory only exists here', async () => {
    spawnMock.mockReturnValueOnce(ok(rendered)).mockReturnValueOnce(ok('applied'));
    await applyKustomization('/tmp/rendered-base', { env, master, description: 'base' });
    const render = callOf(0);
    expect(render.cmd).toBe('kubectl');
    expect(render.args).toEqual(['kustomize', '/tmp/rendered-base']);
    expect(render.opts.env.KUBECONFIG).toBe('/tmp/local-kubeconfig');
  });

  it('applies on the master, sending the rendered manifests over stdin', async () => {
    const applied = ok('namespace/vibecarbon created');
    spawnMock.mockReturnValueOnce(ok(rendered)).mockReturnValueOnce(applied);
    await applyKustomization('/tmp/rendered-base', { env, master, description: 'base' });
    const apply = callOf(1);
    expect(apply.cmd).toBe('ssh');
    expect(apply.args).toContain('root@203.0.113.7');
    expect(apply.args.at(-1)).toBe(
      "'env' 'KUBECONFIG=/etc/rancher/k3s/k3s.yaml' 'kubectl' 'apply' '-f' '-'",
    );
    expect(applied.writtenStdin.join('')).toBe(rendered);
  });

  it('applies what `render` makes of the manifests', async () => {
    const applied = ok('deployment.apps/cluster-autoscaler created');
    spawnMock.mockReturnValueOnce(ok('image: {{X}}\n')).mockReturnValueOnce(applied);
    await applyKustomization('/tmp/rendered-base', {
      env,
      master,
      description: 'base',
      render: (manifests: string) => manifests.replace('{{X}}', 'real'),
    });
    expect(applied.writtenStdin.join('')).toBe('image: real\n');
  });

  it('applies nothing when `render` leaves nothing (kubectl refuses an empty apply)', async () => {
    spawnMock.mockReturnValueOnce(ok(rendered));
    const out = await applyKustomization('/tmp/rendered-base', {
      env,
      master,
      description: 'base',
      render: () => '',
    });
    expect(out).toBe('');
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('retries a blip on the master the same way as one seen from here', async () => {
    spawnMock
      .mockReturnValueOnce(ok(rendered))
      .mockReturnValueOnce(fail('http2: client connection lost'))
      .mockReturnValueOnce(ok('applied'));
    const r = await settled(
      applyKustomization('/tmp/rendered-base', { env, master, description: 'base' }),
    );
    expect(r.ok).toBe(true);
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });

  it('fails with the description and what kubectl said on the master', async () => {
    spawnMock
      .mockReturnValueOnce(ok(rendered))
      .mockReturnValueOnce(fail('error: the namespace is immutable'));
    const r = await settled(
      applyKustomization('/tmp/rendered-base', { env, master, description: 'apply base' }),
    );
    expect(r.ok).toBe(false);
    expect((r as { e: Error }).e.message).toMatch(/apply base failed.*namespace is immutable/);
  });

  it('never applies a render that failed', async () => {
    spawnMock.mockReturnValueOnce(fail('error: accumulating resources'));
    const r = await settled(
      applyKustomization('/tmp/rendered-base', { env, master, description: 'base' }),
    );
    expect(r.ok).toBe(false);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('census: no kustomization is applied from the operator machine', () => {
    const src = readRepoFile('src/lib/deploy/k8s/k3s.js');
    expect(src).not.toMatch(/\['apply', '-k'/);
  });
});

describe('census: every psql-over-kubectl call site opts into the lifecycle ladder', () => {
  // A pattern only helps where it is passed. The 2026-08-14 failure was not a
  // missing regex, it was two call sites that never opted in — so the durable
  // guard walks the call sites rather than testing the regex again. A new
  // `kubectl exec ... psql` added without transientExtra fails here.
  const source = readRepoFile('src/lib/deploy/k8s/k3s.js');

  /** Span of each runKubectlWithRetry(...) call, by paren depth. */
  function callSites(src: string): { line: number; text: string }[] {
    const out: { line: number; text: string }[] = [];
    const re = /runKubectlWithRetry\(/g;
    let m: RegExpExecArray | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: standard exec loop
    while ((m = re.exec(src)) !== null) {
      let depth = 0;
      let i = m.index + m[0].length - 1;
      for (; i < src.length; i++) {
        if (src[i] === '(') depth++;
        else if (src[i] === ')' && --depth === 0) break;
      }
      out.push({ line: src.slice(0, m.index).split('\n').length, text: src.slice(m.index, i + 1) });
    }
    return out;
  }

  const sites = callSites(source);

  it('found the call sites (guards against a walk that stopped matching)', () => {
    expect(sites.length).toBeGreaterThan(5);
  });

  it('every psql-bearing step applyK3sManifests runs sits AFTER the pg-accepting gate — and none re-grows a ladder', () => {
    // Inverted 2026-08-16 (band-aid removal): the per-call lifecycle ladder is
    // deleted. The guard is the CONDITION — awaitPostgresAccepting proves the
    // db accepts before any psql runs — and this census pins two things: every
    // psql-bearing step is downstream of that gate in source order, and no call
    // site quietly reintroduces a lifecycle opt-in (the band-aid coming back
    // under the old name). Since the db is our own StatefulSet, WAL archiving
    // is a startup flag: the only psql steps left in the apply are the RLS
    // audit and anything a future change adds inside the function.
    const fnStart = source.indexOf('export async function applyK3sManifests(');
    expect(fnStart, 'applyK3sManifests must exist').toBeGreaterThan(-1);
    const fnEnd = source.indexOf('\nexport ', fnStart + 1);
    const body = source.slice(fnStart, fnEnd === -1 ? undefined : fnEnd);

    const gateIdx = body.indexOf('awaitPostgresAccepting({ env, dbPod: DB_POD })');
    expect(gateIdx, 'the pg-accepting gate must be wired').toBeGreaterThan(-1);
    expect(
      body.indexOf('awaitDbRollout({ env })'),
      'the gate re-proves the condition after the db rollout wait',
    ).toBeLessThan(gateIdx);

    const psqlSteps = [...body.matchAll(/'psql'|PsqlArgs\(|auditRls\(\{/g)].map(
      (m) => m.index ?? 0,
    );
    expect(psqlSteps.length, 'the RLS audit is a psql-bearing step').toBeGreaterThanOrEqual(1);
    for (const idx of psqlSteps) {
      const line = source.slice(0, fnStart + idx).split('\n').length;
      expect(
        idx,
        `k3s.js:${line}: psql-bearing step BEFORE the pg-accepting gate — it would race a ` +
          'mid-lifecycle database (the 0fbb296f RCA, reintroduced by reordering)',
      ).toBeGreaterThan(gateIdx);
    }

    const psqlSites = sites.filter((s) => s.text.includes("'psql'") || /PsqlArgs\(/.test(s.text));
    const regrown = psqlSites
      .filter((s) => /PSQL_LIFECYCLE|transientExtra/.test(s.text))
      .map((s) => `k3s.js:${s.line}`);
    expect(
      regrown,
      'A psql call site carries a lifecycle retry opt-in again — that is the band-aid this ' +
        'removal deleted. Fix the gate (or the regression behind the failure), do not re-absorb it:',
    ).toEqual([]);
  });
});

describe('rollout-status transient coverage census (d4 run 4, 2026-08-28)', () => {
  // kubectl's internal watch retries only survive drops on an ESTABLISHED
  // connection; a transient failure on the initial connect ("Unable to
  // connect to the server: net/http: TLS handshake timeout", 13s into a 300s
  // budget) exits kubectl immediately. A deploy-gating rollout wait on bare
  // runCommandAsync turns that blip into a failed deploy — the
  // cluster-autoscaler wait was the last such holdout. Every deploy-gating
  // `rollout status` must ride runKubectlWithRetry (or its own
  // transient-classified ladder, like rolloutApp's streaming variant, or be
  // explicitly non-fatal via ignoreError).
  it('k3s.js has no bare runCommandAsync rollout-status gate', () => {
    const src = readRepoFile('src/lib/deploy/k8s/k3s.js');
    const lines = src.split('\n');
    lines.forEach((line, i) => {
      if (!line.includes('runCommandAsync(')) return;
      const window = lines.slice(i, i + 12).join('\n');
      if (!(window.includes("'rollout'") && window.includes("'status'"))) return;
      expect(window, `k3s.js:${i + 1} bare runCommandAsync rollout-status gate`).toContain(
        'ignoreError: true',
      );
    });
  });
});
