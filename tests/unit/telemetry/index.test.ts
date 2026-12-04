import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  recordCommandStart,
  reportCrash,
  settlePendingTelemetry,
} from '../../../src/lib/telemetry/index.js';
import { recordedEnv } from '../../_shared/recorded-env.js';
import { createTempDir } from '../../_shared/temp-dir.js';

let stateDir: string;
let cwd: string;
const fetchImpl = vi.fn();

beforeEach(() => {
  stateDir = createTempDir('vc-t-state-');
  cwd = createTempDir('vc-t-proj-');
  fetchImpl.mockReset();
  fetchImpl.mockResolvedValue(new Response(null, { status: 204 }));
});

// A fake-timer test that times out skips its own finally; never leak fake
// timers into the next test.
afterEach(() => {
  vi.useRealTimers();
});

const manifest = {
  version: '1',
  projectName: 'secret-name',
  services: {},
  environments: {
    prod: recordedEnv('k8s-ha', { provider: 'hetzner', region: 'ash' }),
  },
};

const opts = () => ({ env: {} as NodeJS.ProcessEnv, cwd, stateDir, fetchImpl });

describe('recordCommandStart', () => {
  it('POSTs the exact event payload — and nothing more', async () => {
    const projectId = '3f0c1b9e-5d2a-4c7e-9b1f-0a6d8e4c2b17';
    writeFileSync(join(cwd, '.vibecarbon.json'), JSON.stringify({ ...manifest, projectId }));
    recordCommandStart('deploy', opts());
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://vibecarbon.com/api/v1/telemetry/events');
    const body = JSON.parse(init.body);
    expect(Object.keys(body).sort()).toEqual([
      'arch',
      'cli_version',
      'command',
      'deploy_target',
      'machine_id',
      'node_version',
      'platform',
      'project_id',
      'provider',
    ]);
    expect(body.command).toBe('deploy');
    // The id create wrote, read from the project config.
    expect(body.project_id).toBe(projectId);
    expect(body.provider).toBe('hetzner');
    // The tier, as the endpoint takes it: the record says `kubernetes` with
    // ha.enabled, which it would refuse.
    expect(body.deploy_target).toBe('k8s-ha');
    expect(body.node_version).toMatch(/^\d+\.\d+$/);
    expect(init.body).not.toContain('secret-name'); // project name never leaves
  });

  it('a project with no id sends a null project_id and writes nothing', async () => {
    // create writes the id; telemetry only reads it.
    const written = JSON.stringify(manifest);
    writeFileSync(join(cwd, '.vibecarbon.json'), written);
    recordCommandStart('status', opts());
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    expect(readFileSync(join(cwd, '.vibecarbon.json'), 'utf-8')).toBe(written);
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.project_id).toBeNull();
    expect(body.provider).toBe('hetzner');
  });

  it('sends null project fields outside a project', async () => {
    recordCommandStart('create', opts());
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.project_id).toBeNull();
    expect(body.provider).toBeNull();
    expect(body.deploy_target).toBeNull();
  });

  it('sends nothing when analytics is disabled', async () => {
    recordCommandStart('deploy', { ...opts(), env: { DO_NOT_TRACK: '1' } });
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('is silent when fetch rejects', async () => {
    fetchImpl.mockRejectedValue(new Error('offline'));
    expect(() => recordCommandStart('deploy', opts())).not.toThrow();
    await new Promise((r) => setTimeout(r, 50));
  });
});

describe('reportCrash', () => {
  it('POSTs a sanitized error payload to /errors', async () => {
    await reportCrash('deploy', new Error('boom'), opts());
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://vibecarbon.com/api/v1/telemetry/errors');
    const body = JSON.parse(init.body);
    expect(body.error_name).toBe('Error');
    expect(body.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it('resolves even when fetch hangs (2s cap)', async () => {
    // Real fetch() eventually settles a hung request once its AbortSignal
    // fires (post()'s own signal or, before that, this abort listener) —
    // mimic that here rather than a promise that never settles at all,
    // which would otherwise leak into pendingPosts across tests.
    fetchImpl.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    // Fake timers: the 2 s cap is crossed by advancing the clock, not waiting.
    vi.useFakeTimers();
    try {
      const done = reportCrash('deploy', new Error('boom'), opts());
      await vi.advanceTimersByTimeAsync(2000);
      await done;
    } finally {
      vi.useRealTimers();
    }
    // reportCrash's own 2s race gave up on the post but left it running,
    // same as it always has — clean it up the way cli.js's finally block
    // does in real usage, so it doesn't linger into later tests/assertions.
    await settlePendingTelemetry({ graceMs: 0 });
  }, 4000);

  it('does nothing when analytics is disabled', async () => {
    await reportCrash('deploy', new Error('boom'), { ...opts(), env: { CI: '1' } });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('settlePendingTelemetry', () => {
  it('aborts a hung post within ~graceMs and resolves', async () => {
    fetchImpl.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    recordCommandStart('deploy', opts());
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const { signal } = fetchImpl.mock.calls[0][1] as RequestInit;

    await settlePendingTelemetry({ graceMs: 50 });
    // The grace timer resolves settle either way; only the abort trips the signal
    // this early (post()'s own 3 s timeout has not fired).
    expect(signal?.aborted).toBe(true);
  });

  it('resolves promptly (without waiting the full grace) when the post already finished', async () => {
    recordCommandStart('deploy', opts());
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    // Let the fast, already-resolved fetch settle before we call settle.
    await new Promise((r) => setTimeout(r, 10));

    // Fake timers never fire the grace, so a settle that waited it would hang.
    vi.useFakeTimers();
    try {
      await settlePendingTelemetry({ graceMs: 250 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('is a no-op (resolves immediately) when nothing is in flight', async () => {
    vi.useFakeTimers();
    try {
      await settlePendingTelemetry();
    } finally {
      vi.useRealTimers();
    }
  });

  it('forgets an aborted post even when its fetch ignores the signal', async () => {
    fetchImpl.mockImplementation(() => new Promise(() => {}));
    recordCommandStart('deploy', opts());
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await settlePendingTelemetry({ graceMs: 10 });

    // Fake timers never fire the grace, so a settle still waiting on the
    // stuck post would hang here.
    vi.useFakeTimers();
    await settlePendingTelemetry({ graceMs: 250 });
  });

  it('never rejects', async () => {
    // Settles only on abort, like real fetch: a post that never settles stays
    // in the module-level pendingPosts and stalls every later settle test.
    fetchImpl.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    recordCommandStart('deploy', opts());
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await expect(settlePendingTelemetry({ graceMs: 10 })).resolves.toBeUndefined();
  });
});
