/**
 * The channel keeps every released CLI on its own lines when main moves a
 * minor. The released readers are not copies: tests/fixtures holds v0.55.2's
 * and v0.54.1's own files, imported from those tags, and the first test proves
 * each is byte for byte the tag's blob. Those readers fetch channel.json;
 * every CLI from the next release on fetches lines.json.
 *
 * Nothing here reaches a registry or GitHub: upstream is a fake, the tags are
 * a fake git, and the fixtures are read from disk.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  MAIN,
  parseRelease,
  planChannel,
  readReleases,
  setOf,
} from '../../../scripts/version-channel.mjs';
import { parseChannelFile, readChannel, versionOf } from '../../../src/lib/version-channel.js';
import { bundledImageSet as bundled0541 } from '../../fixtures/version-channel-v0.54.1/src/lib/images.js';
import { parseChannelFile as parse0541 } from '../../fixtures/version-channel-v0.54.1/src/lib/version-channel.js';
import {
  bundledImageSet as bundled0552,
  K3S_SYSTEM_IMAGE_MIRRORS as system0552,
} from '../../fixtures/version-channel-v0.55.2/src/lib/images.js';
import { parseChannelFile as parse0552 } from '../../fixtures/version-channel-v0.55.2/src/lib/version-channel.js';

const FIXTURES = 'tests/fixtures';
const fixture = (tag: string, file: string) =>
  readFileSync(join(FIXTURES, `version-channel-${tag}`, file), 'utf8');
const digest = (seed: string) => `sha256:${seed.repeat(64).slice(0, 64)}`;

/** v0.55.2 as the job reads it: the newest release that fetches channel.json. */
const V0552 = parseRelease(fixture('v0.55.2', 'src/lib/images.js'), 'v0.55.2');
/** A release from the next one on, on v0.55.2's lines: it fetches lines.json. */
const V0560 = { ...V0552, name: 'v0.56.0' };

type Image = { repo: string; tag: string };

/** Upstream that lists `tags` per repo (else the current tag only). */
function upstream({
  tags = {},
  k3sChannels = {},
  k3sImages = {},
}: {
  tags?: Record<string, string[]>;
  k3sChannels?: Record<string, string>;
  k3sImages?: Record<string, string>;
}) {
  const table = (system: Array<{ repo: string; tag: string }>) =>
    system.map((i) => `docker.io/${i.repo}:${i.tag}`).join('\n');
  return {
    tags: async (image: Image) => tags[image.repo] ?? [image.tag],
    manifest: async () => ({ digest: digest('a'), index: digest('b') }),
    k3sChannels: async () => k3sChannels,
    k3sImages: async (version: string) => k3sImages[version] ?? table(MAIN.system),
  };
}

/** channel.json as it stands today: v0.55.2's lines, Traefik one patch past what it bundles. */
const today = () => {
  const set = setOf(V0552);
  set.images.traefik = `ghcr.io/hyperformant/traefik:v3.7.20@${digest('7')}`;
  return { channel: { schema: 1, ...set }, lines: null };
};

/** What each CLI takes from the planned lists. */
const takes = (out: { channel: unknown; lines: unknown }, tip: object) => ({
  v0541: parse0541(out.channel, bundled0541()),
  v0552: parse0552(out.channel, bundled0552()),
  v0560: parseChannelFile(out.lines, setOf(V0560)),
  main: parseChannelFile(out.lines, setOf(tip)),
});

describe('the released readers in the fixtures are the tags’ own', () => {
  /** `git hash-object`: what the tag's tree names, computed from the bytes. */
  const blob = (path: string) => {
    const bytes = readFileSync(path);
    return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  };

  it.each([
    ['v0.55.2', 'src/lib/version-channel.js', '9753700ae8cc92cf97068b324cd2f00b5080c0fb'],
    ['v0.55.2', 'src/lib/images.js', '85e620d751091c286df34bcb47748cbe4f10460d'],
    ['v0.55.2', 'src/lib/deploy/tier-registry.js', '133af13ae03d83e3d56749fb03e5ea6f0ba99467'],
    ['v0.54.1', 'src/lib/version-channel.js', 'e13c1edf5c6e75c9a533464b2f067e442aabf516'],
    ['v0.54.1', 'src/lib/images.js', 'd341ae4a9fc9edd3862fc1cbab599efc6cce153d'],
  ])('%s %s is blob %s', (tag, file, sha) => {
    expect(blob(join(FIXTURES, `version-channel-${tag}`, file))).toBe(sha);
  });

  it('both fetch channel.json', () => {
    for (const tag of ['v0.54.1', 'v0.55.2']) {
      expect(fixture(tag, 'src/lib/version-channel.js')).toContain(
        "'https://raw.githubusercontent.com/hyperformant/vibecarbon/channel/channel.json'",
      );
    }
  });
});

describe('the job reads a release from its images.js text, never running it', () => {
  it("reads main's own images.js as the live tables: every future tag stays readable", () => {
    const parsed = parseRelease(readFileSync('src/lib/images.js', 'utf8'), 'main');
    expect(parsed).toEqual({ ...MAIN });
  });

  it("reads v0.55.2's images.js as v0.55.2's own module has it", () => {
    expect(setOf(V0552)).toEqual(bundled0552());
    expect(V0552.system).toEqual(system0552);
  });

  const text = fixture('v0.55.2', 'src/lib/images.js');
  it.each([
    [
      'a key on another package',
      text.replace("repo: 'library/traefik'", "repo: 'library/evil'"),
      /images\.traefik is not library\/traefik/,
    ],
    [
      'a k3s with shell text',
      text.replace("'v1.37.2+k3s1';", "'v1.37.2+k3s1;reboot';"),
      /K3S_VERSION/,
    ],
    [
      'a table it cannot read whole',
      text.replace('  traefik: TRAEFIK_MIRROR,', '  ...MORE,'),
      /CHANNEL_IMAGES/,
    ],
    [
      'a digest that is not one',
      text.replace(/digest: 'sha256:44b6[0-9a-f]+'/, "digest: 'x'"),
      /traefik/,
    ],
  ])('refuses %s, naming the release', (_what, changed, why) => {
    expect(() => parseRelease(changed, 'v9.9.9')).toThrow(why);
    expect(() => parseRelease(changed, 'v9.9.9')).toThrow(/^v9\.9\.9: /);
  });
});

describe('readReleases', () => {
  const linesReader = readFileSync('src/lib/version-channel.js', 'utf8');
  const files: Record<string, Record<string, string>> = {
    'v0.50.1': {},
    'v0.54.1': { 'src/lib/version-channel.js': fixture('v0.54.1', 'src/lib/version-channel.js') },
    'v0.55.2': {
      'src/lib/version-channel.js': fixture('v0.55.2', 'src/lib/version-channel.js'),
      'src/lib/images.js': fixture('v0.55.2', 'src/lib/images.js'),
    },
    'v0.56.0': {
      'src/lib/version-channel.js': linesReader,
      'src/lib/images.js': readFileSync('src/lib/images.js', 'utf8'),
    },
  };
  const git = (
    tags = ['v0.56.0', 'v0.50.1', 'v0.55.2', 'v0.54.1', 'v0.57.0-rc1', 'latest', ''],
  ) => ({
    tags: () => tags,
    has: (tag: string, path: string) => path in (files[tag] ?? {}),
    show: vi.fn((tag: string, path: string) => files[tag][path]),
  });

  it('serves the newest tag that reads channel.json there, and every tag that reads lines.json', () => {
    const fake = git();
    const { tip, legacy, current } = readReleases(fake);
    expect(tip).toBe(MAIN);
    expect(legacy.name).toBe('v0.55.2');
    expect(current.map((r: { name: string }) => r.name)).toEqual(['v0.56.0']);
    // An older legacy tag's images.js is never fetched: only its reader, to classify it.
    const imagesRead = fake.show.mock.calls.filter(([, path]) => path === 'src/lib/images.js');
    expect(imagesRead.map(([tag]) => tag).sort()).toEqual(['v0.55.2', 'v0.56.0']);
  });

  it('a release that fetches lines.json under the repo name before the rename is served too', () => {
    files['v0.56.1'] = {
      'src/lib/version-channel.js': linesReader.replace(
        'hyperformant/carbon8/channel',
        'hyperformant/vibecarbon/channel',
      ),
      'src/lib/images.js': readFileSync('src/lib/images.js', 'utf8'),
    };
    const { current } = readReleases(git(['v0.55.2', 'v0.56.0', 'v0.56.1']));
    expect(current.map((r: { name: string }) => r.name)).toEqual(['v0.56.0', 'v0.56.1']);
    delete files['v0.56.1'];
  });

  it('refuses a reader that fetches anything else, naming the tag', () => {
    files['v0.58.0'] = {
      'src/lib/version-channel.js': linesReader.replace('/channel/lines.json', '/channel/x.json'),
    };
    expect(() => readReleases(git(['v0.55.2', 'v0.58.0']))).toThrow(/^v0\.58\.0: /);
    delete files['v0.58.0'];
  });

  it('refuses a checkout with no tags rather than publish a list for no one', () => {
    expect(() => readReleases(git([]))).toThrow(/no release tag reads channel\.json/);
  });
});

describe('main moves Traefik to a new minor', () => {
  const tip = {
    ...MAIN,
    images: {
      ...MAIN.images,
      traefik: { ...MAIN.images.traefik, tag: 'v3.8.0', digest: digest('8'), index: digest('9') },
    },
  };
  const plan = () =>
    planChannel({
      published: today(),
      releases: { tip, legacy: V0552, current: [V0560] },
      upstream: upstream({
        tags: { 'library/traefik': ['v3.7.19', 'v3.7.20', 'v3.7.21', 'v3.8.0', 'v3.8.1'] },
      }),
      drivers: [],
    });
  const traefik = (tag: string) => `ghcr.io/hyperformant/traefik:${tag}@${digest('a')}`;

  it('every CLI takes the newest patch of its own Traefik line', async () => {
    const out = await plan();
    const taken = takes(out, tip);
    expect(taken.v0552.set.images.traefik).toBe(traefik('v3.7.21'));
    expect(taken.v0552.ahead).toEqual([]);
    expect(taken.v0541.images.traefik).toBe(traefik('v3.7.21'));
    expect(taken.v0560.images.traefik).toBe(traefik('v3.7.21'));
    expect(taken.main.images.traefik).toBe(traefik('v3.8.1'));
  });

  it('channel.json keeps exactly the shape and lines v0.55.2 reads, and only patches move in it', async () => {
    const out = await plan();
    expect(Object.keys(out.channel)).toEqual(['schema', 'images', 'kubernetes']);
    expect(out.channel.schema).toBe(1);
    const { traefik: _moved, ...rest } = out.channel.images;
    const { traefik: _bundled, ...bundledRest } = bundled0552().images;
    expect(rest).toEqual(bundledRest);
    expect(out.lines.sets).toHaveLength(2);
  });

  it('copies both lines’ patches before either list names them', async () => {
    const out = await plan();
    const dsts = out.include.map((e: { dst: string }) => e.dst);
    expect(dsts).toEqual(
      expect.arrayContaining([
        'ghcr.io/hyperformant/traefik:v3.7.21',
        'ghcr.io/hyperformant/traefik:v3.8.1',
      ]),
    );
    expect(out.refs).toEqual(expect.arrayContaining([traefik('v3.7.21'), traefik('v3.8.1')]));
    // The smoke tests run main's.
    expect(out.tip.images.traefik).toBe(traefik('v3.8.1'));
  });

  it('a later run with nothing new changes nothing', async () => {
    const first = await plan();
    const again = await planChannel({
      published: { channel: first.channel, lines: first.lines },
      releases: { tip, legacy: V0552, current: [V0560] },
      upstream: upstream({
        tags: { 'library/traefik': ['v3.7.19', 'v3.7.20', 'v3.7.21', 'v3.8.0', 'v3.8.1'] },
      }),
      drivers: [],
    });
    expect(again.changed).toBe(false);
  });

  it('a CLI on a line no release bundles finds no set, and deploys its bundled copy', async () => {
    const out = await plan();
    const branch = setOf({
      ...MAIN,
      images: { ...MAIN.images, socat: { ...MAIN.images.socat, tag: '1.9.0.0' } },
    });
    expect(() => parseChannelFile(out.lines, branch)).toThrow(
      'it lists no versions for this CLI yet',
    );
    const { set, problem } = await readChannel({
      fetchFn: async () => new Response(JSON.stringify({ ...out.lines, sets: [] })),
    });
    expect(set).toBeUndefined();
    expect(problem).toBe('it lists no versions for this CLI yet');
  });
});

describe('main moves Kubernetes to a new minor', () => {
  const tip = {
    ...MAIN,
    k3s: 'v1.38.1+k3s1',
    kubernetes: {
      clusterAutoscaler: {
        ...MAIN.kubernetes.clusterAutoscaler,
        tag: 'v1.38.0',
        digest: digest('c'),
      },
      kubectl: {
        ...MAIN.kubernetes.kubectl,
        tag: '1.38.1',
        digest: digest('d'),
        index: digest('e'),
      },
    },
  };
  /** The 1.37 patch lists one system image at a new tag; the 1.38 one lists main's table. */
  const coredns = V0552.system.find((i: Image) => i.repo.endsWith('coredns'));
  const k3s137 = V0552.system
    .map((i: Image) => `docker.io/${i.repo}:${i === coredns ? '1.14.8' : i.tag}`)
    .join('\n');
  const plan = () =>
    planChannel({
      published: today(),
      releases: { tip, legacy: V0552, current: [V0560] },
      upstream: upstream({
        k3sChannels: { stable: 'v1.38.2+k3s1', 'v1.38': 'v1.38.2+k3s1', 'v1.37': 'v1.37.5+k3s1' },
        k3sImages: { 'v1.37.5+k3s1': k3s137 },
        tags: {
          'autoscaling/cluster-autoscaler': ['v1.37.0', 'v1.37.3', 'v1.38.0', 'v1.38.2'],
          'alpine/k8s': ['1.37.2', '1.37.6', '1.38.1', '1.38.3'],
        },
      }),
      drivers: [{ repo: 'x/ccm', tag: 'v1', minor: 38 }],
    });
  const versions = (kubernetes: Record<string, string>) =>
    Object.fromEntries(Object.entries(kubernetes).map(([key, v]) => [key, versionOf(v)]));

  it('every CLI takes the newest patch of its own Kubernetes set', async () => {
    const out = await plan();
    const taken = takes(out, tip);
    const on137 = { k3s: 'v1.37.5+k3s1', clusterAutoscaler: 'v1.37.3', kubectl: '1.37.6' };
    expect(versions(taken.v0552.set.kubernetes)).toEqual(on137);
    expect(taken.v0552.ahead).toEqual([]);
    expect(versions(taken.v0541.kubernetes)).toEqual(on137);
    expect(versions(taken.v0560.kubernetes)).toEqual(on137);
    expect(versions(taken.main.kubernetes)).toEqual({
      k3s: 'v1.38.2+k3s1',
      clusterAutoscaler: 'v1.38.2',
      kubectl: '1.38.3',
    });
    expect(out.waiting).toEqual([]);
  });

  it("copies each k3s's system images, a new tag read from upstream", async () => {
    const out = await plan();
    expect(out.include).toContainEqual({
      src: `docker.io/${coredns.repo}:1.14.8`,
      dst: 'ghcr.io/hyperformant/mirrored-coredns-coredns:1.14.8',
      digest: digest('a'),
      index: digest('b'),
    });
    expect(out.refs).toContain('ghcr.io/hyperformant/mirrored-coredns-coredns:1.14.8');
    expect(out.tip.kubernetes.k3s).toBe('v1.38.2+k3s1');
  });
});
