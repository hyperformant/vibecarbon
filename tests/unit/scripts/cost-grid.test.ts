/**
 * scripts/cost-grid.js: the README's "What it costs to run" grid.
 *
 * renderCostGrid and replaceSection are pure. computeEnvMonthly and
 * providerEntry run on the 2026-10-22 catalog fixtures (seedCatalog, with
 * each provider's live price records from their own fixtures), never the
 * network, and must give the grid the README published from that snapshot,
 * with each location picked as the deploy wizard picks it for a new project.
 * A price no API states comes from the provider's DOC_PRICES and prints
 * `est`, as does every total that includes one.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BILLED_LINES,
  computeEnvBreakdown,
  computeEnvMonthly,
  main,
  pricingEntry,
  providerEntry,
  renderCostGrid,
  renderPricingDoc,
  replaceSection,
  storageFor,
} from '../../../scripts/cost-grid.js';
import { loadCloudInit } from '../../../src/lib/iac/cloud-init.js';
import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';
import { cheapestDefaultRegion, priceOf } from '../../../src/lib/sizing.js';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { readCatalogFixture, seedCatalog } from '../helpers/catalog-fixtures.js';

const fixture = {
  date: '22 October 2026',
  providers: [
    {
      id: 'hetzner',
      label: 'Hetzner (USD account)',
      currency: '$',
      code: 'USD',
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
      code: 'EUR',
      rows: {
        compose: { monthly: 21.84, est: true, locations: ['fr-par-1'] },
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
      '| Scaleway | €21.84 est (fr-par-1) | €58.27 (fr-par-1) | €94.71 (fr-par-1 + nl-ams-1) |',
    );
  });

  it('says what est means', () => {
    expect(renderCostGrid(fixture)).toMatch(
      /a price marked est is from the provider's docs, because no API of theirs states it/,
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
          code: 'USD',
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
      providers: [
        { ...fixture.providers[0], label: 'Hetzner (EUR account)', currency: '€', code: 'EUR' },
      ],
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
      // The capture has cx23 out of stock in every location: priced anyway.
      '| Hetzner (USD account) | $7.09 (nbg1) | $25.61 (nbg1) | $44.14 (nbg1 + fsn1) |',
    ],
    [
      DigitalOceanProvider,
      'digitalocean',
      // The k8s db volume's price is documented, not read: est.
      '| DigitalOcean | $12 (nyc3) | $61 est (nyc3) | $98 est (nyc3 + tor1) |',
    ],
    [VultrProvider, 'vultr', '| Vultr | $10 (ewr) | $51 est (ewr) | $82 est (ewr + ord) |'],
    [
      LinodeProvider,
      'linode',
      '| Linode | $12 (us-iad) | $65.96 (us-iad) | $107.93 (us-iad + us-ord) |',
    ],
    [
      ScalewayProvider,
      'scaleway',
      // Every server bills a flexible IPv4 only Scaleway's docs price: est.
      '| Scaleway | €14 est (fr-par-1) | €59.42 est (fr-par-1) | €96.65 est (fr-par-1 + nl-ams-1) |',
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
    expect(computeEnvMonthly(DigitalOceanProvider, 'compose')).toMatchObject({
      monthly: 12,
      locations: ['tor1'],
    });
    expect(computeEnvMonthly(DigitalOceanProvider, 'compose-ha')).toMatchObject({
      monthly: 28,
      locations: ['sfo3', 'tor1'],
    });
  });

  it('computeEnvMonthly gives the brief grid for every provider and supported mode', () => {
    for (const [Provider, id] of EXPECTED) restores.push(seedCatalog(Provider, `2026-10-22/${id}`));
    expect(computeEnvMonthly(HetznerProvider, 'compose')).toMatchObject({
      monthly: 7.09,
      locations: ['nbg1'],
    });
    expect(computeEnvMonthly(HetznerProvider, 'compose-ha')).toMatchObject({
      monthly: 14.18,
      locations: ['nbg1', 'fsn1'],
    });
    expect(computeEnvMonthly(HetznerProvider, 'k8s')).toMatchObject({
      monthly: 25.61,
      locations: ['nbg1'],
    });
    expect(computeEnvMonthly(HetznerProvider, 'k8s-ha')).toMatchObject({
      monthly: 44.14,
      locations: ['nbg1', 'fsn1'],
    });
    // Every Hetzner and Linode line is a live price; a documented one is est.
    expect(computeEnvMonthly(HetznerProvider, 'k8s-ha').est).toBe(false);
    expect(computeEnvMonthly(LinodeProvider, 'k8s-ha').est).toBe(false);
    expect(computeEnvMonthly(DigitalOceanProvider, 'compose').est).toBe(false);
    expect(computeEnvMonthly(DigitalOceanProvider, 'k8s').est).toBe(true);
    expect(computeEnvMonthly(DigitalOceanProvider, 'compose')).toMatchObject({
      monthly: 12,
      locations: ['nyc3'],
    });
    expect(computeEnvMonthly(DigitalOceanProvider, 'compose-ha')).toMatchObject({
      monthly: 24,
      locations: ['nyc3', 'tor1'],
    });
    expect(computeEnvMonthly(DigitalOceanProvider, 'k8s')).toMatchObject({
      monthly: 61,
      locations: ['nyc3'],
    });
    expect(computeEnvMonthly(DigitalOceanProvider, 'k8s-ha')).toMatchObject({
      monthly: 98,
      locations: ['nyc3', 'tor1'],
    });
    expect(computeEnvMonthly(VultrProvider, 'compose')).toMatchObject({
      monthly: 10,
      locations: ['ewr'],
    });
    expect(computeEnvMonthly(VultrProvider, 'compose-ha')).toMatchObject({
      monthly: 20,
      locations: ['ewr', 'ord'],
    });
    // Servers 20 + 10 + 20, plus per cluster the 10 GB NVMe db volume at
    // 0.10 and no reserved IP: 50 + 1 = 51.
    expect(computeEnvMonthly(VultrProvider, 'k8s')).toMatchObject({
      monthly: 51,
      locations: ['ewr'],
    });
    // Standby master and db 20 + 10, plus its own volume: 51 + 30 + 1.
    expect(computeEnvMonthly(VultrProvider, 'k8s-ha')).toMatchObject({
      monthly: 82,
      locations: ['ewr', 'ord'],
    });
    expect(computeEnvMonthly(LinodeProvider, 'compose')).toMatchObject({
      monthly: 12,
      locations: ['us-iad'],
    });
    expect(computeEnvMonthly(LinodeProvider, 'compose-ha')).toMatchObject({
      monthly: 24,
      locations: ['us-iad', 'us-ord'],
    });
    // Servers 24 + 12 + 24, plus per cluster the reserved IP (0.0068 an hour,
    // 730 hours) and the 10 GB db volume at 0.10: 60 + 4.964 + 1 = 65.964.
    expect(computeEnvMonthly(LinodeProvider, 'k8s')).toMatchObject({
      monthly: 65.96,
      locations: ['us-iad'],
    });
    // Standby 24 + 12 plus its own reserved IP and volume: 96 + 2 * 5.964.
    expect(computeEnvMonthly(LinodeProvider, 'k8s-ha')).toMatchObject({
      monthly: 107.93,
      locations: ['us-iad', 'us-ord'],
    });
    expect(computeEnvMonthly(ScalewayProvider, 'compose')).toMatchObject({
      monthly: 14,
      locations: ['fr-par-1'],
    });
    expect(computeEnvMonthly(ScalewayProvider, 'compose-ha')).toMatchObject({
      monthly: 28,
      locations: ['fr-par-1', 'nl-ams-1'],
    });
    // DEV1-M twice and DEV1-S, each with a billed IPv4 and a 40 GB root
    // volume, plus the db volume: 2 * 14.74308 + 6.55248 + 3 * 3.65 +
    // 3 * 3.7959708 + 0.000129999 * 11 * 730.
    expect(computeEnvMonthly(ScalewayProvider, 'k8s')).toMatchObject({
      monthly: 59.42,
      locations: ['fr-par-1'],
    });
    // Plus a standby DEV1-M and DEV1-S, two IPv4, two roots and its own volume.
    expect(computeEnvMonthly(ScalewayProvider, 'k8s-ha')).toMatchObject({
      monthly: 96.65,
      locations: ['fr-par-1', 'nl-ams-1'],
    });
  });

  it('the rendered grid has every expected row, unsupported modes as "not yet"', () => {
    for (const [Provider, id] of EXPECTED) restores.push(seedCatalog(Provider, `2026-10-22/${id}`));
    const md = renderCostGrid({
      date: '22 October 2026',
      providers: EXPECTED.map(([Provider]) => providerEntry(Provider)),
      storage: Object.fromEntries(
        EXPECTED.map(([Provider, id]) => [id, storageFor(Provider).text]),
      ),
    });
    for (const [, , row] of EXPECTED) expect(md).toContain(row);
    expect(md).toContain(
      'Hetzner $7.99 est, DigitalOcean $5 est, Vultr $18, Linode $5, Scaleway usage-based (cents at this size)',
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
    // DigitalOcean compose: the $12 environment (2 GB droplet) plus the $5
    // Spaces base, which only its docs state.
    expect(md).toMatch(/\| DigitalOcean \| \$17 est \|/);
    expect(md).toContain('| all | | Load balancer | $0.00 (none) |');
    expect(md).toContain('| primary | nyc3 | database volume | $1.00 est |');
    expect(md).toMatch(/\*\*Environment subtotal\*\* \| \*\*\$61\.00 est\*\*/);
    expect(md).toContain('| primary | us-iad | k8s ingress IP | $4.96 |');
    // What est means, with every documented price's source.
    expect(md).toMatch(/- \*\*est:\*\* a price no API of the provider states, read from its docs/);
    expect(md).toContain(
      'DigitalOcean block volume ([docs](https://docs.digitalocean.com/products/volumes/details/pricing/), checked 2026-10-22)',
    );
    expect(md).toContain(
      'Vultr block volume ([docs](https://www.vultr.com/products/block-storage/), checked 2026-11-26; www.vultr.com refused',
    );
    expect(md).toContain('compose at least 2 GB, 4 GB with the observability add-on');
    expect(md).not.toContain('never below 4 GB');
    expect(md).not.toContain('\u2014');
  });

  it('a EUR Hetzner account is labelled and priced in EUR, never as USD', () => {
    restores.push(
      seedCatalog(HetznerProvider, '2026-10-22/hetzner', { pricing: 'hetzner-pricing-eur' }),
    );
    const entry = providerEntry(HetznerProvider);
    expect(entry.label).toBe('Hetzner (EUR account)');
    expect(entry.currency).toBe('€');
    // The documented base price in the account's currency, never the USD one.
    expect(storageFor(HetznerProvider)).toEqual({ monthly: 6.49, est: true, text: '€6.49 est' });
  });

  it('a stock-out moves the wizard, never a Hetzner price', () => {
    // The capture has cx23 out of stock in every location, and nbg1 loses
    // cpx12 too: the wizard starts a new compose project in fsn1 on cpx12,
    // and the grid still prices cx23 in nbg1, the cheapest type offered.
    restores.push(
      seedCatalog(HetznerProvider, '2026-10-22/hetzner', { drop: { nbg1: ['cpx12'] } }),
    );
    expect(cheapestDefaultRegion(HetznerProvider, ['compose'])).toBe('fsn1');
    const row = computeEnvBreakdown(HetznerProvider, 'compose');
    expect(row).toMatchObject({ monthly: 7.09, locations: ['nbg1'] });
    expect(row.items[0].item).toBe('compose server (cx23)');
    // The wizard's catalog is put back: still no cx23 to order.
    expect(cheapestDefaultRegion(HetznerProvider, ['compose'])).toBe('fsn1');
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

describe('billed lines', () => {
  const restores: Array<() => void> = [];
  afterEach(() => {
    for (const restore of restores.splice(0).reverse()) restore();
  });

  it('only Hetzner and Linode bill a k8s ingress IP of its own', () => {
    // DigitalOcean and Vultr point the domain at the master, and Scaleway's
    // ingress is the master's own flexible IP, which its IPv4 line counts.
    expect(
      Object.entries(BILLED_LINES)
        .filter(([, lines]) => lines.ingressIp)
        .map(([id]) => id),
    ).toEqual(['hetzner', 'linode']);
    expect(DigitalOceanProvider.K8S_FLOATING_IP).toBe(false);
    expect(VultrProvider.K8S_FLOATING_IP).toBe(false);
  });

  it('the Linode reserved IP bills by the hour, read from its API', () => {
    restores.push(seedCatalog(LinodeProvider, '2026-10-22/linode'));
    const ip = priceOf(LinodeProvider, 'ingressIp', 'us-iad');
    expect(ip).toMatchObject({ live: true, source: 'api' });
    expect(ip?.monthly).toBeCloseTo(0.0068 * 730, 10);
    expect(priceOf(LinodeProvider, 'volume', 'br-gru')?.monthly).toBe(0.14);
  });

  it('the Scaleway volumes are priced as Volume Low Latency 5K from the product catalog', () => {
    restores.push(seedCatalog(ScalewayProvider, '2026-10-22/scaleway'));
    const volume = priceOf(ScalewayProvider, 'volume', 'nl-ams-1');
    expect(volume).toMatchObject({ live: true, source: 'api' });
    expect(volume?.monthly).toBeCloseTo(0.000129999 * 730, 10);
    const { items } = computeEnvBreakdown(ScalewayProvider, 'k8s');
    const root = items.find((i) => i.item === 'master root volume');
    expect(root?.monthly).toBeCloseTo(0.000129999 * 40 * 730, 10);
    const db = items.find((i) => i.item === 'database volume');
    expect(db?.monthly).toBeCloseTo(0.000129999 * 11 * 730, 10);
  });

  it('a line with no price refuses the grid rather than understate it', () => {
    restores.push(seedCatalog(LinodeProvider, '2026-10-22/linode', { pricing: null }));
    expect(() => computeEnvBreakdown(LinodeProvider, 'k8s')).toThrow(
      /Linode has no ingressIp price in us-iad/,
    );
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
    expect(ScalewayProvider.volumeSku('fr-par-1')).toBe(
      '/storage/block/volume-low-latency-5k/fr-par-1',
    );
    // The StorageClass the k3s master applies: the heredoc kubectl reads.
    const init = loadCloudInit('scaleway-master-init.sh');
    const storageClass = init.match(/<< SCEOF\n([\s\S]*?)\nSCEOF/)?.[1] ?? '';
    expect(storageClass).toMatch(/name: scaleway-block-vibecarbon/);
    expect(storageClass).toMatch(/provisioner: csi\.scaleway\.com/);
    expect(storageClass).not.toMatch(/parameters|iops/i);
  });
});
