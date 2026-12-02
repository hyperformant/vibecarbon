/**
 * conventionalStandbyRegion for every region of every provider, as recorded
 * from the five hand-written bodies before they became one base method over
 * a STANDBY_PAIRS static. The table is the whole input space: a provider's
 * own region keys (the test fails when one is missing from the table), and
 * a name the provider does not know, which has no pair and no continent and
 * so takes the provider's last resort whatever it is spelled.
 *
 * getDefaultStandbyRegion keeps this answer offline, on a price tie, and
 * when no partner can place the standby, so a changed row moves where a
 * standby is created.
 */
import { describe, expect, it } from 'vitest';
import { PROVIDERS } from '../../../src/lib/providers/index.js';

const UNKNOWN = 'not-a-region';

const RECORDED: Record<string, Record<string, string>> = {
  hetzner: {
    fsn1: 'nbg1',
    nbg1: 'fsn1',
    hel1: 'fsn1',
    ash: 'hil',
    hil: 'ash',
    [UNKNOWN]: 'nbg1',
  },
  digitalocean: {
    nyc3: 'sfo3',
    sfo3: 'nyc3',
    ams3: 'fra1',
    fra1: 'ams3',
    lon1: 'ams3',
    tor1: 'nyc3',
    sgp1: 'syd1',
    blr1: 'sgp1',
    syd1: 'sgp1',
    atl1: 'nyc3',
    [UNKNOWN]: 'sfo3',
  },
  linode: {
    'us-iad': 'us-ord',
    'us-iad-2': 'us-iad',
    'us-ord': 'us-iad',
    'us-sea': 'us-lax',
    'us-lax': 'us-sea',
    'us-mia': 'us-iad',
    'us-east': 'us-southeast',
    'us-southeast': 'us-east',
    'fr-par': 'de-fra-2',
    'gb-lon': 'fr-par',
    'de-fra-2': 'fr-par',
    'in-maa': 'sg-sin-2',
    'sg-sin-2': 'jp-tyo-3',
    'jp-tyo-3': 'sg-sin-2',
    'id-cgk': 'in-maa',
    'br-gru': 'us-iad',
    [UNKNOWN]: 'us-iad',
  },
  vultr: {
    ewr: 'ord',
    ord: 'ewr',
    lax: 'sjc',
    sjc: 'lax',
    ams: 'lhr',
    lhr: 'ams',
    sgp: 'syd',
    syd: 'sgp',
    [UNKNOWN]: 'ewr',
  },
  scaleway: {
    'fr-par-1': 'nl-ams-1',
    'fr-par-2': 'nl-ams-2',
    'nl-ams-1': 'fr-par-1',
    'nl-ams-2': 'fr-par-2',
    [UNKNOWN]: 'fr-par-1',
  },
};

it('the table covers exactly the registered providers', () => {
  expect(Object.keys(RECORDED).sort()).toEqual(Object.keys(PROVIDERS).sort());
});

describe.each(Object.entries(PROVIDERS))('%s', (id, Provider) => {
  const recorded = RECORDED[id] ?? {};

  it('the table holds every region key the provider declares, and no other', () => {
    const declared = new Set([
      ...Object.keys(Provider.REGIONS),
      ...Object.keys((Provider as unknown as { REGION_CONTINENT: object }).REGION_CONTINENT),
      ...Provider.HA_REGIONS,
      Provider.DEFAULT_REGION,
    ]);
    expect(Object.keys(recorded).sort()).toEqual([...declared, UNKNOWN].sort());
  });

  it('answers the recorded standby for every region', () => {
    const got = Object.fromEntries(
      Object.keys(recorded).map((region) => [region, Provider.conventionalStandbyRegion(region)]),
    );
    expect(got).toEqual(recorded);
  });

  it('answers the last resort for no region at all', () => {
    for (const none of ['', undefined]) {
      expect(Provider.conventionalStandbyRegion(none as string)).toBe(recorded[UNKNOWN]);
    }
  });
});
