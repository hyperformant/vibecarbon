/**
 * Every network call a sweep makes has a bound that fails loudly.
 *
 * 2026-12-01, proof run 2: `sweep-project.ts` finished Hetzner, went quiet in
 * the DigitalOcean section and ran until the operator's 600 s timeout killed
 * it (exit 124), so Linode, Vultr and Scaleway were never swept. The Spaces
 * ListBuckets client the sweep built had no bound (the AWS SDK has none by
 * default), and every REST call went through a bare fetch().
 */
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';
import { boundedFetch, SWEEP_HTTP_TIMEOUT_MS } from '../../e2e/utils/bounded-fetch.js';

// The sweep's S3 bounds, cut to 300 ms so a real silent server proves them.
vi.mock('../../e2e/utils/bounded-fetch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../e2e/utils/bounded-fetch.js')>()),
  SWEEP_S3_TIMEOUTS: { connectionTimeout: 300, socketTimeout: 300 },
}));

let silent: net.Server;
let port: number;
beforeAll(async () => {
  silent = net.createServer((socket) => socket.on('error', () => {}));
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  port = (silent.address() as net.AddressInfo).port;
});
afterAll(() => silent.close());

describe('boundedFetch', () => {
  it('gives every request the sweep bound, and ends on a server that never answers', async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(300));
    try {
      const err = await boundedFetch(`http://127.0.0.1:${port}/`).catch((e) => e);
      expect(err.name).toBe('TimeoutError');
      expect(spy).toHaveBeenCalledWith(SWEEP_HTTP_TIMEOUT_MS);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps a caller's own signal", async () => {
    const err = await boundedFetch(`http://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(200),
    }).catch((e) => e);
    expect(err.name).toBe('TimeoutError');
  });
});

describe('the DigitalOcean sweep with a silent Spaces endpoint', () => {
  it('reads the buckets as unreadable and finishes, naming the region', async () => {
    const { DigitalOceanSpacesProvider } = (await import(
      '../../../src/lib/providers/digitalocean-spaces.js'
      // biome-ignore lint/suspicious/noExplicitAny: JS module interop
    )) as any;
    const saved = { ...DigitalOceanSpacesProvider.ENDPOINTS };
    for (const r of Object.keys(saved)) {
      DigitalOceanSpacesProvider.ENDPOINTS[r] = `http://127.0.0.1:${port}`;
    }
    const { sweepOrphanedDigitalOceanResources } = await import(
      '../../e2e/utils/sweep-digitalocean.js'
    );
    const empty = { items: [], complete: true };
    const page = async () => ({ ok: true, status: 200, json: async () => ({}) });
    try {
      const outcome = await Promise.race([
        sweepOrphanedDigitalOceanResources('[t]', 'testapp-silent-1', {
          provider: {
            listServersDetailed: async () => empty,
            listVolumesDetailed: async () => empty,
          } as never,
          fetchImpl: page as never,
          spacesKey: 'k',
          spacesSecret: 's',
        }),
        new Promise<string>((resolve) => setTimeout(() => resolve('still hanging'), 20_000)),
      ]);
      expect(outcome).not.toBe('still hanging');
      expect((outcome as { enumFailed: boolean }).enumFailed).toBe(true);
    } finally {
      Object.assign(DigitalOceanSpacesProvider.ENDPOINTS, saved);
    }
  }, 30_000);
});

describe('census: the sweeps use no unbounded network call', () => {
  const files = [
    ...sourceFiles(join(REPO_ROOT, 'tests/e2e/utils'), { exts: ['.ts', '.js'] }).filter(
      (f) => /\/(sweep-[^/]*|provider-pages)\.(ts|js)$/.test(f) || f.endsWith('state-store.ts'),
    ),
    ...sourceFiles(join(REPO_ROOT, 'scripts'), { exts: ['.js'] }).filter((f) =>
      /\/sweep-[^/]*\.js$/.test(f),
    ),
    join(REPO_ROOT, 'tests/e2e/sweep-project.ts'),
  ];
  const code = (f: string) =>
    readFileSync(f, 'utf-8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');

  it('scans the sweeps', () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  it('no bare fetch( and no `?? fetch` default: boundedFetch is the one', () => {
    const offenders = files.filter((f) => /(^|[^.\w])fetch\(|\?\?\s*fetch\b/.test(code(f)));
    expect(offenders.map((f) => f.slice(REPO_ROOT.length + 1))).toEqual([]);
  });

  it('every `new S3Client(` passes a requestHandler', () => {
    const offenders = files.filter((f) => {
      const text = code(f);
      return [...text.matchAll(/new S3Client\(\{/g)].some((m) => {
        let depth = 0;
        let end = m.index + 'new S3Client('.length;
        for (; end < text.length; end++) {
          if (text[end] === '{') depth++;
          else if (text[end] === '}' && --depth === 0) break;
        }
        return !/\brequestHandler\s*:/.test(text.slice(m.index, end));
      });
    });
    expect(offenders).toEqual([]);
  });
});
