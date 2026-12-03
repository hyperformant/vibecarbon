/**
 * scripts/cost-grid.js: the README's "What it costs to run" grid.
 *
 * renderCostGrid and replaceSection are pure. computeEnvMonthly and
 * providerEntry run on the 2026-10-22 catalog fixtures (seedCatalog), never
 * the network, and must give the grid the README published from that
 * snapshot, with each location picked as the deploy wizard picks it for a new project.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BILLING_EXTRAS,
  computeEnvBreakdown,
  computeEnvMonthly,
  extrasFor,
  main,
  parseHetznerExtras,
  pricingEntry,
  providerEntry,
  renderCostGrid,
  renderPricingDoc,
  replaceSection,
  storageLine,
} from '../../../scripts/cost-grid.js';
import { loadCloudInit } from '../../../src/lib/iac/cloud-init.js';
import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { readCatalogFixture, seedCatalog } from '../helpers/catalog-fixtures.js';

const fixture = {
  date: '22 October 2026',
  providers: [
    {
      id: 'hetzner',
      label: 'Hetzner (USD account)',
      currency: '$',
      rows: {
        compose: { monthly: 23.59, locations: ['nbg1'] },
        'compose-ha': { monthly: 47.18, locations: ['nbg1', 'fsn1'] },
        k8s: { monthly: 65.61, locations: ['nbg1'] },
        'k8s-ha': { monthly: 107.64, locations: ['nbg1', 'fsn1'] },
      },
    },
    {
      id: 'scaleway',
      label: 'Scaleway',
      currency: '€',
      rows: {
        compose: { monthly: 21.84, locations: ['fr-par-1'] },
        'compose-ha': { monthly: 43.68, locations: ['fr-par-1', 'nl-ams-1'] },
        k8s: { monthly: 58.27, locations: ['fr-par-1'] },
        'k8s-ha': { monthly: 94.71, locations: ['fr-par-1', 'nl-ams-1'] },
      },
    },
  ],
  storage: { hetzner: '$7.99', scaleway: 'usage-based (cents at this size)' },
};

describe('renderCostGrid', () => {
  it('renders the Hetzner row', () => {
    expect(renderCostGrid(fixture)).toContain(
      '| Hetzner (USD account) | $23.59 (nbg1) | $65.61 (nbg1) | $107.64 (nbg1 + fsn1) |',
    );
    expect(renderCostGrid(fixture)).toContain(
      '| Scaleway | €21.84 (fr-par-1) | €58.27 (fr-par-1) | €94.71 (fr-par-1 + nl-ams-1) |',
    );
  });

  it('copy rules: no em dash, no "free" near servers, dated', () => {
    const md = renderCostGrid(fixture);
    expect(md).not.toMatch(/—/);
    expect(md).not.toMatch(/\bfree\b(\W+\w+){0,3}\W+(server|infrastructure|deploy)/i);
    expect(md).toMatch(/on 22 October 2026/);
  });

  it('whole amounts drop the cents, as the providers list them', () => {
    const md = renderCostGrid({
      date: '22 October 2026',
      providers: [
        {
          id: 'vultr',
          label: 'Vultr',
          currency: '$',
          rows: {
            compose: { monthly: 20, locations: ['ewr'] },
            'compose-ha': { monthly: 40, locations: ['ewr', 'ord'] },
            k8s: 'unsupported',
            'k8s-ha': 'unsupported',
          },
        },
      ],
      storage: { vultr: '$18' },
    });
    expect(md).toContain('| Vultr | $20 (ewr) | not yet | not yet |');
  });

  it('dates the static peak-RAM figures', () => {
    expect(renderCostGrid(fixture)).toMatch(
      /compose without add-ons on 17 November 2026, k8s on 20 October 2026/,
    );
    expect(renderCostGrid(fixture)).toMatch(/compose servers start at 2 GB, or 4 GB with/);
  });

  it('keeps ARM out of customer copy (ruling B5)', () => {
    expect(renderCostGrid(fixture)).not.toMatch(/\bARM\b/i);
  });

  it('names the account currency in the footnote', () => {
    expect(renderCostGrid(fixture)).toMatch(/Hetzner bills this account in USD/);
    const eur = {
      ...fixture,
      providers: [{ ...fixture.providers[0], label: 'Hetzner (EUR account)', currency: '€' }],
    };
    expect(renderCostGrid(eur)).toMatch(/Hetzner bills this account in EUR/);
  });
});

describe('replaceSection', () => {
  it('--write replaces only the marked section', () => {
    const readme = 'before\n<!-- BEGIN:cost-grid -->\nold\n<!-- END:cost-grid -->\nafter\n';
    expect(replaceSection(readme, 'new')).toBe(
      'before\n<!-- BEGIN:cost-grid -->\nnew\n<!-- END:cost-grid -->\nafter\n',
    );
  });

  it('refuses a README without the markers', () => {
    expect(() => replaceSection('no markers here\n', 'new')).toThrow(/cost-grid/);
  });

  it('--pricing replaces only its own section, never the cost grid', () => {
    const doc =
      '<!-- BEGIN:cost-grid -->\ngrid\n<!-- END:cost-grid -->\n<!-- BEGIN:pricing -->\nold\n<!-- END:pricing -->\nnotes\n';
    expect(replaceSection(doc, 'new', 'pricing')).toBe(
      '<!-- BEGIN:cost-grid -->\ngrid\n<!-- END:cost-grid -->\n<!-- BEGIN:pricing -->\nnew\n<!-- END:pricing -->\nnotes\n',
    );
    expect(() => replaceSection('no markers\n', 'new', 'pricing')).toThrow(/BEGIN:pricing/);
  });
});

describe('on the 2026-10-22 catalogs', () => {
  const restores: Array<() => void> = [];
  afterEach(() => {
    for (const restore of restores.splice(0).reverse()) restore();
  });

  const EXPECTED = [
    [
      HetznerProvider,
      'hetzner',
      '| Hetzner (USD account) | $14.09 (nbg1) | $65.61 (nbg1) | $107.64 (nbg1 + fsn1) |',
    ],
    [
      DigitalOceanProvider,
      'digitalocean',
      '| DigitalOcean | $12 (nyc3) | $61 (nyc3) | $98 (nyc3 + tor1) |',
    ],
    [VultrProvider, 'vultr', '| Vultr | $10 (ewr) | $51 (ewr) | $82 (ewr + ord) |'],
    [
      LinodeProvider,
      'linode',
      '| Linode | $12 (us-iad) | $65.96 (us-iad) | $107.93 (us-iad + us-ord) |',
    ],
    [
      ScalewayProvider,
      'scaleway',
      '| Scaleway | €14 (fr-par-1) | €59.42 (fr-par-1) | €96.65 (fr-par-1 + nl-ams-1) |',
    ],
  ] as const;

  it('an HA cell prices the pair the wizard creates, one CPU class on both sides', () => {
    // nyc3 listed no sizes on 2026-11-02. Alone, tor1 is the cheapest
    // location ($12 regular), and its sfo3 standby could only be -amd or
    // -intel: priced side by side that was $12 + $14 = $26 with mixed
    // classes. The deploy puts both sides on -intel, the best class sfo3 and
    // tor1 share, so the cell is $28, from sfo3 (first on the tie).
    const nyc3 = readCatalogFixture('2026-10-22/digitalocean')
      .sizes.filter((size: { regions: string[] }) => size.regions.includes('nyc3'))
      .map((size: { slug: string }) => size.slug);
    restores.push(seedCatalog(DigitalOceanProvider, '2026-10-22/digitalocean', { drop: { nyc3 } }));
    expect(computeEnvMonthly(DigitalOceanProvider, 'compose')).toEqual({
      monthly: 12,
      locations: ['tor1'],
    });
    expect(computeEnvMonthly(DigitalOceanProvider, 'compose-ha')).toEqual({
      monthly: 28,
      locations: ['sfo3', 'tor1'],
    });
  });

  it('computeEnvMonthly gives the brief grid for every provider and supported mode', () => {
    for (const [Provider, id] of EXPECTED) restores.push(seedCatalog(Provider, `2026-10-22/${id}`));
    expect(computeEnvMonthly(HetznerProvider, 'compose')).toEqual({
      monthly: 14.09,
      locations: ['nbg1'],
    });
    expect(computeEnvMonthly(HetznerProvider, 'compose-ha')).toEqual({
      monthly: 28.18,
      locations: ['nbg1', 'fsn1'],
    });
    expect(computeEnvMonthly(HetznerProvider, 'k8s')).toEqual({
      monthly: 65.61,
      locations: ['nbg1'],
    });
    expect(computeEnvMonthly(HetznerProvider, 'k8s-ha')).toEqual({
      monthly: 107.64,
      locations: ['nbg1', 'fsn1'],
    });
    expect(computeEnvMonthly(DigitalOceanProvider, 'compose')).toEqual({
      monthly: 12,
      locations: ['nyc3'],
    });
    expect(computeEnvMonthly(DigitalOceanProvider, 'compose-ha')).toEqual({
      monthly: 24,
      locations: ['nyc3', 'tor1'],
    });
    expect(computeEnvMonthly(DigitalOceanProvider, 'k8s')).toEqual({
      monthly: 61,
      locations: ['nyc3'],
    });
    expect(computeEnvMonthly(DigitalOceanProvider, 'k8s-ha')).toEqual({
      monthly: 98,
      locations: ['nyc3', 'tor1'],
    });
    expect(computeEnvMonthly(VultrProvider, 'compose')).toEqual({
      monthly: 10,
      locations: ['ewr'],
    });
    expect(computeEnvMonthly(VultrProvider, 'compose-ha')).toEqual({
      monthly: 20,
      locations: ['ewr', 'ord'],
    });
    // Servers 20 + 10 + 20, plus per cluster the 10 GB NVMe db volume at
    // 0.10 and no reserved IP: 50 + 1 = 51.
    expect(computeEnvMonthly(VultrProvider, 'k8s')).toEqual({
      monthly: 51,
      locations: ['ewr'],
    });
    // Standby master and db 20 + 10, plus its own volume: 51 + 30 + 1.
    expect(computeEnvMonthly(VultrProvider, 'k8s-ha')).toEqual({
      monthly: 82,
      locations: ['ewr', 'ord'],
    });
    expect(computeEnvMonthly(LinodeProvider, 'compose')).toEqual({
      monthly: 12,
      locations: ['us-iad'],
    });
    expect(computeEnvMonthly(LinodeProvider, 'compose-ha')).toEqual({
      monthly: 24,
      locations: ['us-iad', 'us-ord'],
    });
    // Servers 24 + 12 + 24, plus per cluster the reserved IP (0.0068 an hour,
    // 730 hours) and the 10 GB db volume at 0.10: 60 + 4.964 + 1 = 65.964.
    expect(computeEnvMonthly(LinodeProvider, 'k8s')).toEqual({
      monthly: 65.96,
      locations: ['us-iad'],
    });
    // Standby 24 + 12 plus its own reserved IP and volume: 96 + 2 * 5.964.
    expect(computeEnvMonthly(LinodeProvider, 'k8s-ha')).toEqual({
      monthly: 107.93,
      locations: ['us-iad', 'us-ord'],
    });
    expect(computeEnvMonthly(ScalewayProvider, 'compose')).toEqual({
      monthly: 14,
      locations: ['fr-par-1'],
    });
    expect(computeEnvMonthly(ScalewayProvider, 'compose-ha')).toEqual({
      monthly: 28,
      locations: ['fr-par-1', 'nl-ams-1'],
    });
    // DEV1-M twice and DEV1-S, each with a billed IPv4 and a 40 GB root
    // volume, plus the db volume: 2 * 14.74308 + 6.55248 + 3 * 3.65 +
    // 3 * 3.7959708 + 0.000129999 * 11 * 730.
    expect(computeEnvMonthly(ScalewayProvider, 'k8s')).toEqual({
      monthly: 59.42,
      locations: ['fr-par-1'],
    });
    // Plus a standby DEV1-M and DEV1-S, two IPv4, two roots and its own volume.
    expect(computeEnvMonthly(ScalewayProvider, 'k8s-ha')).toEqual({
      monthly: 96.65,
      locations: ['fr-par-1', 'nl-ams-1'],
    });
  });

  it('the rendered grid has every expected row, unsupported modes as "not yet"', () => {
    for (const [Provider, id] of EXPECTED) restores.push(seedCatalog(Provider, `2026-10-22/${id}`));
    const md = renderCostGrid({
      date: '22 October 2026',
      providers: EXPECTED.map(([Provider]) => providerEntry(Provider)),
      storage: Object.fromEntries(EXPECTED.map(([Provider, id]) => [id, storageLine(Provider)])),
    });
    for (const [, , row] of EXPECTED) expect(md).toContain(row);
    expect(md).toContain(
      'Hetzner $7.99 (this USD account; €6.49 on EUR accounts), DigitalOcean $5, Vultr $18, Linode $5, Scaleway usage-based (cents at this size)',
    );
  });

  it('every itemized breakdown adds up to its total, one server line per server', () => {
    for (const [Provider, id] of EXPECTED) restores.push(seedCatalog(Provider, `2026-10-22/${id}`));
    const servers = { compose: 1, 'compose-ha': 2, k8s: 3, 'k8s-ha': 5 };
    for (const [Provider] of EXPECTED) {
      for (const mode of Object.keys(servers) as Array<keyof typeof servers>) {
        const { monthly, items } = computeEnvBreakdown(Provider, mode);
        const sum = items.reduce((total, i) => total + i.monthly, 0);
        expect(Math.round(sum * 100) / 100).toBe(monthly);
        expect(items.filter((i) => / server \(/.test(i.item))).toHaveLength(servers[mode]);
      }
    }
  });

  it('the pricing doc has a four-mode grid, a section per provider, and the minimum with storage', () => {
    for (const [Provider, id] of EXPECTED) restores.push(seedCatalog(Provider, `2026-10-22/${id}`));
    const md = renderPricingDoc({
      date: '22 October 2026',
      providers: EXPECTED.map(([Provider]) => pricingEntry(Provider)),
    });
    expect(md).toContain('| Provider | compose | compose-ha | k8s | k8s-ha |');
    for (const name of ['Hetzner', 'DigitalOcean', 'Vultr', 'Linode', 'Scaleway']) {
      expect(md).toContain(`## ${name}`);
    }
    // DigitalOcean compose: the $12 environment (2 GB droplet) plus the $5 Spaces base.
    expect(md).toMatch(/\| DigitalOcean \| \$17 \|/);
    expect(md).toContain('| all | | Load balancer | $0.00 (none) |');
    expect(md).not.toContain('\u2014');
  });

  it('a EUR Hetzner account is labelled and priced in EUR, never as USD', () => {
    restores.push(
      seedCatalog(HetznerProvider, '2026-10-22/hetzner', { pricing: 'hetzner-pricing-eur' }),
    );
    const entry = providerEntry(HetznerProvider);
    expect(entry.label).toBe('Hetzner (EUR account)');
    expect(entry.currency).toBe('€');
    expect(storageLine(HetznerProvider)).toBe('€6.49 (this EUR account; $7.99 on USD accounts)');
  });

  it('the primary is the location the wizard pre-selects, the standby its default partner', () => {
    // nbg1 loses cpx12: the wizard moves a new compose project to fsn1 and
    // pairs it with nbg1's next partner, and the grid follows.
    restores.push(
      seedCatalog(HetznerProvider, '2026-10-22/hetzner', { drop: { nbg1: ['cpx12'] } }),
    );
    expect(computeEnvMonthly(HetznerProvider, 'compose').locations).toEqual(['fsn1']);
    expect(computeEnvMonthly(HetznerProvider, 'compose-ha').locations[0]).toBe('fsn1');
    expect(computeEnvMonthly(HetznerProvider, 'compose-ha').locations[1]).not.toBe('fsn1');
  });
});

describe('the command line', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const spies = () => {
    const fetches = [
      HetznerProvider,
      DigitalOceanProvider,
      VultrProvider,
      LinodeProvider,
      ScalewayProvider,
    ].map((P) => vi.spyOn(P, 'fetchServerTypes').mockResolvedValue(true));
    const net = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in tests'));
    return { fetches, net };
  };

  it('--help and -h print usage and read no catalog or token', async () => {
    for (const flag of ['--help', '-h']) {
      const { fetches, net } = spies();
      const out = vi.spyOn(console, 'log').mockImplementation(() => {});
      const env = new Proxy({} as NodeJS.ProcessEnv, {
        get: (_t, key) => {
          throw new Error(`read env ${String(key)}`);
        },
      });
      await main([flag], env);
      expect(String(out.mock.calls[0]?.[0])).toMatch(/Usage:[\s\S]*--write/);
      for (const f of fetches) expect(f).not.toHaveBeenCalled();
      expect(net).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });

  it('refuses an unknown argument before any network or token read', async () => {
    const { fetches, net } = spies();
    await expect(main(['--wirte'], {})).rejects.toThrow(/unknown argument --wirte/);
    for (const f of fetches) expect(f).not.toHaveBeenCalled();
    expect(net).not.toHaveBeenCalled();
  });
});

describe('billing extras', () => {
  it('the Linode reserved IP bills by the hour whether assigned or not, with its source', () => {
    const ip = BILLING_EXTRAS.linode.reservedIp as Record<string, unknown>;
    expect(ip.perHour).toBe(0.0068);
    expect(ip.hoursPerMonth).toBe(730);
    expect(String(ip.source)).toMatch(/techdocs\.akamai\.com/);
    const volume = BILLING_EXTRAS.linode.volume as Record<string, unknown>;
    expect(volume).toMatchObject({ perGbMonthly: 0.1, gb: 10 });
  });

  it('the Vultr NVMe db volume names its source and date, and a cluster bills no ingress IP', () => {
    // The domain points at the master, as on DigitalOcean.
    expect(BILLING_EXTRAS.vultr).not.toHaveProperty('reservedIp');
    expect(VultrProvider.K8S_FLOATING_IP).toBe(false);
    const volume = BILLING_EXTRAS.vultr.volume as Record<string, unknown>;
    expect(volume).toMatchObject({
      perGbMonthly: 0.1,
      gb: 10,
      source: 'https://www.vultr.com/products/block-storage/',
      checked: '2026-11-26',
    });
    // The page refused every automated read, so the price is not yet one
    // read from it, and the table says so (as Scaleway's root volume does).
    expect(volume.verified).toBe(false);
    expect(String(volume.note)).toMatch(/403/);
    expect(String(volume.note)).toMatch(/2026-11-25 and 2026-11-26/);
    expect(String(volume.note)).toMatch(/not yet read from this page/);
    // The same per-cluster rule as DigitalOcean's: the db volume alone.
    expect(extrasFor(VultrProvider).ingressIp('ewr')).toBe(0);
    expect(extrasFor(VultrProvider).dbVolume).toBe(0.1 * 10);
    expect(extrasFor(VultrProvider).rootVolume).toBe(0);
  });

  it('a DigitalOcean k8s cluster bills no ingress IP, only its db volume (the domain points at the master)', () => {
    expect(BILLING_EXTRAS.digitalocean).not.toHaveProperty('reservedIp');
    expect(DigitalOceanProvider.K8S_FLOATING_IP).toBe(false);
    expect(extrasFor(DigitalOceanProvider).ingressIp('nyc3')).toBe(0);
    expect(extrasFor(DigitalOceanProvider).dbVolume).toBe(0.1 * 10);
  });

  // The product catalog's Volume Low Latency 5K, read 2026-12-01: €0.000129999
  // per GB, billed by the hour, in all four zones.
  const LOW_LATENCY_5K = {
    perGbHour: 0.000129999,
    hoursPerMonth: 730,
    source:
      'https://api.scaleway.com/product-catalog/v2alpha1/public-catalog/products?product_types=block_storage&zone=fr-par-1',
    checked: '2026-12-01',
    verified: false,
  };

  it('the Scaleway root volume is priced as Volume Low Latency 5K from the product catalog, unverified', () => {
    const root = BILLING_EXTRAS.scaleway.rootVolume as Record<string, unknown>;
    expect(root).toMatchObject({ ...LOW_LATENCY_5K, gb: 40 });
    expect(String(root.note)).toMatch(/Volume Low Latency 5K/);
    expect(String(root.note)).toMatch(/not yet confirmed on an invoice/);
    // One per server: 40 x 0.000129999 x 730 = €3.80.
    expect(extrasFor(ScalewayProvider).rootVolume).toBeCloseTo(0.000129999 * 40 * 730, 10);
  });

  it('the Scaleway db volume is priced as the root volume is, unverified', () => {
    const volume = BILLING_EXTRAS.scaleway.volume as Record<string, unknown>;
    expect(volume).toMatchObject({ ...LOW_LATENCY_5K, gb: 11 });
    expect(String(volume.note)).toMatch(/10\.74 GB, billed as 11/);
    expect(String(volume.note)).toMatch(/Volume Low Latency 5K/);
    // One per cluster, on top of the root volume every server carries.
    expect(extrasFor(ScalewayProvider).dbVolume).toBeCloseTo(0.000129999 * 11 * 730, 10);
  });

  it('every Scaleway volume vibecarbon creates takes the default 5,000 IOPS, the class the grid prices', () => {
    // Volume Low Latency 5K is the SKU of an SBS volume at 5,000 IOPS, the
    // default for both: a root `sbs_volume` that names no IOPS, and a CSI
    // volume from a StorageClass with no parameters. Asking for 15,000
    // anywhere bills Volume Low Latency 15K, so it has to move the grid too.
    const read = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf8');
    for (const path of [
      'src/lib/iac/programs/scaleway-compose.js',
      'src/lib/iac/programs/scaleway-k8s.js',
      'src/lib/providers/scaleway.js',
    ]) {
      const source = read(path);
      expect(source, path).toMatch(/volume_?[tT]ype: 'sbs_volume'/);
      expect(source, path).not.toMatch(/iops/i);
    }
    // The StorageClass the k3s master applies: the heredoc kubectl reads.
    const init = loadCloudInit('scaleway-master-init.sh');
    const storageClass = init.match(/<< SCEOF\n([\s\S]*?)\nSCEOF/)?.[1] ?? '';
    expect(storageClass).toMatch(/name: scaleway-block-vibecarbon/);
    expect(storageClass).toMatch(/provisioner: csi\.scaleway\.com/);
    expect(storageClass).not.toMatch(/parameters|iops/i);
  });

  it('every declared extra names its source and the date it was checked', () => {
    for (const [provider, extras] of Object.entries(BILLING_EXTRAS)) {
      for (const [name, extra] of Object.entries(extras as Record<string, unknown>)) {
        expect(extra, `${provider}.${name}`).toMatchObject({
          source: expect.stringMatching(/^https:\/\//),
          checked: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        });
      }
    }
  });

  it('reads the Hetzner floating IP and volume prices from /v1/pricing', () => {
    const extras = parseHetznerExtras({
      pricing: {
        currency: 'USD',
        floating_ips: [
          {
            type: 'ipv4',
            prices: [{ location: 'nbg1', price_monthly: { net: '3.5000', gross: '4.1650' } }],
          },
        ],
        volume: { price_per_gb_month: { net: '0.0767', gross: '0.0913' } },
      },
    });
    expect(extras).toEqual({ floatingIpMonthly: { nbg1: 3.5 }, volumePerGbMonthly: 0.0767 });
    expect(parseHetznerExtras(readCatalogFixture('hetzner-pricing-eur'))).toEqual({
      floatingIpMonthly: null,
      volumePerGbMonthly: null,
    });
    expect(parseHetznerExtras(null)).toEqual({ floatingIpMonthly: null, volumePerGbMonthly: null });
  });
});
