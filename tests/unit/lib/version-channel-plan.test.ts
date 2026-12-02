/**
 * The job's planning step, on fake upstreams: what moves, what stays, and what
 * it asks the mirror job to copy. Nothing here reaches a registry.
 * `scripts/version-channel.mjs` is exercised through its exported functions,
 * and through its own `write` command for the last check before a publish.
 * Here every release the channel serves is main; the lines main moved away
 * from are tests/unit/lib/version-channel-lines.test.ts.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  driverPinsIn,
  k3sAhead,
  k3sCandidates,
  k8sMinorOfGoMod,
  MAIN,
  parseK3sImages,
  parseRelease,
  pickImage,
  planChannel,
  setOf,
  systemImagesProblem,
} from '../../../scripts/version-channel.mjs';
import {
  bundledImageSet,
  CHANNEL_IMAGES,
  K3S_SYSTEM_IMAGE_MIRRORS,
  K3S_VERSION,
  SCALEWAY_CSI_VERSION,
  TRAEFIK_MIRROR,
} from '../../../src/lib/images.js';
import { CHANNEL_SCHEMA, parseChannelFile, versionOf } from '../../../src/lib/version-channel.js';
import { gitScrubbedEnv } from '../../_shared/git-env.js';
import { createTempDir } from '../../_shared/temp-dir.js';

/** v0.55.2's own files, imported from the tag (version-channel-lines.test.ts proves they are). */
const V0552 = 'tests/fixtures/version-channel-v0.55.2';
const SCRIPT = join(process.cwd(), 'scripts/version-channel.mjs');
const bundled = bundledImageSet();
type ImageSet = ReturnType<typeof bundledImageSet>;
/** The two lists as published when the channel is on main's lines and nothing moved. */
const published = (set: ImageSet = structuredClone(bundled)) => ({
  channel: { schema: 1, ...set },
  lines: { schema: CHANNEL_SCHEMA, sets: [set] },
});
/** Main as every release: the newest release reading channel.json bundles what main does. */
const releases = { tip: MAIN, legacy: { ...MAIN, name: 'v0.55.2' }, current: [] };
/** The set a CLI built from main takes from the planned lines. */
const mainSet = (out: { lines: unknown }) => parseChannelFile(out.lines, bundled);
const digest = (seed: string) => `sha256:${seed.repeat(64).slice(0, 64)}`;
const [, K3S_MINOR] = K3S_VERSION.match(/^v1\.(\d+)\./) as RegExpMatchArray;
const MINOR = Number(K3S_MINOR);

const IMAGES_TXT = K3S_SYSTEM_IMAGE_MIRRORS.map((i) => `docker.io/${i.repo}:${i.tag}`)
  .concat(['docker.io/rancher/klipper-lb:v0.4.13', 'docker.io/rancher/klipper-helm:v0.9.1'])
  .join('\n');

type Image = { repo: string; tag?: string };

/** An upstream with nothing new, for a test to override one lookup of. */
function upstream(overrides: Record<string, unknown> = {}) {
  return {
    tags: async (image: Image) => [image.tag as string, 'latest', '9.9.9-rc1'],
    manifest: async (_image: Image, tag: string) => ({
      digest: digest('a'),
      index: digest(tag.replace(/\D/g, '').slice(-1) || 'b'),
    }),
    k3sChannels: async () => ({ stable: K3S_VERSION, [`v1.${MINOR}`]: K3S_VERSION }),
    k3sImages: async () => IMAGES_TXT,
    ...overrides,
  };
}

const drivers = (minor = MINOR) => [{ repo: 'x/ccm', tag: 'v1', minor }];

/** A CRD-only apply: the snapshot CRDs a CSI driver's VolumeSnapshotClass needs. */
const CRD_APPLY =
  'kubectl apply -f https://raw.githubusercontent.com/kubernetes-csi/external-snapshotter/v8.4.0/client/config/crd/snapshot.storage.k8s.io_volumesnapshots.yaml \\\n';

/** `version` one up at part `at` (0 major, 1 minor, 2 patch), later parts zeroed. */
const bump = (version: string, at: number) => {
  let i = -1;
  return version.replace(/\d+/g, (d) => {
    i += 1;
    if (i < at) return d;
    return i === at ? String(Number(d) + 1) : '0';
  });
};
const TRAEFIK_PATCH = bump(TRAEFIK_MIRROR.tag, 2);
const TRAEFIK_MINOR = bump(TRAEFIK_MIRROR.tag, 1);

/** Tags of `tags` for one repo, the rest as bundled. */
const tagsFor = (repo: string, ...more: string[]) =>
  async function tags(image: Image) {
    return image.repo === repo ? [image.tag as string, ...more] : [image.tag as string];
  };

describe('pickImage', () => {
  it('takes the newest patch, and leaves a new minor for a CLI release, named', () => {
    expect(pickImage('v3.7.17', ['v3.7.17', 'v3.7.18', 'v3.8.0', 'v3.9.1'])).toEqual({
      next: 'v3.7.18',
      minor: 'v3.9.1',
      major: null,
    });
  });

  it('leaves a new major and names it', () => {
    expect(pickImage('v3.7.17', ['v3.7.17', 'v4.0.0', 'v4.1.0'])).toEqual({
      next: null,
      minor: null,
      major: 'v4.1.0',
    });
  });

  it('moves the patch and still names the major', () => {
    expect(pickImage('1.8.1.3', ['1.8.1.4', '2.0.0.0'])).toEqual({
      next: '1.8.1.4',
      minor: null,
      major: '2.0.0.0',
    });
  });

  it('counts every part past the minor as patch', () => {
    expect(pickImage('1.8.1.3', ['1.8.1.4', '1.8.2.0', '1.9.0.0'])).toEqual({
      next: '1.8.2.0',
      minor: '1.9.0.0',
      major: null,
    });
  });

  it.each([
    ['a prerelease', 'v3.8.0-rc1'],
    ['a suffix', 'v3.8.0-alpine'],
    ['another shape', 'v3.8'],
    ['no prefix', '3.8.0'],
    ['a name', 'latest'],
    ['shell text', 'v3.8.0;reboot'],
  ])('ignores %s', (_what, tag) => {
    expect(pickImage('v3.7.17', [tag])).toEqual({ next: null, minor: null, major: null });
  });

  it('never goes back', () => {
    expect(pickImage('v3.7.17', ['v3.7.16', 'v3.6.99', 'v2.0.0'])).toEqual({
      next: null,
      minor: null,
      major: null,
    });
  });
});

describe('the driver support oracle', () => {
  it.each([
    ['a require', 'require (\n\tk8s.io/client-go v0.37.1\n)', 37],
    ['a single require', 'require k8s.io/api v0.36.2\n', 36],
    ['a replace over an old require', 'k8s.io/api v0.34.1\nk8s.io/api => k8s.io/api v0.37.0\n', 37],
    ['the kubernetes module', 'k8s.io/kubernetes v1.37.0\n', 37],
    ['mount-utils alone', 'k8s.io/mount-utils v0.37.1\n', 37],
  ])('reads %s', (_what, goMod, minor) => {
    expect(k8sMinorOfGoMod(goMod)).toBe(minor);
  });

  it('ignores modules that do not follow Kubernetes', () => {
    const goMod = 'k8s.io/utils v0.99.0\nk8s.io/klog/v2 v2.130.1\nk8s.io/api v0.36.0\n';
    expect(k8sMinorOfGoMod(goMod)).toBe(36);
  });

  it('refuses a go.mod that says nothing', () => {
    expect(() => k8sMinorOfGoMod('module x\n')).toThrow(/no Kubernetes module/);
  });

  it('finds every driver the cloud-init scripts install, with the tag they install', () => {
    const scripts = [
      'master-init.sh',
      'do-master-init.sh',
      'linode-master-init.sh',
      'vultr-master-init.sh',
    ].map((f) => readFileSync(join('carbon/cloud-init/k3s', f), 'utf8'));
    expect(
      driverPinsIn(scripts)
        .map((d: { repo: string }) => d.repo)
        .sort(),
    ).toEqual([
      'digitalocean/csi-digitalocean',
      'digitalocean/digitalocean-cloud-controller-manager',
      'hetznercloud/csi-driver',
      'hetznercloud/hcloud-cloud-controller-manager',
      'linode/linode-blockstorage-csi-driver',
      'vultr/vultr-csi',
    ]);
    expect(driverPinsIn(scripts).every((d: { tag: string }) => /^v\d/.test(d.tag))).toBe(true);
  });

  it('finds a driver rendered into a committed manifest, from its header', () => {
    // liveDrivers reads every file in the directory, a committed render too.
    const dir = 'carbon/cloud-init/k3s';
    const scripts = readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8'));
    expect(driverPinsIn(scripts)).toContainEqual({ repo: 'scaleway/scaleway-csi', tag: 'v0.3.6' });
    // One line, exactly: a header quoted in a comment or a URL is no pin.
    expect(driverPinsIn(['#  Rendered from https://github.com/x/csi v1.0.0\n'])).toEqual([]);
    expect(driverPinsIn(['# Rendered from https://github.com/x/csi v1.0.0 \n'])).toEqual([]);
    expect(driverPinsIn(['# Rendered from https://github.com/x/csi v1.0.0\n'])).toEqual([
      { repo: 'x/csi', tag: 'v1.0.0' },
    ]);
  });

  it('the header tag equals every scaleway/scaleway-csi image tag in the render and SCALEWAY_CSI_VERSION', () => {
    const render = readFileSync('carbon/cloud-init/k3s/_scaleway-csi.yaml', 'utf8');
    const [pin] = driverPinsIn([render]);
    expect(pin).toEqual({ repo: 'scaleway/scaleway-csi', tag: SCALEWAY_CSI_VERSION });
    const tags = [
      ...render.matchAll(/^\s*image:\s*"?scaleway\/scaleway-csi:(v[\d.]+)"?\s*$/gm),
    ].map(([, tag]) => tag);
    // The node plugin and the controller.
    expect(tags).toEqual([SCALEWAY_CSI_VERSION, SCALEWAY_CSI_VERSION]);
  });

  it('a CRD-only URL is no driver: those CRDs follow a CSI sidecar, not Kubernetes', () => {
    const driver =
      'csi_fetch_mirrored https://raw.githubusercontent.com/x/csi/v2.0.0/deploy/driver.yml /root/csi.yaml\n';
    expect(driverPinsIn([`${CRD_APPLY}${driver}`])).toEqual([{ repo: 'x/csi', tag: 'v2.0.0' }]);
  });
});

describe('k3s-images.txt', () => {
  it('parses a repo and tag per line', () => {
    expect(parseK3sImages('docker.io/rancher/mirrored-pause:3.10.2\n\n')).toEqual([
      { repo: 'rancher/mirrored-pause', tag: '3.10.2' },
    ]);
  });

  it('a set whose system images we mirror has no problem', () => {
    expect(systemImagesProblem(parseK3sImages(IMAGES_TXT))).toBeNull();
  });

  it('a new system image stops the set: nothing would serve it', () => {
    const images = parseK3sImages(`${IMAGES_TXT}\ndocker.io/rancher/mirrored-new:1.0.0`);
    expect(systemImagesProblem(images)).toContain('rancher/mirrored-new');
  });

  it('losing one we rely on stops the set too', () => {
    const images = parseK3sImages(IMAGES_TXT).filter(
      (i: { repo: string }) => i.repo !== 'rancher/mirrored-pause',
    );
    expect(systemImagesProblem(images)).toContain('rancher/mirrored-pause');
  });
});

describe('k3sCandidates', () => {
  const channels = {
    stable: 'v1.38.2+k3s1',
    'v1.38': 'v1.38.2+k3s1',
    'v1.37': 'v1.37.9+k3s2',
    'v1.36': 'v1.36.5+k3s1',
    'v1.35': 'v1.35.9+k3s1',
  };

  it('only the current minor: its own channel when stable is past it, then the current', () => {
    expect(k3sCandidates('v1.36.1+k3s1', channels)).toEqual(['v1.36.5+k3s1', 'v1.36.1+k3s1']);
  });

  it('stable when stable is on the current minor', () => {
    expect(
      k3sCandidates('v1.37.2+k3s1', { stable: 'v1.37.4+k3s2', 'v1.37': 'v1.37.4+k3s2' }),
    ).toEqual(['v1.37.4+k3s2', 'v1.37.2+k3s1']);
  });

  it("does not run ahead of stable on stable's own minor", () => {
    expect(
      k3sCandidates('v1.37.2+k3s1', { stable: 'v1.37.2+k3s1', 'v1.37': 'v1.37.3+k3s1' }),
    ).toEqual(['v1.37.2+k3s1']);
  });

  it('skips anything older than the current, or on another major', () => {
    expect(k3sCandidates('v1.37.2+k3s1', { stable: 'v1.37.1+k3s1' })).toEqual(['v1.37.2+k3s1']);
    expect(k3sCandidates('v1.37.2+k3s1', { stable: 'v2.0.0+k3s1' })).toEqual(['v1.37.2+k3s1']);
  });

  it('skips a prerelease and a name that is not a release', () => {
    expect(
      k3sCandidates('v1.37.2+k3s1', { stable: 'v1.38.0-rc1+k3s1', 'v1.37': 'nonsense' }),
    ).toEqual(['v1.37.2+k3s1']);
  });
});

describe('k3sAhead', () => {
  it.each([
    ['a newer minor in stable', { stable: 'v1.38.2+k3s1' }, 'v1.38.2+k3s1'],
    ['a new major in stable', { stable: 'v2.0.0+k3s1' }, 'v2.0.0+k3s1'],
    ['a patch of this minor', { stable: 'v1.37.9+k3s1' }, null],
    ['an older stable', { stable: 'v1.36.9+k3s1' }, null],
    ['a prerelease', { stable: 'v1.38.0-rc1+k3s1' }, null],
    ['no stable', {}, null],
  ])('%s', (_what, channels, ahead) => {
    expect(k3sAhead('v1.37.2+k3s1', channels)).toBe(ahead);
  });
});

describe('planChannel', () => {
  type Published = {
    channel: { images: Record<string, string>; kubernetes: Record<string, string> };
    lines: unknown;
  };
  const plan = (over = {}, driverList = drivers(), docs: Published = published()) =>
    planChannel({ published: docs, releases, upstream: upstream(over), drivers: driverList });
  const dsts = (out: { include: Array<{ dst: string }> }) => out.include.map((e) => e.dst);
  /** A published pair whose one set has `change` applied. */
  const publishedWith = (change: (set: ImageSet) => void) => {
    const set = structuredClone(bundled);
    change(set);
    return published(set);
  };

  it('nothing new is no change', async () => {
    const out = await plan();
    expect(out.changed).toBe(false);
    expect(out.channel).toEqual(published().channel);
    expect(out.lines).toEqual(published().lines);
    expect(out.waiting).toEqual([]);
  });

  it('the first run writes lines.json beside channel.json, and copies every ref it serves', async () => {
    const out = await plan({}, drivers(), { ...published(), lines: null });
    expect(out.changed).toBe(true);
    expect(out.lines).toEqual(published().lines);
    expect(out.channel).toEqual(published().channel);
    // A ref already in ghcr costs the mirror job one inspect, and an empty
    // matrix would fail the job: every served ref is in it.
    expect(dsts(out).sort()).toEqual(
      [
        ...Object.values(bundled.images),
        bundled.kubernetes.clusterAutoscaler,
        bundled.kubernetes.kubectl,
      ]
        .map((ref) => ref.slice(0, ref.indexOf('@')))
        .sort(),
    );
  });

  it('a patch moves that one ref in both lists and mirrors it, and each passes the CLI validator', async () => {
    const out = await plan({ tags: tagsFor('library/traefik', TRAEFIK_PATCH) });
    const ref = `ghcr.io/hyperformant/traefik:${TRAEFIK_PATCH}@${digest('a')}`;
    expect(out.changed).toBe(true);
    expect(mainSet(out).images.traefik).toBe(ref);
    expect(out.channel.images.traefik).toBe(ref);
    expect(mainSet(out).images.socat).toBe(bundled.images.socat);
    expect(out.include).toContainEqual({
      src: `docker.io/library/traefik:${TRAEFIK_PATCH}`,
      dst: `ghcr.io/hyperformant/traefik:${TRAEFIK_PATCH}`,
      digest: digest('a'),
      index: expect.stringMatching(/^sha256:/),
    });
    expect(out.refs).toContain(ref);
  });

  it('a new major leaves the lists alone and is reported', async () => {
    const out = await plan({ tags: tagsFor('library/traefik', 'v4.0.0') });
    expect(out.changed).toBe(false);
    expect(out.waiting).toEqual([
      { name: 'library/traefik', current: TRAEFIK_MIRROR.tag, newest: 'v4.0.0' },
    ]);
  });

  it('a new minor leaves the lists alone too: it waits for a CLI release, reported', async () => {
    const out = await plan({ tags: tagsFor('library/traefik', TRAEFIK_MINOR) });
    expect(out.changed).toBe(false);
    expect(mainSet(out).images.traefik).toBe(bundled.images.traefik);
    expect(out.waiting).toEqual([
      { name: 'library/traefik', current: TRAEFIK_MIRROR.tag, newest: TRAEFIK_MINOR },
    ]);
  });

  it('a patch and a minor upstream: the patch moves, the minor waits', async () => {
    const out = await plan({ tags: tagsFor('library/traefik', TRAEFIK_PATCH, TRAEFIK_MINOR) });
    expect(versionOf(mainSet(out).images.traefik)).toBe(TRAEFIK_PATCH);
    expect(out.waiting.map((w: { newest: string }) => w.newest)).toEqual([TRAEFIK_MINOR]);
  });

  /** Upstream with a Kubernetes patch: k3s, cluster-autoscaler and kubectl. */
  const kubernetesPatch = (extra: Record<string, string[]> = {}) => {
    const k3s = `v1.${MINOR}.99+k3s1`;
    const autoscaler = bump(versionOf(bundled.kubernetes.clusterAutoscaler), 2);
    const kubectl = bump(versionOf(bundled.kubernetes.kubectl), 2);
    const lists: Record<string, string[]> = {
      'autoscaling/cluster-autoscaler': [autoscaler],
      'alpine/k8s': [kubectl],
    };
    return {
      k3s,
      autoscaler,
      kubectl,
      over: {
        k3sChannels: async () => ({ stable: k3s }),
        tags: async (image: Image) => [
          image.tag as string,
          ...(lists[image.repo] ?? []),
          ...(extra[image.repo] ?? []),
        ],
      },
    };
  };

  it('a whole Kubernetes patch moves when every part of it is there', async () => {
    const { k3s, autoscaler, kubectl, over } = kubernetesPatch();
    const out = await plan(over);
    for (const kubernetes of [mainSet(out).kubernetes, out.channel.kubernetes]) {
      expect(kubernetes.k3s).toBe(k3s);
      expect(versionOf(kubernetes.clusterAutoscaler)).toBe(autoscaler);
      expect(versionOf(kubernetes.kubectl)).toBe(kubectl);
    }
    // System images are copied before the list names that k3s, and pulled by
    // tag, the way k3s asks for them.
    for (const image of K3S_SYSTEM_IMAGE_MIRRORS) {
      const name = image.repo.split('/').pop();
      expect(dsts(out)).toContain(`ghcr.io/hyperformant/${name}:${image.tag}`);
      expect(out.refs).toContain(`ghcr.io/hyperformant/${name}:${image.tag}`);
    }
  });

  it('a Kubernetes image takes the patch of its own minor, never the next minor', async () => {
    const { autoscaler, kubectl, over } = kubernetesPatch({
      'autoscaling/cluster-autoscaler': [`v1.${MINOR + 1}.2`],
      'alpine/k8s': [`1.${MINOR + 1}.0`],
    });
    const out = await plan(over);
    expect(versionOf(mainSet(out).kubernetes.clusterAutoscaler)).toBe(autoscaler);
    expect(versionOf(mainSet(out).kubernetes.kubectl)).toBe(kubectl);
  });

  it('a new Kubernetes minor waits for a CLI release, even when every part of it is there', async () => {
    const next = `v1.${MINOR + 1}.0+k3s1`;
    const out = await plan(
      {
        k3sChannels: async () => ({ stable: next }),
        tags: async (image: Image) =>
          ({
            'autoscaling/cluster-autoscaler': [`v1.${MINOR + 1}.2`],
            'alpine/k8s': [`1.${MINOR + 1}.0`],
          })[image.repo] ?? [image.tag as string],
      },
      drivers(MINOR + 1),
    );
    expect(mainSet(out).kubernetes).toEqual(bundled.kubernetes);
    expect(out.changed).toBe(false);
    expect(out.waiting).toEqual([{ name: 'k3s', current: K3S_VERSION, newest: next }]);
  });

  it.each([
    ['a driver is behind', [...drivers(), { repo: 'x/csi', tag: 'v2', minor: MINOR - 1 }], 'new'],
    [
      'k3s needs a system image we do not mirror',
      drivers(),
      `${IMAGES_TXT}\ndocker.io/rancher/mirrored-new:1.0.0`,
    ],
  ])('k3s stays when %s', async (_what, driverList, imagesTxt) => {
    const { k3s, over } = kubernetesPatch();
    const out = await plan(
      {
        ...over,
        k3sImages: async (version: string) =>
          version === k3s && imagesTxt !== 'new' ? imagesTxt : IMAGES_TXT,
      },
      driverList,
    );
    expect(mainSet(out).kubernetes.k3s).toBe(K3S_VERSION);
    expect(out.notes.join('\n')).toContain(k3s);
  });

  it('a CRD-only manifest never holds k3s, however far behind its repo is', async () => {
    // Each pin read from the script, its go.mod taken as a minor behind.
    const behind = driverPinsIn([CRD_APPLY]).map((pin) => ({ ...pin, minor: MINOR - 1 }));
    const { k3s, over } = kubernetesPatch();
    const out = await plan(over, [...drivers(), ...behind]);
    expect(mainSet(out).kubernetes.k3s).toBe(k3s);
  });

  it('nothing in the Kubernetes set moves when no k3s release is complete', async () => {
    const { over } = kubernetesPatch();
    const out = await plan(over, [...drivers(), { repo: 'x/csi', tag: 'v2', minor: MINOR - 1 }]);
    expect(mainSet(out).kubernetes).toEqual(bundled.kubernetes);
    expect(out.changed).toBe(false);
  });

  it("a newer stable leaves this minor's patch to its own channel", async () => {
    const stable = `v1.${MINOR + 1}.0+k3s1`;
    const patch = `v1.${MINOR}.99+k3s1`;
    const out = await plan({
      k3sChannels: async () => ({ stable, [`v1.${MINOR}`]: patch }),
    });
    expect(mainSet(out).kubernetes.k3s).toBe(patch);
    expect(out.changed).toBe(true);
    expect(out.waiting).toEqual([{ name: 'k3s', current: K3S_VERSION, newest: stable }]);
  });

  it('a k3s patch with nothing else new still copies its system images', async () => {
    const out = await plan({
      k3sChannels: async () => ({ stable: `v1.${MINOR}.99+k3s1` }),
    });
    for (const image of K3S_SYSTEM_IMAGE_MIRRORS) {
      expect(out.include).toContainEqual({
        src: `docker.io/${image.repo}:${image.tag}`,
        dst: `ghcr.io/hyperformant/${image.repo.split('/').pop()}:${image.tag}`,
        digest: image.digest,
        index: image.index,
      });
    }
  });

  it('a CLI that bundles newer than the lists moves them up to it', async () => {
    const stale = publishedWith((set) => {
      set.images.traefik = `ghcr.io/hyperformant/traefik:v3.0.0@${digest('c')}`;
    });
    const out = await plan({}, drivers(), stale);
    expect(mainSet(out).images.traefik).toBe(bundled.images.traefik);
    expect(out.channel.images.traefik).toBe(bundled.images.traefik);
    expect(out.changed).toBe(true);
    expect(dsts(out)).toContain(`ghcr.io/hyperformant/traefik:${CHANNEL_IMAGES.traefik.tag}`);
  });

  it('keeps a list that is a patch ahead of the bundled copy', async () => {
    const ahead = publishedWith((set) => {
      set.images.traefik = `ghcr.io/hyperformant/traefik:${TRAEFIK_PATCH}@${digest('c')}`;
    });
    const out = await plan({}, drivers(), ahead);
    expect(mainSet(out).images.traefik).toBe(ahead.channel.images.traefik);
    expect(out.changed).toBe(false);
  });

  it('puts a list that is off the bundled minor back on it, since no CLI built here takes it', async () => {
    const ahead = publishedWith((set) => {
      set.images.traefik = `ghcr.io/hyperformant/traefik:${TRAEFIK_MINOR}@${digest('c')}`;
      set.kubernetes.k3s = `v1.${MINOR + 1}.0+k3s1`;
    });
    const out = await plan({}, drivers(), ahead);
    expect(mainSet(out).images.traefik).toBe(bundled.images.traefik);
    expect(out.channel.kubernetes.k3s).toBe(K3S_VERSION);
    expect(out.changed).toBe(true);
    expect(dsts(out)).toContain(`ghcr.io/hyperformant/traefik:${CHANNEL_IMAGES.traefik.tag}`);
  });

  it.each([
    [
      'channel.json',
      (docs: Published) => (docs.channel.images.traefik = 'ghcr.io/evil/traefik:v9@sha256:x'),
    ],
    [
      'lines.json',
      (docs: Published) => {
        (docs.lines as { sets: ImageSet[] }).sets[0].images.traefik =
          'ghcr.io/evil/traefik:v9@sha256:x';
      },
    ],
  ])('a published %s that fails validation stops the job, loudly', async (_what, tamper) => {
    const docs = published();
    docs.lines.sets[0] = structuredClone(docs.lines.sets[0]);
    tamper(docs);
    await expect(plan({}, drivers(), docs)).rejects.toThrow(/images\.traefik/);
  });

  it.each([
    ['channel.json in another shape', { channel: { schema: 2, sets: [] }, lines: null }],
    ['lines.json in another shape', { ...published(), lines: { schema: 1, sets: [] } }],
  ])('%s stops the job', async (_what, docs) => {
    await expect(plan({}, drivers(), docs as unknown as Published)).rejects.toThrow(
      /is not the shape/,
    );
  });

  it.each([
    ['a short digest', { digest: 'sha256:abc', index: digest('b') }],
    ['text in the digest', { digest: `sha256:${'a'.repeat(63)}\nx`, index: digest('b') }],
  ])('%s from upstream fails the validator before it can reach a list', async (_what, answer) => {
    await expect(
      plan({ tags: tagsFor('library/traefik', TRAEFIK_PATCH), manifest: async () => answer }),
    ).rejects.toThrow(/images\.traefik/);
  });

  it('an upstream that answers with no amd64 stops the job, naming the image', async () => {
    await expect(
      plan({
        tags: tagsFor('library/traefik', TRAEFIK_PATCH),
        manifest: async () => {
          throw new Error(`no linux/amd64 in library/traefik:${TRAEFIK_PATCH}`);
        },
      }),
    ).rejects.toThrow(`library/traefik:${TRAEFIK_PATCH}`);
  });

  it('asks upstream once per question, however many sets ask it', async () => {
    const tags = vi.fn(tagsFor('library/traefik', TRAEFIK_PATCH));
    const v056 = { ...MAIN, name: 'v0.56.0' };
    await planChannel({
      published: published(),
      releases: { ...releases, current: [v056, { ...v056, name: 'v0.56.1' }] },
      upstream: upstream({ tags }),
      drivers: drivers(),
    });
    const traefikAsks = tags.mock.calls.filter(([image]) => image.repo === 'library/traefik');
    expect(traefikAsks).toHaveLength(1);
  });
});

/**
 * A git repository holding one release tag that reads channel.json, as the
 * publish job's checkout does: `write` reads the tags itself.
 */
function repoWithLegacyTag() {
  const dir = createTempDir('vc-channel-tags-');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: dir,
      stdio: 'ignore',
      env: gitScrubbedEnv(),
    });
  git('init', '-q');
  mkdirSync(join(dir, 'src/lib'), { recursive: true });
  for (const file of ['src/lib/version-channel.js', 'src/lib/images.js']) {
    writeFileSync(join(dir, file), readFileSync(join(V0552, file), 'utf8'));
  }
  git('add', '.');
  git('commit', '-qm', 'v0.55.2');
  git('tag', 'v0.55.2');
  return dir;
}

describe('the write command, the last check before a publish', () => {
  const repo = repoWithLegacyTag();
  const legacy = parseRelease(readFileSync(join(V0552, 'src/lib/images.js'), 'utf8'), 'v0.55.2');
  const good = () => ({
    channel: { schema: 1, ...setOf(legacy) },
    lines: { schema: CHANNEL_SCHEMA, sets: [bundled] },
  });
  const out = createTempDir('vc-channel-write-');
  const write = (docs: { channel: unknown; lines: unknown } | { raw: string }) =>
    spawnSync('node', [SCRIPT, 'write', out], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        HOME: repo,
        CHANNEL: 'raw' in docs ? docs.raw : JSON.stringify(docs.channel),
        LINES: 'raw' in docs ? docs.raw : JSON.stringify(docs.lines),
      },
    });
  const files = () =>
    ['channel.json', 'lines.json'].map((f) => readFileSync(join(out, f), 'utf8')).join('');

  it('writes both lists, each taken whole by the CLIs it serves, stable across runs', () => {
    const run = write(good());
    expect(run.status, run.stderr).toBe(0);
    const channel = JSON.parse(readFileSync(join(out, 'channel.json'), 'utf8'));
    const lines = JSON.parse(readFileSync(join(out, 'lines.json'), 'utf8'));
    expect(channel).toEqual(good().channel);
    expect(parseChannelFile(lines, bundled)).toEqual(bundled);
    expect(readFileSync(join(out, 'lines.json'), 'utf8').endsWith('}\n')).toBe(true);
    const before = files();
    write(good());
    expect(files()).toBe(before);
  });

  const offMinor = () => {
    const docs = structuredClone(good());
    docs.lines.sets[0].images.traefik = `ghcr.io/hyperformant/traefik:${TRAEFIK_MINOR}@${digest('c')}`;
    return docs;
  };
  const legacyOffMinor = () => {
    const docs = structuredClone(good());
    docs.channel.images.traefik = `ghcr.io/hyperformant/traefik:${TRAEFIK_MINOR}@${digest('c')}`;
    return docs;
  };

  it.each([
    ['not JSON', { raw: 'nonsense' }],
    [
      'a foreign ref',
      {
        ...good(),
        lines: { schema: CHANNEL_SCHEMA, sets: [{ ...bundled, images: { traefik: 'evil' } }] },
      },
    ],
    ['lines.json with no set main takes whole', offMinor()],
    ['channel.json off the lines v0.55.2 bundles', legacyOffMinor()],
  ])('refuses %s and leaves both files alone', (_what, docs) => {
    write(good());
    const before = files();
    const run = write(docs);
    expect(run.status).not.toBe(0);
    expect(files()).toBe(before);
  });

  it('names the list and the release it fails, and nothing from the file', () => {
    expect(write(offMinor()).stderr).toContain(
      'lines.json for main: it lists no versions for this CLI yet',
    );
    const run = write(legacyOffMinor());
    expect(run.stderr).toContain('channel.json for v0.55.2: it lists no versions for this CLI yet');
    expect(run.stderr).not.toContain(TRAEFIK_MINOR);
  });

  it('refuses to write with no release tag to check against', () => {
    const bare = createTempDir('vc-channel-notags-');
    execFileSync('git', ['init', '-q'], { cwd: bare, env: gitScrubbedEnv() });
    write(good());
    const before = files();
    const run = spawnSync('node', [SCRIPT, 'write', out], {
      cwd: bare,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        HOME: bare,
        CHANNEL: JSON.stringify(good().channel),
        LINES: JSON.stringify(good().lines),
      },
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('no release tag reads channel.json');
    expect(files()).toBe(before);
  });
});
