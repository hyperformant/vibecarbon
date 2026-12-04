/** The weekly read-only residue audit: classifier, summary, exit code, and the GET-only guarantee. */
import { DeleteBucketCommand, ListBucketsCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { testConfig } from '../../config.js';
import { attemptTagFor, runTagFor, scenarioDomain } from '../../e2e/utils/fresh-dns-names.js';
import {
  auditExitCode,
  classify,
  dnsRunTag,
  FIXTURES,
  type InventoryRow,
  inFlightRunTags,
  inventory,
  KIND_CONCURRENCY,
  listBucketsOnly,
  mapBounded,
  RESIDUE_MIN_AGE_MS,
  renderSummary,
} from '../../e2e/utils/residue-audit.js';

const NOW = Date.parse('2026-11-14T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const H = 3_600_000;
const row = (o: Partial<InventoryRow>): InventoryRow => ({
  provider: 'digitalocean',
  kind: 'server',
  name: 'x',
  ...o,
});

// A sample name for each fixture whose name is a pattern.
const SAMPLES: Record<string, string> = {
  'bucket:vc-e2e-state': 'vc-e2e-state-ci-abc123',
  'network:default': 'default-nyc3',
};
const sampleName = (f: (typeof FIXTURES)[number]) =>
  typeof f.name === 'string' ? f.name : SAMPLES[`${f.kind}:${f.why.split(' ')[0]}`];

describe('classify', () => {
  it('flags a testapp droplet older than 6 hours', () => {
    const r = row({ name: 'testapp-compose-1731000000000-abc123', createdAt: ago(7 * H) });
    expect(classify(r, NOW)).toBe('residue');
    expect(RESIDUE_MIN_AGE_MS).toBe(21_600_000);
  });

  it('calls a citest server 2 hours old in-flight, not residue', () => {
    const r = row({ name: 'citest-k8s-1731000000000-abc123-master', createdAt: ago(2 * H) });
    expect(classify(r, NOW)).toBe('in-flight');
  });

  it('treats an undated test-shaped row as residue', () => {
    expect(classify(row({ name: 'citest-x-1731000000000-abc123' }), NOW)).toBe('residue');
  });

  it('keeps every fixture out of the residue list', () => {
    expect(FIXTURES.length).toBeGreaterThan(0);
    for (const f of FIXTURES) {
      const name = sampleName(f);
      expect(name, `no sample for fixture ${f.kind} ${f.why}`).toBeTruthy();
      const r = row({ provider: f.provider === '*' ? 'hetzner' : f.provider, kind: f.kind, name });
      expect(classify({ ...r, createdAt: ago(900 * H) }, NOW)).toBe('fixture');
      expect(classify(r, NOW)).toBe('fixture');
    }
  });

  it('counts empty generic tags as expected and run tags as residue', () => {
    for (const t of [
      'role:db',
      'environment:cil1',
      'node-pool:worker-pool',
      'managed-by:vibecarbon',
    ]) {
      expect(classify(row({ kind: 'tag', name: t, count: 0 }), NOW)).toBe('expected');
    }
    expect(
      classify(row({ kind: 'tag', name: 'project:testapp-compose-1731000000000-abc123' }), NOW),
    ).toBe('residue');
    expect(
      classify(row({ kind: 'tag', name: 'cluster:citest-k8s-1731000000000-abc123' }), NOW),
    ).toBe('residue');
  });

  it('flags any stack, lock or backup in an e2e state bucket, but not meta.yaml', () => {
    const k = (name: string, createdAt?: string) =>
      row({ provider: 'hetzner', kind: 'state-object', name, createdAt });
    expect(classify(k('.pulumi/meta.yaml'), NOW)).toBe('fixture');
    expect(classify(k('.pulumi/stacks/testapp-x/e1.json'), NOW)).toBe('residue');
    expect(classify(k('.pulumi/locks/org/proj/e1/abc.json'), NOW)).toBe('residue');
    expect(classify(k('.pulumi/stacks/p/e1.json.bak'), NOW)).toBe('residue');
    expect(classify(k('.pulumi/stacks/p/e1.json', ago(1 * H)), NOW)).toBe('in-flight');
    expect(classify(k('.pulumi/history/p/e1/x.json'), NOW)).toBe('other');
  });

  it('an undated run tag from a run that started 2 hours ago is in-flight', () => {
    const tag = (ms: number) => row({ kind: 'tag', name: `project:testapp-k8s-${ms}-abc123` });
    expect(classify(tag(NOW - 2 * H), NOW)).toBe('in-flight');
    expect(classify(tag(NOW - 7 * H), NOW)).toBe('residue');
  });

  // vultr-k8s.js labelled its reserved IP `project:<project>:environment:<env>`
  // until the IP was removed (2026-11-27): the audit lists that label as the
  // row's name, so one left on the account is still read by its project.
  it("reads a Vultr reserved IP's label by the project it names", () => {
    const ip = (project: string, createdAt: string) =>
      row({
        provider: 'vultr',
        kind: 'ip',
        name: `project:${project}:environment:v1`,
        createdAt,
      });
    expect(classify(ip('testapp-k8s-1731000000000-abc123', ago(7 * H)), NOW)).toBe('residue');
    expect(classify(ip('citest-k8s-1731000000000-abc123', ago(1 * H)), NOW)).toBe('in-flight');
    expect(classify(ip('mytestapp-site', ago(900 * H)), NOW)).toBe('other');
  });

  it('an undated test-shaped server with no time in its name is residue', () => {
    expect(classify(row({ name: 'testapp-compose-master' }), NOW)).toBe('residue');
  });

  it('a dated row uses its own date even when its name carries an older start time', () => {
    // The provider's own created-at is a fact about this resource; the name is
    // only a label, so the row's date wins over the start time in the name.
    const name = `testapp-k8s-${NOW - 9 * H}-abc123-master`;
    expect(classify(row({ name, createdAt: ago(1 * H) }), NOW)).toBe('in-flight');
    expect(classify(row({ name, createdAt: ago(8 * H) }), NOW)).toBe('residue');
  });

  it('reads a run start time out of a scratch stack key', () => {
    const young = `.pulumi/stacks/testapp-compose-${NOW - 1 * H}-abc123/e1.json`;
    const old = `.pulumi/stacks/testapp-compose-${NOW - 9 * H}-abc123/e1.json`;
    expect(classify(row({ kind: 'state-object', name: young }), NOW)).toBe('in-flight');
    expect(classify(row({ kind: 'state-object', name: old }), NOW)).toBe('residue');
  });

  it('flags a per-run DNS name in an e2e zone and ignores the zone own records', () => {
    expect(classify(row({ kind: 'dns-record', name: 'e1-abc123.carbonstack.dev' }), NOW)).toBe(
      'residue',
    );
    expect(
      classify(
        row({ kind: 'dns-record', name: '_acme-challenge.cid1-abc123r2.do.appcarbon.dev' }),
        NOW,
      ),
    ).toBe('residue');
    expect(classify(row({ kind: 'dns-record', name: 'www.appcarbon.dev' }), NOW)).toBe('other');
  });

  it('everything else is other', () => {
    expect(classify(row({ name: 'my-real-app' }), NOW)).toBe('other');
  });
});

// A DNS name carries its run's tag, not a time, and four of the five providers
// return no date with a record. So a DNS row is aged by its own date where the
// provider sends one, else by a dated row of the same run, else it is residue.
describe('a per-run DNS row with no date of its own', () => {
  const dns = (name: string, createdAt?: string, provider = 'hetzner') =>
    row({ provider, kind: 'dns-record', name, createdAt });

  it('reads the run tag back the way fresh-dns-names writes it, a retry included', () => {
    const runId = 'ABC123DE-0000-4000-8000-000000000000';
    for (const attempt of [1, 2, 3]) {
      const name = scenarioDomain('e1', attemptTagFor(runId, attempt), 'carbonstack.dev');
      expect(dnsRunTag(name), name).toBe(runTagFor(runId));
      expect(dnsRunTag(`standby.${name}`), name).toBe(runTagFor(runId));
    }
    expect(dnsRunTag('cil1-abc123r2.linode.appcarbon.dev')).toBe('abc123');
    expect(dnsRunTag('www.appcarbon.dev')).toBeUndefined();
    expect(dnsRunTag('x1-abcdef.example.io')).toBeUndefined();
  });

  it('is in flight when a dated row of the same run is, on any provider', () => {
    const rows = [
      dns('l1-abc123.linode.appcarbon.dev', ago(2 * H), 'linode'),
      dns('e1-abc123.carbonstack.dev'),
      dns('standby.e1-abc123r2.carbonstack.dev'),
    ];
    const runs = inFlightRunTags(rows, NOW);
    expect([...runs]).toEqual(['abc123']);
    expect(rows.map((r) => classify(r, NOW, runs))).toEqual([
      'in-flight',
      'in-flight',
      'in-flight',
    ]);
  });

  it('stays residue when no dated row of its run is in flight', () => {
    const rows = [
      dns('l1-abc123.linode.appcarbon.dev', ago(7 * H), 'linode'), // its run, but old
      dns('l1-def456.linode.appcarbon.dev', ago(1 * H), 'linode'), // young, another run
      dns('e1-abc123.carbonstack.dev'),
      dns('e1-999999.carbonstack.dev'),
    ];
    const runs = inFlightRunTags(rows, NOW);
    expect([...runs]).toEqual(['def456']);
    expect(rows.map((r) => classify(r, NOW, runs))).toEqual([
      'residue',
      'in-flight',
      'residue',
      'residue',
    ]);
  });

  it('is not proven in flight by an undated row, or by a server of the same scenario', () => {
    // A server name carries its scenario's start time and a random id, never
    // the run tag, so a young server says nothing about a DNS name. Even an id
    // that happens to equal the tag proves nothing.
    const rows = [
      dns('e1-abc123.carbonstack.dev'),
      dns('standby.e1-abc123.carbonstack.dev'),
      row({
        provider: 'hetzner',
        name: `testapp-compose-${NOW - H}-abc123-master`,
        createdAt: ago(H),
      }),
    ];
    const runs = inFlightRunTags(rows, NOW);
    expect(runs.size).toBe(0);
    expect(classify(rows[0], NOW, runs)).toBe('residue');
  });

  it('a dated DNS row goes by its own date, whatever its run', () => {
    const runs = new Set(['abc123']);
    expect(classify(dns('e1-abc123.carbonstack.dev', ago(7 * H)), NOW, runs)).toBe('residue');
    expect(classify(dns('e1-999999.carbonstack.dev', ago(1 * H)), NOW, runs)).toBe('in-flight');
  });

  it('reads a date with no zone designator as UTC, wherever the audit runs', () => {
    // Linode's dates look like 2026-11-14T10:00:00 and are UTC.
    const bare = (ms: number) => ago(ms).slice(0, 19);
    const saved = process.env.TZ;
    try {
      for (const tz of ['America/Chicago', 'Asia/Tokyo', 'UTC']) {
        process.env.TZ = tz;
        expect(classify(dns('l1-abc123.linode.appcarbon.dev', bare(7 * H)), NOW), tz).toBe(
          'residue',
        );
        expect(classify(dns('l1-abc123.linode.appcarbon.dev', bare(2 * H)), NOW), tz).toBe(
          'in-flight',
        );
      }
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
});

describe('test-shaped names', () => {
  it('a real name that merely contains testapp- is not test-shaped', () => {
    const rows = [
      row({ name: 'mytestapp-site' }),
      row({ kind: 'tag', name: 'project:mytestapp-site' }),
      row({ kind: 'dns-record', name: 'x1-abcdef.example.io' }),
    ];
    for (const r of rows) expect(classify(r, NOW)).toBe('other');
    const md = renderSummary(
      rows.map((r) => ({ ...r, verdict: classify(r, NOW) })),
      [],
    );
    expect(md).not.toContain('mytestapp-site');
    expect(md).not.toContain('example.io');
  });

  it('still catches every real name shape', () => {
    const ms = NOW - 9 * H;
    const names: Array<[string, string]> = [
      ['server', `citest-k8s-${ms}-abc123-master`],
      ['server', `testapp-compose-ha-${ms}-abc123-primary`],
      ['volume', `testapp-compose-${ms}-abc123-data`],
      ['bucket', `testapp-compose-${ms}-abc123-storage`],
      ['firewall', `citest-compose-${ms}-abc123-firewall`],
      ['tag', `project:testapp-k8s-${ms}-abc123`],
      ['tag', `cluster:citest-k8s-ha-${ms}-abc123`],
      ['tag', 'environment:testapp-d3'],
      ['dns-record', 'e1-abc123.carbonstack.dev'],
      ['dns-record', 'cil1-abc123r2.linode.appcarbon.dev'],
      ['dns-record', 'api.d2-abc123.do.appcarbon.dev'],
    ];
    for (const [kind, name] of names) {
      expect(classify(row({ kind, name, createdAt: ago(9 * H) }), NOW), name).toBe('residue');
    }
  });
});

describe('listBucketsOnly', () => {
  it('the bucket listing client refuses any command but ListBuckets', async () => {
    const sent: string[] = [];
    const wrapped = listBucketsOnly({
      send: async (c: { constructor: { name: string } }) => {
        sent.push(c.constructor.name);
        return { Buckets: [] };
      },
    });
    await expect(wrapped.send(new ListBucketsCommand({}))).resolves.toEqual({ Buckets: [] });
    await expect(wrapped.send(new DeleteBucketCommand({ Bucket: 'b' }))).rejects.toThrow(
      /refusing/,
    );
    await expect(wrapped.send(new PutObjectCommand({ Bucket: 'b', Key: 'k' }))).rejects.toThrow(
      /refusing/,
    );
    expect(sent).toEqual(['ListBucketsCommand']);
  });
});

describe('renderSummary', () => {
  it('never names a row that is neither test-shaped nor a fixture', () => {
    const rows = [
      row({ provider: 'cloudflare', kind: 'dns-record', name: 'jellyfin.example.io' }),
      row({ name: 'my-real-app' }),
      row({ name: 'testapp-compose-1731000000000-abc123', createdAt: ago(9 * H) }),
      row({ provider: 'hetzner', kind: 'bucket', name: 'vc-e2e-state-ci-abc123' }),
    ].map((r) => ({ ...r, verdict: classify(r, NOW) }));
    const md = renderSummary(rows, ['scaleway: lb fr-par-1: 503'], ['scaleway ssh-key']);
    expect(md).not.toContain('jellyfin.example.io');
    expect(md).not.toContain('my-real-app');
    expect(md).not.toContain('vc-e2e-state-ci-abc123');
    expect(md).toContain('testapp-compose-1731000000000-abc123');
    expect(md).toContain('scaleway');
    expect(md).toContain('ssh-key');
  });
});

describe('auditExitCode', () => {
  const res = { ...row({}), verdict: 'residue' as const };
  const ok = { ...row({}), verdict: 'other' as const };
  it('exit code is 1 on residue, 2 on an incomplete inventory, 0 when clean', () => {
    expect(auditExitCode([res], [])).toBe(1);
    expect(auditExitCode([res], ['x'])).toBe(1);
    expect(auditExitCode([ok], ['scaleway: down'])).toBe(2);
    expect(auditExitCode([ok], [])).toBe(0);
  });
});

// ---- inventory ------------------------------------------------------------

const ENV: Record<string, string> = {
  VC_E2E_STATE_BUCKET: 'vc-e2e-state-local-abc123',
  CLOUDFLARE_API_TOKEN: 't',
  SCALEWAY_DEFAULT_PROJECT_ID: 'p',
  VULTR_STORAGE_REGION: 'ewr1',
};
for (const e of Object.values(testConfig.e2e.providers))
  for (const v of e.requiredEnv) ENV[v] ??= 'x';
for (const [a, b] of [
  ['HETZNER_ACCESS_KEY', 'HETZNER_SECRET_KEY'],
  ['LINODE_ACCESS_KEY', 'LINODE_SECRET_KEY'],
]) {
  ENV[a] = 'x';
  ENV[b] = 'x';
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function okStore(keys: string[] = ['.pulumi/meta.yaml'], complete = true, located = true) {
  return () => ({
    where: async () => (located ? { bucket: 'b', region: 'r', endpoint: 'e' } : null),
    list: async () => ({ keys, complete }),
    read: async () => null,
    remove: async () => {
      throw new Error('the audit must never remove');
    },
  });
}
const s3Empty = () => ({
  send: async (cmd: unknown) => {
    if (!(cmd instanceof ListBucketsCommand)) throw new Error('only ListBuckets is allowed');
    return { Buckets: [] };
  },
});

describe('inventory', () => {
  it('every registry provider has an inventory', async () => {
    const calls: string[] = [];
    const f = (async (url: string) => {
      calls.push(String(url));
      return json({});
    }) as unknown as typeof fetch;
    for (const provider of Object.keys(testConfig.e2e.providers)) {
      const out = await inventory(provider, ENV, f, { s3: s3Empty, makeStore: okStore() });
      expect(out.complete, `${provider}: ${out.incomplete.join('; ')}`).toBe(true);
    }
    const cf = await inventory('cloudflare', ENV, f, { s3: s3Empty, makeStore: okStore() });
    expect(cf.complete).toBe(true);
    expect(calls.length).toBeGreaterThan(20);
  });

  it('reads at most KIND_CONCURRENCY kinds of one provider at once, and still in parallel', async () => {
    // Scaleway has the widest fan-out (zones times kinds): about 60 kinds.
    let inFlight = 0;
    let peak = 0;
    const f = (async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return json({});
    }) as unknown as typeof fetch;
    const out = await inventory('scaleway', ENV, f, { s3: s3Empty, makeStore: okStore() });
    expect(out.complete, out.incomplete.join('; ')).toBe(true);
    expect(peak).toBeLessThanOrEqual(KIND_CONCURRENCY);
    expect(peak).toBeGreaterThan(1);
  });

  it('mapBounded keeps input order and never exceeds its limit', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapBounded([5, 1, 4, 2, 3], 2, async (ms) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, ms));
      inFlight--;
      return ms * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
    expect(await mapBounded([], 8, async (x) => x)).toEqual([]);
  });

  it('only ever sends GET (or HEAD), only ever asks the state store to list, and never removes', async () => {
    const methods = new Set<string>();
    const f = (async (_u: string, init?: RequestInit) => {
      methods.add((init?.method ?? 'GET').toUpperCase());
      return json({});
    }) as unknown as typeof fetch;
    for (const provider of [...Object.keys(testConfig.e2e.providers), 'cloudflare']) {
      await inventory(provider, ENV, f, { s3: s3Empty, makeStore: okStore() });
    }
    expect([...methods].filter((m) => m !== 'GET' && m !== 'HEAD')).toEqual([]);
    expect(methods.has('GET')).toBe(true);
  });

  it('looks each e2e zone up by exact name and never lists all zones', async () => {
    const urls: string[] = [];
    const headers: Array<Record<string, string>> = [];
    const f = (async (u: string, init?: RequestInit) => {
      urls.push(String(u));
      headers.push((init?.headers ?? {}) as Record<string, string>);
      return json({});
    }) as unknown as typeof fetch;
    for (const provider of [...Object.keys(testConfig.e2e.providers), 'cloudflare']) {
      await inventory(provider, ENV, f, { s3: s3Empty, makeStore: okStore() });
    }
    const dns = urls.filter((u) => /zones|domains/.test(u) && !/instance|block|lb\/|vpc/.test(u));
    expect(dns).toContain('https://api.hetzner.cloud/v1/zones?name=carbonstack.dev');
    expect(dns).toContain('https://api.cloudflare.com/client/v4/zones?name=appcarbon.dev');
    expect(dns.some((u) => /\/v2\/domains\/do\.appcarbon\.dev\/records/.test(u))).toBe(true);
    expect(dns.some((u) => /\/v2\/domains\/threvidence\.com\/records/.test(u))).toBe(true);
    expect(dns.some((u) => /dns-zones\?domain=yachtbunker\.com/.test(u))).toBe(true);
    expect(
      headers.some((h) => h['X-Filter'] === JSON.stringify({ domain: 'linode.appcarbon.dev' })),
    ).toBe(true);
    // No bare listing of every zone or domain.
    for (const u of dns) expect(u).not.toMatch(/\/(zones|domains|dns-zones)\/?(\?per_page=\d+)?$/);
  });

  it('a 5xx, 429, 401 or transport error makes the provider incomplete', async () => {
    for (const status of [500, 503, 429, 401]) {
      const f = (async (u: string) =>
        String(u).includes('/v1/volumes') ? json({}, status) : json({})) as unknown as typeof fetch;
      const out = await inventory('hetzner', ENV, f, { s3: s3Empty, makeStore: okStore() });
      expect(out.complete, String(status)).toBe(false);
      expect(out.incomplete.join(' ')).toContain('volumes');
    }
    const boom = (async (u: string) => {
      if (String(u).includes('/v1/servers')) throw new TypeError('fetch failed');
      return json({});
    }) as unknown as typeof fetch;
    expect(
      (await inventory('hetzner', ENV, boom, { s3: s3Empty, makeStore: okStore() })).complete,
    ).toBe(false);
  });

  it('pagination that ends early makes the provider incomplete', async () => {
    const f = (async (u: string) => {
      if (u.includes('/instance/v1/zones/fr-par-1/servers')) {
        const page = Number(new URL(u).searchParams.get('page') ?? '1');
        return json(
          page === 1
            ? { servers: [{ name: 'a' }, { name: 'b' }], total_count: 3 }
            : { servers: [] },
        );
      }
      return json({});
    }) as unknown as typeof fetch;
    const out = await inventory('scaleway', ENV, f, { s3: s3Empty, makeStore: okStore() });
    expect(out.complete).toBe(false);
    expect(out.incomplete.join(' ')).toMatch(/pagination/);
  });

  it("Scaleway: every listing is asked for pages in its own API's dialect, and a row on page 2 is read", async () => {
    // The Instance API pages with `per_page`. Block Storage, Load Balancer,
    // VPC, IAM and Domains page with `page_size` (the provider's
    // _walkPageSize and scaleway-dns.js send it; preflight.ts says so of
    // Block). The audit sent `per_page` to all of them, so those five paged at
    // their own default size, and a full default page is shorter than the 100
    // the walk asked for: beside no `total_count` it read as the last page.
    //
    // The fake pages as each API does: by its own size parameter, 20 rows
    // when that is not sent, the other parameter ignored, and no
    // `total_count`. Every listing holds 101 rows, the last one residue.
    const zone = (testConfig.e2e.domains as Record<string, string>).scaleway;
    const sizeParam = (u: URL) => (u.pathname.startsWith('/instance/') ? 'per_page' : 'page_size');
    const asked: URL[] = [];
    const f = (async (u: string) => {
      const url = new URL(u);
      asked.push(url);
      const key = (url.pathname.split('/').pop() as string).replaceAll('-', '_');
      const size = Number(url.searchParams.get(sizeParam(url)) ?? 20);
      const page = Number(url.searchParams.get('page') ?? 1);
      const all = Array.from({ length: 101 }, (_, i) =>
        i < 100
          ? { name: `row-${i}`, domain: 'not-the-zone.example', type: 'A' }
          : { name: 'last-row', domain: zone, subdomain: '', type: 'A' },
      );
      return json({ [key]: all.slice((page - 1) * size, page * size) });
    }) as unknown as typeof fetch;

    const out = await inventory('scaleway', ENV, f, { s3: s3Empty, makeStore: okStore() });
    expect(out.complete, out.incomplete.join('; ')).toBe(true);

    // Each API got its own size parameter, and never the other one.
    for (const url of asked) {
      const other = sizeParam(url) === 'per_page' ? 'page_size' : 'per_page';
      expect(url.searchParams.get(sizeParam(url)), url.pathname).toBe('100');
      expect(url.searchParams.has(other), url.pathname).toBe(false);
    }
    // Every listing was read to its second page, where it ended.
    const listings = [...new Set(asked.map((u) => u.pathname))];
    expect(listings.length).toBeGreaterThan(50);
    for (const path of listings) {
      const pages = asked.filter((u) => u.pathname === path).map((u) => u.searchParams.get('page'));
      expect(pages, path).toEqual(['1', '2']);
    }
    // And the row past the first hundred is in the inventory, once per
    // listing. The zone listing has no row of its own: its row 101 is the
    // zone, and finding it is what lets the records be read.
    expect(listings).toContain(`/domain/v2beta1/dns-zones/${zone}/records`);
    expect(out.rows.filter((r) => r.name === `last-row.${zone}`)).toHaveLength(1);
    expect(out.rows.filter((r) => r.name === 'last-row')).toHaveLength(listings.length - 2);
  });

  it('Scaleway: a total_count of 0 beside a full page does not end the walk', async () => {
    // A count counts only when it is a positive number (the product catalog
    // walk's rule, docs/decisions/2026-12-01-scaleway-prices-come-from-the-product-catalog-and-a-zero.md): 0 beside a hundred rows is
    // not the provider saying the list is over.
    const f = (async (u: string) => {
      const url = new URL(u);
      if (url.pathname !== '/block/v1/zones/fr-par-1/volumes') return json({});
      const page = Number(url.searchParams.get('page') ?? 1);
      return json({
        volumes:
          page === 1
            ? Array.from({ length: 100 }, (_, i) => ({ name: `row-${i}` }))
            : [{ name: 'last-row' }],
        total_count: 0,
      });
    }) as unknown as typeof fetch;
    const out = await inventory('scaleway', ENV, f, { s3: s3Empty, makeStore: okStore() });
    expect(out.complete, out.incomplete.join('; ')).toBe(true);
    expect(out.rows.filter((r) => r.kind === 'volume' && r.region === 'fr-par-1')).toHaveLength(
      101,
    );
  });

  it('follows next pages and reads every row', async () => {
    const seen: string[] = [];
    const f = (async (u: string) => {
      if (u.includes('/v1/servers')) {
        const page = Number(new URL(u).searchParams.get('page'));
        seen.push(`${new URL(u).searchParams.get('per_page')}:${page}`);
        return json({
          servers: [{ name: `s${page}` }],
          meta: { pagination: { next_page: page < 3 ? page + 1 : null } },
        });
      }
      return json({});
    }) as unknown as typeof fetch;
    const out = await inventory('hetzner', ENV, f, { s3: s3Empty, makeStore: okStore() });
    expect(seen).toEqual(['50:1', '50:2', '50:3']);
    expect(out.rows.filter((r) => r.kind === 'server').map((r) => r.name)).toEqual([
      's1',
      's2',
      's3',
    ]);
  });

  it('a provider with no e2e zone is incomplete and never requests name=undefined', async () => {
    const domains = testConfig.e2e.domains as Record<string, string>;
    const saved = domains.hetzner;
    const urls: string[] = [];
    const f = (async (u: string) => {
      urls.push(String(u));
      return json({});
    }) as unknown as typeof fetch;
    try {
      delete domains.hetzner;
      const out = await inventory('hetzner', ENV, f, { s3: s3Empty, makeStore: okStore() });
      expect(out.complete).toBe(false);
      expect(out.incomplete.join(' ')).toContain('hetzner: no e2e zone configured');
      expect(urls.some((u) => /undefined|\/zones/.test(u))).toBe(false);
    } finally {
      domains.hetzner = saved;
    }
  });

  it("Scaleway lists every region's VPCs as networks, and its default VPC is a fixture", async () => {
    // scaleway-k8s.js makes a VPC per cluster beside its Private Network,
    // both `<cluster>-network`; every project also has a VPC named default.
    const urls: string[] = [];
    const f = (async (u: string) => {
      urls.push(String(u));
      if (String(u).includes('/vpc/v2/regions/fr-par/vpcs')) {
        return json({
          vpcs: [
            { name: 'default', created_at: '2026-01-01T00:00:00Z' },
            { name: 'testapp-k8s-1731000000000-abc123-network', created_at: ago(9 * H) },
          ],
          total_count: 2,
        });
      }
      return json({});
    }) as unknown as typeof fetch;
    const out = await inventory('scaleway', ENV, f, { s3: s3Empty, makeStore: okStore() });
    expect(out.complete, out.incomplete.join('; ')).toBe(true);
    for (const region of ['fr-par', 'nl-ams', 'pl-waw']) {
      expect(urls.some((u) => u.includes(`/vpc/v2/regions/${region}/vpcs?project_id=p`))).toBe(
        true,
      );
    }
    const vpcs = out.rows.filter((r) => r.kind === 'network' && r.region === 'fr-par');
    expect(vpcs.map((r) => [r.name, classify(r, NOW)])).toEqual([
      ['default', 'fixture'],
      ['testapp-k8s-1731000000000-abc123-network', 'residue'],
    ]);
  });

  it("dates a Linode DNS row with the record's own created time", async () => {
    // Linode sends UTC with no zone designator.
    const bare = (ms: number) => ago(ms).slice(0, 19);
    const f = (async (u: string) => {
      const url = String(u);
      if (url.includes('/v4/domains/7/records')) {
        return json({
          data: [
            { id: 1, type: 'A', name: 'l1-abc123', created: bare(2 * H) },
            { id: 2, type: 'A', name: 'l1-def456', created: bare(7 * H) },
            { id: 3, type: 'NS', name: '', created: bare(900 * H) },
          ],
          pages: 1,
        });
      }
      if (/\/v4\/domains\?/.test(url)) {
        return json({ data: [{ id: 7, domain: 'linode.appcarbon.dev' }], pages: 1 });
      }
      return json({});
    }) as unknown as typeof fetch;
    const out = await inventory('linode', ENV, f, { s3: s3Empty, makeStore: okStore() });
    expect(out.complete, out.incomplete.join('; ')).toBe(true);
    const dns = out.rows.filter((r) => r.kind === 'dns-record');
    expect(dns.map((r) => [r.name, r.createdAt, classify(r, NOW)])).toEqual([
      ['l1-abc123.linode.appcarbon.dev', bare(2 * H), 'in-flight'],
      ['l1-def456.linode.appcarbon.dev', bare(7 * H), 'residue'],
    ]);
  });

  it('a 403 on one kind is not covered, not incomplete', async () => {
    const f = (async (u: string) =>
      String(u).includes('/iam/v1alpha1/ssh-keys')
        ? json({}, 403)
        : json({})) as unknown as typeof fetch;
    const out = await inventory('scaleway', ENV, f, { s3: s3Empty, makeStore: okStore() });
    expect(out.complete).toBe(true);
    expect(out.notCovered.join(' ')).toContain('ssh-key');
  });

  it('a provider whose every kind answers 401 or 403 is incomplete', async () => {
    const f = (async () => json({}, 403)) as unknown as typeof fetch;
    const s3Refused = () => ({
      send: async () => {
        throw Object.assign(new Error('AccessDenied'), { $metadata: { httpStatusCode: 403 } });
      },
    });
    const out = await inventory('hetzner', ENV, f, { s3: s3Refused, makeStore: okStore() });
    expect(out.complete).toBe(false);
  });

  it('an unreachable or unlocatable state bucket is incomplete, never clean', async () => {
    const f = (async () => json({})) as unknown as typeof fetch;
    const noWhere = await inventory('hetzner', ENV, f, {
      s3: s3Empty,
      makeStore: okStore([], true, false),
    });
    expect(noWhere.complete).toBe(false);
    const partial = await inventory('hetzner', ENV, f, {
      s3: s3Empty,
      makeStore: okStore([], false),
    });
    expect(partial.complete).toBe(false);
    const noCreds = await inventory('hetzner', ENV, f, { s3: s3Empty, makeStore: () => null });
    expect(noCreds.complete).toBe(false);
  });

  it('turns state keys into rows for both namespaces', async () => {
    const f = (async () => json({})) as unknown as typeof fetch;
    const out = await inventory('hetzner', ENV, f, {
      s3: s3Empty,
      makeStore: okStore(['.pulumi/meta.yaml', '.pulumi/stacks/p/e1.json']),
    });
    expect(out.rows.filter((r) => r.kind === 'state-object')).toHaveLength(4);
  });
});
