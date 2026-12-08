/**
 * request() is fetch for the background calls every command makes to our own
 * site, and an abort closes its connection at once. Node's fetch keeps the
 * connection attempt for 10 s after an abort, which kept every command alive
 * that long while the site did not answer (0.57.0, `carbon8 down -orphans`).
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { recordCommandStart, settlePendingTelemetry } from '../../../src/lib/telemetry/index.js';
import { request } from '../../../src/lib/telemetry/request.js';
import { refreshUpdateCache } from '../../../src/lib/telemetry/update-check.js';
import { settlesWithin, silentSite } from '../../_shared/silent-site.js';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
async function site() {
  const s = await silentSite();
  cleanups.push(s.close);
  return s;
}

describe('request', () => {
  it('closes a connection that is still being opened when it is aborted', async () => {
    const s = await site();
    const controller = new AbortController();
    const pending = request(`${s.url}/x`, {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    });
    await s.sawOpen;
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    expect(await settlesWithin(1000, s.sawClose)).toBe(true);
  });

  it('rejects an already aborted request without connecting', async () => {
    const s = await site();
    await expect(request(s.url, { signal: AbortSignal.abort() })).rejects.toBeDefined();
    expect(await settlesWithin(100, s.sawOpen)).toBe(false);
  });

  it('answers like fetch: ok, status and the parsed body', async () => {
    const server = http.createServer((req, res) => {
      res.statusCode = req.url === '/missing' ? 404 : 200;
      res.end(JSON.stringify({ latest: '1.2.3', method: req.method }));
    });
    cleanups.push(() => server.close());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await request(`${base}/version`);
    expect([res.ok, res.status, await res.json()]).toEqual([
      true,
      200,
      { latest: '1.2.3', method: 'GET' },
    ]);
    expect((await request(`${base}/missing`)).ok).toBe(false);
  });
});

describe('a command while the site never answers', () => {
  it('has closed the usage event once the exit path has settled it', async () => {
    const s = await site();
    recordCommandStart('down', {
      env: { CARBON8_API_BASE: s.url } as NodeJS.ProcessEnv,
      cwd: createTempDir('vc-t-proj-'),
      stateDir: createTempDir('vc-t-state-'),
    });
    expect(await settlesWithin(1000, s.sawOpen)).toBe(true);
    await settlePendingTelemetry({ graceMs: 20 });
    expect(await settlesWithin(1000, s.sawClose)).toBe(true);
  });

  it('has closed the update check too, and the next command asks again', async () => {
    const s = await site();
    const stateDir = createTempDir('vc-t-state-');
    const env = { CARBON8_API_BASE: s.url } as NodeJS.ProcessEnv;
    const check = refreshUpdateCache({ env, stateDir });
    expect(await settlesWithin(1000, s.sawOpen)).toBe(true);
    await settlePendingTelemetry({ graceMs: 20 });
    expect(await settlesWithin(1000, s.sawClose)).toBe(true);
    await check;
    // Nothing recorded: a check the exit cut short is not a failed attempt.
    let asked = 0;
    await refreshUpdateCache({
      env,
      stateDir,
      fetchImpl: (async () => {
        asked++;
        return { ok: false };
      }) as never,
    });
    expect(asked).toBe(1);
  });

  // The whole CLI, as a user runs it: about 10 s before the fix.
  it('exits as fast as a command that asks the site nothing', async () => {
    const s = await site();
    const run = (extra: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const started = performance.now();
        const child = spawn(process.execPath, [join(REPO_ROOT, 'src', 'cli.js'), 'next'], {
          cwd: createTempDir('vc-t-proj-'),
          stdio: 'ignore',
          env: {
            PATH: process.env.PATH,
            HOME: createTempDir('vc-t-home-'),
            CARBON8_HOME: createTempDir('vc-t-state-'),
            CARBON8_API_BASE: s.url,
            ...extra,
          },
        });
        child.on('error', reject);
        child.on('exit', () => resolve(performance.now() - started));
      });
    const quiet = await run({ CI: 'true' });
    const asking = await run({});
    expect(await settlesWithin(0, s.sawOpen)).toBe(true);
    expect(asking - quiet).toBeLessThan(1500);
  }, 60_000);
});
