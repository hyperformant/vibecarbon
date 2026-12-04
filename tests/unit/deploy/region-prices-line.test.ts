/**
 * The region prompt's price labels and the dim line above them: a label
 * reads `from $17.00/mo` when every price in it is from this run's live
 * read, `from €10.20/mo est` when any is cached or documented, and the line
 * says the prices are monthly and before tax, and when they came from the
 * per-user cache, how old it is.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { regionPricesLine, regionPromptChoices } from '../../../src/lib/deploy/prompts.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import { seedCatalog } from '../helpers/catalog-fixtures.js';

describe('regionPricesLine', () => {
  const now = new Date('2026-12-03T12:00:00Z');

  it('live prices: monthly, before tax', () => {
    expect(regionPricesLine({ cached: false, fetchedAt: '2026-12-01T00:00:00Z', now })).toBe(
      'prices per month, excl. tax',
    );
  });

  it('cached prices name their day, and warn after 30 days', () => {
    expect(regionPricesLine({ cached: true, fetchedAt: '2026-12-03T08:00:00Z', now })).toBe(
      'prices per month, excl. tax, as of 3 Dec (cached)',
    );
    expect(regionPricesLine({ cached: true, fetchedAt: '2026-10-20T08:00:00Z', now })).toBe(
      'prices per month, excl. tax, as of 20 Oct (cached), may be out of date',
    );
    expect(regionPricesLine({ cached: true, fetchedAt: 'garbage', now })).toBe(
      'prices per month, excl. tax',
    );
  });
});

describe('regionPromptChoices', () => {
  const restores: Array<() => void> = [];
  afterEach(() => {
    for (const restore of restores.splice(0).reverse()) restore();
  });

  it('a documented price marks the label est', () => {
    restores.push(seedCatalog(ScalewayProvider, '2026-10-22/scaleway'));
    const { options, priced, cached } = regionPromptChoices(
      ScalewayProvider,
      { 'fr-par-1': 'Paris 1' },
      ['compose'],
    );
    expect(options[0].label).toMatch(/^fr-par-1 - Paris 1 · from €\d+\.\d\d\/mo est$/);
    expect(priced).toBe(true);
    expect(cached).toBe(false);
  });

  it('live prices have no est; a cached one makes the label est and the choices cached', () => {
    restores.push(seedCatalog(HetznerProvider, '2026-10-22/hetzner'));
    const regions = { nbg1: 'Nuremberg' };
    expect(regionPromptChoices(HetznerProvider, regions, ['compose']).options[0].label).toBe(
      'nbg1 - Nuremberg · from $14.09/mo',
    );
    // biome-ignore lint/suspicious/noExplicitAny: the live and cached records loadPrices sets
    const H = HetznerProvider as any;
    H._cachedPrices = H._livePrices.map((r: object) => ({ ...r }));
    H._livePrices = null;
    const choices = regionPromptChoices(HetznerProvider, regions, ['compose']);
    expect(choices.options[0].label).toBe('nbg1 - Nuremberg · from $14.09/mo est');
    expect(choices.cached).toBe(true);
  });

  it('offline the labels are priced from the cache, and the default region stands', () => {
    restores.push(seedCatalog(HetznerProvider, '2026-10-22/hetzner'));
    // biome-ignore lint/suspicious/noExplicitAny: an offline run with a cache
    const H = HetznerProvider as any;
    const cache = [
      ...H._livePrices,
      {
        item: 'server:cx23',
        amount: 6.49,
        currency: 'USD',
        unit: 'month',
        location: 'nbg1',
        source: 'api',
        url: 'https://api.hetzner.cloud/v1/server_types',
        checked: '2026-10-22',
      },
    ];
    Object.assign(H, {
      _locationTypes: null,
      _prices: null,
      _livePrices: null,
      _cachedPrices: cache,
    });
    const { options, initialValue } = regionPromptChoices(
      H,
      { nbg1: 'Nuremberg', fsn1: 'Falkenstein' },
      ['compose'],
      { minRamGb: { compose: 4 } },
    );
    expect(initialValue).toBe(HetznerProvider.DEFAULT_REGION);
    expect(options.find((o) => o.value === 'nbg1')?.label).toBe(
      'nbg1 - Nuremberg · from $7.09/mo est',
    );
    // No cached price for fsn1's server: no price shown there.
    expect(options.find((o) => o.value === 'fsn1')?.label).toBe('fsn1 - Falkenstein');
  });
});
