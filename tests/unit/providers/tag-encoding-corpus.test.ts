/**
 * The tag every provider writes for a label, pinned byte for byte.
 *
 * A tag is how destroy, the e2e sweeps, the autoscaler and the name-claim
 * guard recognise a resource as ours. One changed byte and they stop seeing
 * servers that keep billing. So the expected tags here are a recording, not
 * a rule restated: tests/unit/fixtures/tag-encoding-corpus.json holds what
 * each provider's encodeLabel and encodeLabels returned at the commit it
 * names (`recordedFrom`), before the encoding moved into tag-labels.js, and
 * what DigitalOcean's listServersDetailed asked for and kept.
 *
 * Never edit the fixture to make this pass. A tag that differs from the
 * recording is a tag live resources do not carry.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithRetryMock = vi.fn();
vi.mock('../../../src/lib/fetch-retry.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  fetchWithRetry: (...args: unknown[]) => fetchWithRetryMock(...args),
}));

type Labels = Record<string, string>;
type TagModule = {
  encodeLabel: (key: string, value: unknown) => string;
  encodeLabels: (labels?: Labels) => string[];
};
type Corpus = {
  recordedFrom: string;
  providers: string[];
  /** [key, value, then one recorded tag per provider, in `providers` order] */
  encodeLabel: Array<[string, unknown, ...string[]]>;
  /** [labels, then one recorded tag list per provider, in `providers` order] */
  encodeLabels: Array<[Labels, ...string[][]]>;
  digitaloceanListing: {
    droplets: Array<{ id: number; tags?: string[] | null }>;
    cases: Array<{ labels: Labels; urls: string[]; ids: number[] }>;
  };
};

const ROOT = join(import.meta.dirname, '..', '..', '..');
const PROVIDERS_DIR = join(ROOT, 'src', 'lib', 'providers');
const corpus: Corpus = JSON.parse(
  readFileSync(join(ROOT, 'tests', 'unit', 'fixtures', 'tag-encoding-corpus.json'), 'utf8'),
);

const modules: Record<string, Record<string, unknown>> = {};
for (const file of readdirSync(PROVIDERS_DIR).filter((f) => f.endsWith('.js'))) {
  modules[file.replace(/\.js$/, '')] = await import(join(PROVIDERS_DIR, file));
}
const tagModule = (name: string) => modules[name] as unknown as TagModule;

describe('the corpus covers what a tag can be made from', () => {
  it('names every provider module that encodes labels as tags, and no other', () => {
    const encoders = Object.keys(modules).filter((name) => 'encodeLabel' in modules[name]);
    expect(encoders.sort()).toEqual([...corpus.providers].sort());
    // Hetzner carries labels as key/value pairs and encodes nothing.
    expect(encoders).not.toContain('hetzner');
    for (const name of encoders) expect(modules[name]).toHaveProperty('encodeLabels');
  });

  it('holds the characters and lengths that change a tag', () => {
    const values = corpus.encodeLabel.map(([, value]) => value);
    const strings = values.filter((v): v is string => typeof v === 'string');
    expect(corpus.encodeLabel).toHaveLength(408);
    expect(strings.some((v) => v.includes(':'))).toBe(true);
    expect(strings.some((v) => v.includes('/'))).toBe(true);
    expect(strings.some((v) => v.includes(' '))).toBe(true);
    expect(strings).toContain('');
    // Unicode inside the first plane, and outside it (two UTF-16 units).
    expect(strings.some((v) => /[\u0080-￿]/.test(v) && !/[\ud800-\udfff]/.test(v))).toBe(true);
    expect(strings.some((v) => /[\ud800-\udbff][\udc00-\udfff]/.test(v))).toBe(true);
    // A project name over 50 characters, and tags on each side of Linode's cap.
    const projects = corpus.encodeLabel.filter(([key]) => key === 'project');
    expect(projects.some(([, v]) => typeof v === 'string' && v.length > 50)).toBe(true);
    const lengths = projects.map(([key, v]) => `${key}:${v}`.length);
    expect(lengths).toEqual(expect.arrayContaining([50, 51]));
    // Keys the encoding changes too: a slash, a colon, a space, unicode,
    // none, and one longer than the cap by itself.
    const keys = new Set(corpus.encodeLabel.map(([key]) => key));
    for (const key of ['cluster-autoscaler/node', 'a:b', 'key with space', 'clé', '']) {
      expect(keys).toContain(key);
    }
    expect([...keys].some((key) => key.length > 50)).toBe(true);
    expect(values.some((v) => typeof v !== 'string')).toBe(true);
  });
});

describe.each(corpus.providers.map((name, column) => ({ name, column })))(
  '$name writes the recorded tags',
  ({ name, column }) => {
    it('encodeLabel returns the recorded tag for every key and value', () => {
      const { encodeLabel } = tagModule(name);
      const got = corpus.encodeLabel.map(([key, value]) => [key, value, encodeLabel(key, value)]);
      const recorded = corpus.encodeLabel.map((row) => [row[0], row[1], row[2 + column]]);
      expect(got).toEqual(recorded);
    });

    it('encodeLabels returns the recorded tags, in the recorded order', () => {
      const { encodeLabels } = tagModule(name);
      const got = corpus.encodeLabels.map(([labels]) => [labels, encodeLabels(labels)]);
      const recorded = corpus.encodeLabels.map((row) => [row[0], row[1 + column]]);
      expect(got).toEqual(recorded);
    });

    it('a missing value and a missing label map encode as recorded', () => {
      // JSON holds no `undefined`, so these two are written out here.
      const { encodeLabel, encodeLabels } = tagModule(name);
      expect(encodeLabel('project', undefined)).toBe('project:undefined');
      expect(encodeLabels()).toEqual([]);
    });
  },
);

describe('DigitalOcean listServersDetailed asks for and keeps the recorded droplets', () => {
  beforeEach(() => fetchWithRetryMock.mockReset());

  it.each(corpus.digitaloceanListing.cases)('labels $labels', async ({ labels, urls, ids }) => {
    const { droplets } = corpus.digitaloceanListing;
    fetchWithRetryMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ droplets, links: {} }),
    }));
    const { DigitalOceanProvider } = modules.digitalocean as {
      DigitalOceanProvider: new (
        token: string,
      ) => {
        listServersDetailed: (l: Labels) => Promise<{ items: Array<{ id: number }> }>;
      };
    };
    const { items } = await new DigitalOceanProvider('tok').listServersDetailed(labels);
    expect(fetchWithRetryMock.mock.calls.map((call) => call[0])).toEqual(urls);
    expect(items.map((d) => d.id)).toEqual(ids);
  });
});
