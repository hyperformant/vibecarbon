#!/usr/bin/env node
/**
 * The planning step of .github/workflows/version-channel.yml: read what is
 * published, read upstream, and say what the next lists are and what has to be
 * copied into ghcr first. It writes nothing outside its own output, and
 * publishes nothing: the workflow mirrors, smoke-tests and only then publishes.
 *
 * WHAT MOVES: patches only, on every line a release bundles. An installed CLI
 * takes a channel version only on the major and minor it bundles
 * (src/lib/version-channel.js), so a list on one minor would hold back that
 * key's patches from every CLI on another. The job therefore publishes:
 *
 *   lines.json    one set per line set (every key's major.minor) that a
 *                 release reading lines.json bundles, plus main's: every key
 *                 at its newest patch on that line. A CLI takes its own set.
 *   channel.json  what releases up to v0.55.2 read, in the shape they accept
 *                 exactly (schema 1, one set): the set of the newest release
 *                 whose reader fetches channel.json, on its lines for good.
 *
 * The lines come from the release tags, never a hand-kept list (readReleases).
 * Nothing from an old tag runs: its src/lib/images.js is read as text and
 * held to the reader's grammar. A line stays as long as a release bundles it,
 * which is for good: when upstream stops patching one it just stops moving,
 * and dropping it would send its CLIs back to an older bundled copy.
 *
 * A new minor or major stays out and is reported, so the job can open one
 * issue: moving one is an edit of src/lib/images.js and a CLI release, because
 * that release is what tests the templates with it. Only main's set reports
 * one: an older line always has a newer minor upstream.
 *
 * Kubernetes moves as a set, on its minor. The candidates are k3s `stable`
 * when it is on the set's minor, else that minor's own channel, then the
 * current release, and the first complete one wins. Complete means: every CCM
 * and CSI driver the cloud-init scripts install was built against that minor
 * or newer, and the registries.yaml of every release on the set already
 * rewrites every system image the k3s release names. If none is complete, the
 * set stays. cluster-autoscaler and alpine/k8s take their newest patch with
 * it. The per-minor channels are what the k3s project publishes for "latest of
 * this minor", which its docs do not promise is `stable`, so the smoke test is
 * what stands behind a patch taken that way.
 *
 * "Built against" is read from the driver's go.mod at the tag cloud-init
 * installs, on main. No driver publishes a machine-readable support table, and
 * a cluster minor newer than the client libraries a driver links is the case
 * its own release notes warn about. Main's drivers are never older than an
 * older line's, so the check holds for every set.
 *
 * Upstream's answers are text from the network. A tag only counts if it has
 * the exact shape of the current one (newerTags), a digest is computed from the
 * bytes rather than read from a header, and both lists are run through the
 * CLI's own validator before they leave this script, then once more before
 * they are written (`write`), and refused unless every release they serve takes
 * its set whole. A list on the channel branch that fails validation stops the
 * job: only this job writes that branch, so it means someone else did.
 *
 * Usage:
 *   node scripts/version-channel.mjs plan <published dir>
 *   CHANNEL='{...}' LINES='{...}' node scripts/version-channel.mjs write <dir>
 *
 * VC_CHANNEL_DRY_RUN=<fixture.json> makes `plan` answer every upstream lookup
 * from that file instead of the network (dryRunUpstream), for a local run.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CHANNEL_IMAGES,
  CHANNEL_KUBERNETES_IMAGES,
  DOCKERHUB_UPSTREAM_REGISTRY,
  K3S_SYSTEM_IMAGE_MIRRORS,
  K3S_VERSION,
  K8S_UPSTREAM_REGISTRY,
  k8sMirrorRef,
  k8sMirrorTagRef,
  upstreamRef,
} from '../src/lib/images.js';
import {
  CHANNEL_MAX_CHARS,
  CHANNEL_SCHEMA,
  CHANNEL_URL,
  channelStep,
  compareVersions,
  lineOf,
  parseChannelFile,
  setsOnLines,
  versionOf,
} from '../src/lib/version-channel.js';
import { fetchIndex, listTags, newerTags } from './mirror-drift.mjs';

/**
 * In k3s-images.txt and never pulled here: `--disable traefik`, `--disable
 * servicelb`, `--disable gateway-api-crd`. If a release grows a new chart that
 * needs klipper-helm, the k3s smoke test sees its pod stuck.
 */
const K3S_DISABLED_IMAGES = new Set([
  'rancher/klipper-helm',
  'rancher/klipper-lb',
  'rancher/mirrored-library-traefik',
]);

const K3S_RELEASE = /^v\d+\.\d+\.\d+\+k3s\d+$/;

/** The modules a Kubernetes minor is read from: they version with Kubernetes. */
const K8S_MODULE =
  /\bk8s\.io\/(?:api|apimachinery|client-go|cloud-provider|component-base|mount-utils|kubernetes)\s+v[01]\.(\d+)\.\d+/g;

/**
 * A manifest URL in a `kubectl apply -f` of a cloud-init script, or in the
 * `csi_fetch_mirrored` that downloads a CSI driver's manifest to apply it
 * (carbon/cloud-init/k3s/_csi-image-mirror.sh): its repo, its tag, and the
 * path after the tag.
 */
const DRIVER_URL =
  /(?:kubectl apply -f|csi_fetch_mirrored) https:\/\/(?:raw\.githubusercontent\.com|github\.com)\/([\w.-]+\/[\w.-]+)\/(?:releases\/download\/)?(v\d[\d.]*)\/(\S*)/g;

/**
 * The path of a CRD-only manifest in a kubernetes-csi repo. Those CRDs follow
 * a CSI sidecar's version, not a Kubernetes minor, and run no code built
 * against one, so they never hold k3s.
 */
const CRD_ONLY_PATH = /^client\/config\/crd\//;

/**
 * The header line of a committed CSI render (a driver that ships only a Helm
 * chart, carbon/cloud-init/k3s/_<provider>-csi.yaml): the driver's repo and
 * the tag it was rendered at. The master carries that file and installs it
 * from disk, so no URL in a script names the driver.
 */
const RENDERED_DRIVER = /^# Rendered from https:\/\/github\.com\/([\w.-]+\/[\w.-]+) (v\d[\d.]*)$/gm;

const major = (version) => Number(version.replace(/^v/, '').split('.')[0]);
const minor = (version) => Number(version.replace(/^v/, '').split('.')[1]);

/**
 * The next tag of one image: its newest patch. A newer minor or major is
 * named, for the issue, and never taken.
 * @param {string} current
 * @param {string[]} tags
 * @returns {{ next: string | null, minor: string | null, major: string | null }}
 */
export function pickImage(current, tags) {
  const newer = newerTags(current, tags);
  const sameMajor = newer.filter((tag) => major(tag) === major(current));
  const patch = sameMajor.filter((tag) => channelStep(tag, current) === 'take');
  const otherMinor = sameMajor.filter((tag) => channelStep(tag, current) === 'ahead');
  const otherMajor = newer.filter((tag) => major(tag) !== major(current));
  return {
    next: patch.at(-1) ?? null,
    minor: otherMinor.at(-1) ?? null,
    major: otherMajor.at(-1) ?? null,
  };
}

/**
 * The Kubernetes minor a driver was built against.
 * @param {string} goMod
 * @returns {number}
 */
export function k8sMinorOfGoMod(goMod) {
  const minors = [...goMod.matchAll(K8S_MODULE)].map((m) => Number(m[1]));
  if (minors.length === 0) throw new Error('no Kubernetes module in go.mod');
  return Math.max(...minors);
}

/**
 * Every driver the cloud-init scripts install, at the tag they install. Read
 * from the scripts and the committed renders beside them (RENDERED_DRIVER),
 * so a bump or a new driver cannot miss this check. A CRD-only manifest is
 * no driver (CRD_ONLY_PATH).
 * @param {string[]} scripts
 * @returns {Array<{ repo: string, tag: string }>}
 */
export function driverPinsIn(scripts) {
  const pins = scripts.flatMap((text) => [
    ...[...text.matchAll(DRIVER_URL)]
      .filter((m) => !CRD_ONLY_PATH.test(m[3]))
      .map((m) => ({ repo: m[1], tag: m[2] })),
    ...[...text.matchAll(RENDERED_DRIVER)].map((m) => ({ repo: m[1], tag: m[2] })),
  ]);
  return [...new Map(pins.map((pin) => [`${pin.repo}@${pin.tag}`, pin])).values()];
}

/**
 * @param {string} text - a release's k3s-images.txt
 * @returns {Array<{ repo: string, tag: string }>}
 */
export function parseK3sImages(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const name = line.replace(/^docker\.io\//, '');
      const at = name.lastIndexOf(':');
      return { repo: name.slice(0, at), tag: name.slice(at + 1) };
    });
}

/**
 * Why this k3s release's system images cannot run here, or null. With
 * `--system-default-registry` a node reaches only what registries.yaml rewrites,
 * so a new one would never pull, and a missing one means the table is stale.
 * @param {Array<{ repo: string }>} images
 * @param {Array<{ repo: string }>} [table] - the release's registries.yaml table, main's by default
 * @returns {string | null}
 */
export function systemImagesProblem(images, table = K3S_SYSTEM_IMAGE_MIRRORS) {
  const used = images.map((i) => i.repo).filter((repo) => !K3S_DISABLED_IMAGES.has(repo));
  const known = table.map((i) => i.repo);
  const unknown = used.filter((repo) => !known.includes(repo));
  const missing = known.filter((repo) => !used.includes(repo));
  if (unknown.length > 0) return `it needs ${unknown.join(', ')}, which nothing mirrors`;
  if (missing.length > 0) return `it no longer lists ${missing.join(', ')}`;
  return null;
}

/** A k3s release on `current`'s major and minor. */
const onMinorOf = (current) => (version) =>
  typeof version === 'string' &&
  K3S_RELEASE.test(version) &&
  major(version) === major(current) &&
  minor(version) === minor(current);

/**
 * Releases to try, best first, all on the current minor. The current one is
 * always last: a set whose k3s does not move can still take a
 * cluster-autoscaler or kubectl patch.
 * @param {string} current
 * @param {Record<string, string | null>} channels - channel name to its release
 * @returns {string[]}
 */
export function k3sCandidates(current, channels) {
  const sameMinor = onMinorOf(current);
  // On stable's own minor, never run ahead of stable.
  const best = sameMinor(channels.stable)
    ? channels.stable
    : channels[`v${major(current)}.${minor(current)}`];
  const usable = sameMinor(best) && compareVersions(best, current) >= 0;
  return [...new Set([...(usable ? [best] : []), current])];
}

/**
 * A k3s `stable` on a newer minor or major than `current`, or null: what the
 * issue names, for a CLI release to move.
 * @param {string} current
 * @param {Record<string, string | null>} channels
 * @returns {string | null}
 */
export function k3sAhead(current, channels) {
  const { stable } = channels;
  if (typeof stable !== 'string' || !K3S_RELEASE.test(stable)) return null;
  return channelStep(stable, current) === 'ahead' ? stable : null;
}

/**
 * The newest complete k3s release on the current minor, or null. `tables` are
 * the registries.yaml tables of the releases the set serves: each must rewrite
 * every system image the k3s release names.
 * @returns {Promise<{ k3s: string | null, system?: Array<{repo: string, tag: string}>, notes: string[] }>}
 */
async function pickKubernetesSet({ current, channels, upstream, drivers, tables }) {
  const notes = [];
  for (const k3s of k3sCandidates(current, channels)) {
    const m = minor(k3s);
    const behind = drivers.filter((driver) => driver.minor < m).map((d) => `${d.repo} ${d.tag}`);
    const system = parseK3sImages(await upstream.k3sImages(k3s));
    const problem =
      (behind.length > 0 && `${behind.join(', ')} not built for this minor`) ||
      tables.map((table) => systemImagesProblem(system, table)).find(Boolean);
    if (!problem) return { k3s, system, notes };
    notes.push(`k3s ${k3s} left out: ${problem}`);
  }
  return { k3s: null, notes };
}

/**
 * @typedef {import('../src/lib/images.js').MirroredImage} MirroredImage
 * @typedef {import('../src/lib/images.js').ImageSet} ImageSet
 * @typedef {object} Release - the versions one CLI bundles, as the job plans them
 * @property {string} name - its tag, or "main"
 * @property {Record<string, MirroredImage>} images
 * @property {string} k3s
 * @property {Record<string, MirroredImage>} kubernetes - the set's images beside k3s
 * @property {MirroredImage[]} system - the k3s system images its registries.yaml rewrites
 */

/** What main bundles: the next release, and what a build of main runs. */
export const MAIN = Object.freeze({
  name: 'main',
  images: CHANNEL_IMAGES,
  k3s: K3S_VERSION,
  kubernetes: CHANNEL_KUBERNETES_IMAGES,
  system: K3S_SYSTEM_IMAGE_MIRRORS,
});

/** The schema of channel.json, which releases up to v0.55.2 read. */
const LEGACY_SCHEMA = 1;

/**
 * A release's bundled set, as that CLI's own bundledImageSet() has it.
 * @param {Release} release
 * @returns {ImageSet}
 */
export function setOf(release) {
  const refs = (table) =>
    Object.fromEntries(Object.entries(table).map(([key, image]) => [key, k8sMirrorRef(image)]));
  return {
    images: refs(release.images),
    kubernetes: { k3s: release.k3s, ...refs(release.kubernetes) },
  };
}

// ---------------------------------------------------------------------------
// The releases, from the tags. Old code is read as text and never run.
// ---------------------------------------------------------------------------

const READER = 'src/lib/version-channel.js';
const IMAGES = 'src/lib/images.js';
/** What releases up to v0.55.2 fetch, frozen in their code. */
const LEGACY_URL = 'https://raw.githubusercontent.com/hyperformant/vibecarbon/channel/channel.json';
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
const NAME = '[A-Z][A-Z0-9_]*';
const IMAGE_TAG = /^v?\d{1,9}(?:\.\d{1,9}){1,3}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const REPO = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const UPSTREAMS = new Set([K8S_UPSTREAM_REGISTRY, DOCKERHUB_UPSTREAM_REGISTRY]);

/** `export const NAME = '...';`, the value on the same line or the next. */
const stringConst = (text, name) =>
  text.match(new RegExp(`^export const ${name} =\\s*'([^'\\n]*)';$`, 'm'))?.[1];

/** `key: '...',` or `key: NAME,` in an object literal's body, as its string. */
function field(text, body, key) {
  const m = body.match(new RegExp(`^ *${key}:\\s*(?:'([^'\\n]*)'|(${NAME})),$`, 'm'));
  return m ? (m[1] ?? stringConst(text, m[2])) : undefined;
}

/** An object literal's body as a MirroredImage, each field held to its grammar. */
function imageIn(text, body, where) {
  const image = Object.fromEntries(
    ['upstream', 'repo', 'tag', 'digest', 'index']
      .map((key) => [key, field(text, body, key)])
      .filter(([, value]) => value !== undefined),
  );
  const ok =
    UPSTREAMS.has(image.upstream ?? K8S_UPSTREAM_REGISTRY) &&
    REPO.test(image.repo ?? '') &&
    IMAGE_TAG.test(image.tag ?? '') &&
    DIGEST.test(image.digest ?? '') &&
    (image.index === undefined || DIGEST.test(image.index));
  if (!ok) throw new Error(`${where} is not an image the job can read`);
  return /** @type {MirroredImage} */ (image);
}

/** `export const TABLE = Object.freeze({ key: NAME, ... });`, each NAME's object as an image. */
function tableIn(text, table, where) {
  const body = text.match(
    new RegExp(`^export const ${table} = Object\\.freeze\\(\\{\\n([^}]*)\\n\\}\\);$`, 'm'),
  )?.[1];
  const rows = [...(body ?? '').matchAll(new RegExp(`^ {2}(\\w+): (${NAME}),$`, 'gm'))];
  if (!body || rows.length !== body.split('\n').length) {
    throw new Error(`${where}: no ${table} table the job can read`);
  }
  return Object.fromEntries(
    rows.map(([, key, name]) => {
      const object = text.match(new RegExp(`^export const ${name} = \\{\\n([^}]*)\\n\\};$`, 'm'));
      return [key, imageIn(text, object?.[1] ?? '', `${where}: ${table}.${key}`)];
    }),
  );
}

/**
 * A release's bundled versions, read from the text of its src/lib/images.js:
 * the two channel tables, K3S_VERSION and K3S_SYSTEM_IMAGE_MIRRORS. Each value
 * is held to the reader's grammar, and a key main also has must name main's
 * package. Anything else fails the job, naming the release.
 * @param {string} text
 * @param {string} name - the tag
 * @returns {Release}
 */
export function parseRelease(text, name) {
  const images = tableIn(text, 'CHANNEL_IMAGES', name);
  const kubernetes = tableIn(text, 'CHANNEL_KUBERNETES_IMAGES', name);
  const k3s = stringConst(text, 'K3S_VERSION');
  if (!K3S_RELEASE.test(k3s ?? '')) throw new Error(`${name}: no K3S_VERSION the job can read`);
  const system = text.match(/^export const K3S_SYSTEM_IMAGE_MIRRORS = \[\n([\s\S]*?)\n\];$/m)?.[1];
  const rows = [...(system ?? '').matchAll(/^ {2}\{\n([^}]*)\n {2}\},$/gm)];
  if (rows.length === 0) throw new Error(`${name}: no K3S_SYSTEM_IMAGE_MIRRORS the job can read`);
  for (const [group, table] of [
    ['images', images],
    ['kubernetes', kubernetes],
  ]) {
    for (const [key, image] of Object.entries(table)) {
      const mine = MAIN[group][key];
      if (mine && (mine.repo !== image.repo || mine.upstream !== image.upstream)) {
        throw new Error(`${name}: ${group}.${key} is not ${mine.repo}`);
      }
    }
  }
  return {
    name,
    images,
    k3s: /** @type {string} */ (k3s),
    kubernetes,
    system: rows.map(([, body], i) =>
      imageIn(text, body, `${name}: K3S_SYSTEM_IMAGE_MIRRORS[${i}]`),
    ),
  };
}

const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** This checkout's tags and their files. ls-tree reads a tree, so a blobless clone fetches nothing for it. */
const localTags = {
  tags: () => git('tag', '--list', 'v*').split('\n'),
  has: (tag, path) => git('ls-tree', '--name-only', tag, '--', path).trim() === path,
  show: (tag, path) => git('show', `${tag}:${path}`),
};

/**
 * The releases the channel serves, from the release tags: the newest that
 * reads channel.json, and every one that reads lines.json, oldest first. A tag
 * reads the channel when it has src/lib/version-channel.js, and the
 * CHANNEL_URL literal in it says which file.
 * @param {{ tags: () => string[], has: (tag: string, path: string) => boolean,
 *   show: (tag: string, path: string) => string }} [git]
 * @returns {{ tip: Release, legacy: Release, current: Release[] }}
 */
export function readReleases({ tags, has, show } = localTags) {
  const legacy = [];
  const current = [];
  const releaseTags = tags()
    .filter((tag) => RELEASE_TAG.test(tag))
    .sort(compareVersions);
  for (const tag of releaseTags) {
    if (!has(tag, READER)) continue;
    const url = show(tag, READER).match(/^export const CHANNEL_URL =\s*'([^'\n]*)';$/m)?.[1];
    if (url === LEGACY_URL) legacy.push(tag);
    else if (url === CHANNEL_URL) current.push(tag);
    else throw new Error(`${tag}: ${READER} fetches neither channel.json nor lines.json`);
  }
  if (legacy.length === 0) {
    throw new Error('no release tag reads channel.json: the checkout needs its tags');
  }
  const release = (tag) => parseRelease(show(tag, IMAGES), tag);
  return {
    tip: MAIN,
    legacy: release(/** @type {string} */ (legacy.at(-1))),
    current: current.map(release),
  };
}

/** The lines a set is on, keys included: releases on the same lines share a set. */
const lineId = (set) =>
  ['images', 'kubernetes']
    .flatMap((group) =>
      Object.entries(set[group]).map(([key, v]) => `${group}.${key}@${lineOf(versionOf(v))}`),
    )
    .sort()
    .join(' ');

const keysOf = (value) => Object.keys(value).sort().join(' ');

/**
 * The published sets, each document's top shape checked: channel.json's one
 * and lines.json's (absent before the first publish of it).
 * @param {{ channel: any, lines: any }} published
 * @returns {unknown[]}
 */
function publishedSets({ channel, lines }) {
  const { schema, ...set } = channel ?? {};
  if (schema !== LEGACY_SCHEMA || keysOf(set) !== 'images kubernetes') {
    throw new Error('channel.json is not the shape a released CLI reads');
  }
  if (lines === null) return [set];
  if (lines?.schema !== CHANNEL_SCHEMA || keysOf(lines) !== 'schema sets') {
    throw new Error('lines.json is not the shape a CLI reads');
  }
  if (!Array.isArray(lines.sets)) throw new Error('lines.json holds no list of sets');
  return [set, ...lines.sets];
}

/**
 * Every release the two lists serve takes its set whole: each release that
 * reads lines.json, and main, finds exactly one set on its lines, at or above
 * what it bundles; channel.json is exactly what the newest release reading it
 * takes; neither is past the size a CLI reads.
 * @param {{ channel: any, lines: any }} docs
 * @param {{ tip?: Release, legacy: Release, current: Release[] }} releases
 */
export function assertPublishable({ channel, lines }, { tip = MAIN, legacy, current }) {
  for (const [name, doc] of [
    ['channel.json', channel],
    ['lines.json', lines],
  ]) {
    if (`${JSON.stringify(doc, null, 2)}\n`.length > CHANNEL_MAX_CHARS) {
      throw new Error(`${name} is past the ${CHANNEL_MAX_CHARS} characters a CLI reads`);
    }
  }
  const takes = (release, file, name) => {
    try {
      parseChannelFile(file, setOf(release));
    } catch (err) {
      throw new Error(`${name} for ${release.name}: ${err.message}`);
    }
  };
  for (const release of [tip, ...current]) takes(release, lines, 'lines.json');
  const { schema, ...set } = channel;
  if (schema !== LEGACY_SCHEMA) throw new Error('channel.json is not schema 1');
  // One set in lines.json's shape is the rule v0.55.2 applies to channel.json,
  // and a set it takes whole: every entry on its minor, at or above its patch.
  takes(legacy, { schema: CHANNEL_SCHEMA, sets: [set] }, 'channel.json');
}

/** The shape scripts/mirror-matrix.mjs writes, which mirror-images.yml takes. */
const mirrorEntry = (image) => ({
  src: upstreamRef(image),
  dst: k8sMirrorTagRef(image),
  digest: image.digest,
  index: image.index ?? '',
});

/** Upstream, asked once per question however many sets ask it. */
function asked(upstream) {
  const memo = new Map();
  const once = (key, ask) => {
    if (!memo.has(key)) memo.set(key, ask());
    return memo.get(key);
  };
  return {
    tags: (image) => once(`tags ${upstreamRef({ ...image, tag: '' })}`, () => upstream.tags(image)),
    manifest: (image, tag) =>
      once(`manifest ${upstreamRef({ ...image, tag })}`, () => upstream.manifest(image, tag)),
    k3sImages: (version) => once(`k3s ${version}`, () => upstream.k3sImages(version)),
  };
}

/**
 * One set: every key at the newest patch on the lines of `releases` (all on
 * the same lines). Each key starts from the newest of their bundled refs and
 * the published entries on that line, so it is never below any of their
 * floors, and a list from before a release moved a line goes onto it.
 *
 * @returns {Promise<{ set: ImageSet, images: MirroredImage[], system: Array<{repo: string, tag: string}>,
 *   systemImages: () => Promise<MirroredImage[]>, waiting: object[], notes: string[] }>}
 */
async function planSet({ releases, published, upstream, channels, drivers, reportsWaiting }) {
  const [first] = releases;
  const listed = setsOnLines(published, setOf(first));
  const waiting = [];
  /** Every image a ref of this set can name, with its pinned index where one is known. */
  const known = new Map(
    releases.flatMap((r) =>
      [...Object.values(r.images), ...Object.values(r.kubernetes)].map((i) => [k8sMirrorRef(i), i]),
    ),
  );
  /** Published first, so an equal version keeps the ref already out there. */
  const seed = (group, key) =>
    [...listed.map((set) => set[group][key]), ...releases.map((r) => setOf(r)[group][key])].reduce(
      (a, b) => (compareVersions(versionOf(b), versionOf(a)) > 0 ? b : a),
    );
  const moved = async (image, tag) => {
    const next = { ...image, tag, ...(await upstream.manifest(image, tag)) };
    known.set(k8sMirrorRef(next), next);
    return k8sMirrorRef(next);
  };
  /** A published ref: its digest is in it, its index is not. */
  const mirrorOf = (image, ref) =>
    known.get(ref) ?? {
      ...(image.upstream && { upstream: image.upstream }),
      repo: image.repo,
      tag: versionOf(ref),
      digest: ref.slice(ref.indexOf('@') + 1),
    };

  const images = {};
  for (const [key, image] of Object.entries(first.images)) {
    const current = seed('images', key);
    const pick = pickImage(versionOf(current), await upstream.tags(image));
    for (const newest of reportsWaiting ? [pick.minor, pick.major].filter(Boolean) : []) {
      waiting.push({ name: image.repo, current: versionOf(current), newest });
    }
    images[key] = pick.next ? await moved(image, pick.next) : current;
  }

  const k3s = seed('kubernetes', 'k3s');
  const newerK3s = reportsWaiting && k3sAhead(k3s, channels);
  if (newerK3s) waiting.push({ name: 'k3s', current: k3s, newest: newerK3s });
  const picked = await pickKubernetesSet({
    current: k3s,
    channels,
    upstream,
    drivers,
    tables: releases.map((r) => r.system),
  });
  const kubernetes = { k3s: picked.k3s ?? k3s };
  for (const [key, image] of Object.entries(first.kubernetes)) {
    const current = seed('kubernetes', key);
    // The set moves together: no complete k3s, no patch for the rest of it.
    const tag = picked.k3s ? pickImage(versionOf(current), await upstream.tags(image)).next : null;
    kubernetes[key] = tag ? await moved(image, tag) : current;
  }

  // A node names these by tag, through registries.yaml, so they are copied
  // before the list names the k3s that asks for them.
  const tables = releases.flatMap((r) => r.system);
  const system = (
    picked.system ?? (releases.find((r) => r.k3s === kubernetes.k3s) ?? first).system
  ).filter(({ repo }) => !K3S_DISABLED_IMAGES.has(repo));
  /** Pinned where a release pins that tag, else read from upstream like a moved image. */
  const systemImages = () =>
    Promise.all(
      system.map(async ({ repo, tag }) => {
        const pinned = tables.find((i) => i.repo === repo && i.tag === tag);
        if (pinned) return pinned;
        const image = /** @type {MirroredImage} */ (tables.find((i) => i.repo === repo));
        return { ...image, tag, ...(await upstream.manifest(image, tag)) };
      }),
    );

  return {
    set: { images, kubernetes },
    images: [
      ...Object.entries(images).map(([key, ref]) => mirrorOf(first.images[key], ref)),
      ...Object.entries(first.kubernetes).map(([key, image]) => mirrorOf(image, kubernetes[key])),
    ],
    system: system.map(({ repo, tag }) => ({ repo, tag })),
    systemImages,
    waiting,
    notes: picked.notes,
  };
}

/**
 * The next lists.
 *
 * @param {object} o
 * @param {{ channel: unknown, lines: unknown }} o.published - the two files as they stand (lines null before its first publish)
 * @param {{ tip?: Release, legacy: Release, current: Release[] }} o.releases - readReleases()
 * @param {object} o.upstream - tags, manifest, k3sChannels, k3sImages
 * @param {Array<{ repo: string, tag: string, minor: number }>} o.drivers
 * @returns {Promise<{ channel: object, lines: object, tip: ImageSet, changed: boolean,
 *   include: object[], refs: string[], waiting: Array<{ name: string, current: string, newest: string }>,
 *   notes: string[] }>}
 */
export async function planChannel({ published, releases, upstream, drivers }) {
  const { tip = MAIN, legacy, current } = releases;
  // A failure here is a list only this job should have written.
  const sets = publishedSets(published);
  // Only to skip copying a k3s's system images again: pull-check proves every ref.
  const served = new Set(
    sets.flatMap((set) => Object.values(set ?? {}).flatMap((group) => Object.values(group ?? {}))),
  );
  const ask = asked(upstream);
  const channels = await upstream.k3sChannels();

  /** The releases on each line set, main first: its set is the one that reports. */
  const byLines = new Map();
  for (const release of [tip, ...current, legacy]) {
    const id = lineId(setOf(release));
    byLines.set(id, [...(byLines.get(id) ?? []), release]);
  }
  const planned = new Map();
  for (const [id, onLines] of byLines) {
    planned.set(
      id,
      await planSet({
        releases: onLines,
        published: sets,
        upstream: ask,
        channels,
        drivers,
        reportsWaiting: onLines.includes(tip),
      }),
    );
  }
  const setFor = (release) => planned.get(lineId(setOf(release)));
  const outs = [...planned.values()];

  const lines = {
    schema: CHANNEL_SCHEMA,
    sets: [...new Set([tip, ...current].map((r) => lineId(setOf(r))))]
      .sort()
      .map((id) => planned.get(id).set),
  };
  const channel = { schema: LEGACY_SCHEMA, ...setFor(legacy).set };
  assertPublishable({ channel, lines }, { tip, legacy, current });

  // Every ref either list serves is copied before it is published (a copy
  // already in ghcr costs one inspect), and so are the system images of a k3s
  // neither list served before. First entry per tag wins: one tag, one image.
  const include = new Map();
  for (const out of outs) {
    const fresh = served.has(out.set.kubernetes.k3s) ? [] : await out.systemImages();
    for (const image of [...out.images, ...fresh]) {
      const entry = mirrorEntry(image);
      if (!include.has(entry.dst)) include.set(entry.dst, entry);
    }
  }
  const refs = outs.flatMap((out) => [
    ...out.images.map(k8sMirrorRef),
    ...out.system.map((image) => k8sMirrorTagRef(image)),
  ]);
  return {
    channel,
    lines,
    tip: setFor(tip).set,
    changed:
      JSON.stringify(channel) !== JSON.stringify(published.channel) ||
      JSON.stringify(lines) !== JSON.stringify(published.lines),
    include: [...include.values()],
    refs: [...new Set(refs)],
    waiting: outs.flatMap((out) => out.waiting),
    notes: [...new Set(outs.flatMap((out) => out.notes))],
  };
}

/**
 * The tag's linux/amd64 child, by the same select the mirror job runs: platform
 * only, so an attestation entry (architecture "unknown") never matches.
 * @param {string} name
 * @param {Uint8Array} bytes
 * @returns {{ digest: string, index: string }}
 */
export function amd64Child(name, bytes) {
  const manifests = JSON.parse(Buffer.from(bytes).toString('utf8')).manifests ?? [];
  const child = manifests.find(
    (m) => m.platform?.os === 'linux' && m.platform?.architecture === 'amd64',
  );
  if (!child) throw new Error(`no linux/amd64 in ${name}`);
  return {
    digest: child.digest,
    index: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  };
}

/** The real upstreams. */
const liveUpstream = {
  tags(image) {
    return listTags(upstreamRef(image).split('/')[0], image.repo);
  },
  async manifest(image, tag) {
    const ref = upstreamRef({ ...image, tag });
    return amd64Child(ref, await fetchIndex(ref.split('/')[0], image.repo, tag));
  },
  async k3sChannels() {
    const res = await fetch('https://update.k3s.io/v1-release/channels', {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`${res.status} reading the k3s channels`);
    const { data } = await res.json();
    return Object.fromEntries(data.map((channel) => [channel.name, channel.latest]));
  },
  async k3sImages(version) {
    const res = await fetch(
      `https://github.com/k3s-io/k3s/releases/download/${encodeURIComponent(version)}/k3s-images.txt`,
    );
    if (!res.ok) throw new Error(`${res.status} reading k3s-images.txt of ${version}`);
    return res.text();
  },
};

/** Every driver the scripts install, with the minor its go.mod says. */
async function liveDrivers() {
  const dir = fileURLToPath(new URL('../carbon/cloud-init/k3s', import.meta.url));
  const scripts = readdirSync(dir).map((file) => readFileSync(join(dir, file), 'utf8'));
  return Promise.all(
    driverPinsIn(scripts).map(async ({ repo, tag }) => {
      const res = await fetch(`https://raw.githubusercontent.com/${repo}/${tag}/go.mod`);
      if (!res.ok) throw new Error(`${res.status} reading go.mod of ${repo} ${tag}`);
      return { repo, tag, minor: k8sMinorOfGoMod(await res.text()) };
    }),
  );
}

/**
 * Upstream answered from a fixture file, for a local dry run of `plan`: no
 * lookup reaches the network. `tags` per repo (default: the current tag only),
 * `k3sChannels`, `k3sImages` per k3s release (default: main's system table)
 * and `drivers`. Digests are made up, from the repo and the tag.
 * @param {{ tags?: Record<string, string[]>, k3sChannels?: Record<string, string>,
 *   k3sImages?: Record<string, string> }} fixture
 */
export function dryRunUpstream(fixture) {
  const made = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
  return {
    tags: async (image) => fixture.tags?.[image.repo] ?? [image.tag],
    manifest: async (image, tag) => ({
      digest: made(`${image.repo}:${tag}`),
      index: made(`index ${image.repo}:${tag}`),
    }),
    k3sChannels: async () => fixture.k3sChannels ?? {},
    k3sImages: async (version) =>
      fixture.k3sImages?.[version] ??
      MAIN.system.map(({ repo, tag }) => `docker.io/${repo}:${tag}`).join('\n'),
  };
}

/**
 * The plan as workflow outputs. Each is one line, which is what $GITHUB_OUTPUT
 * takes, and everything in them passed the validator or the tag filter. The
 * smoke tests run main's set.
 * @param {Awaited<ReturnType<typeof planChannel>>} out
 * @returns {Record<string, string>}
 */
export function planOutputs(out) {
  return {
    changed: String(out.changed),
    channel: JSON.stringify(out.channel),
    lines: JSON.stringify(out.lines),
    include: JSON.stringify(out.include),
    refs: out.refs.join(' '),
    k3s: out.tip.kubernetes.k3s,
    traefik_image: out.tip.images.traefik,
    docker_socket_proxy_image: out.tip.images.dockerSocketProxy,
    waiting: out.waiting.map((m) => `${m.name} ${m.current} to ${m.newest}`).join('; '),
  };
}

async function plan(dir) {
  const read = (name) =>
    existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : null;
  const fixture = process.env.VC_CHANNEL_DRY_RUN
    ? JSON.parse(readFileSync(process.env.VC_CHANNEL_DRY_RUN, 'utf8'))
    : null;
  const out = await planChannel({
    published: { channel: read('channel.json'), lines: read('lines.json') },
    releases: readReleases(),
    upstream: fixture ? dryRunUpstream(fixture) : liveUpstream,
    drivers: fixture ? (fixture.drivers ?? []) : await liveDrivers(),
  });
  const lines = Object.entries(planOutputs(out)).map(([key, value]) => `${key}=${value}\n`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.join(''));
  process.stdout.write([...lines, ...out.notes.map((note) => `note: ${note}\n`)].join(''));
}

/** The last check before a publish: both lists as the CLIs they serve will read them. */
function write(dir) {
  const docs = {
    channel: JSON.parse(process.env.CHANNEL ?? ''),
    lines: JSON.parse(process.env.LINES ?? ''),
  };
  assertPublishable(docs, readReleases());
  writeFileSync(join(dir, 'channel.json'), `${JSON.stringify(docs.channel, null, 2)}\n`);
  writeFileSync(join(dir, 'lines.json'), `${JSON.stringify(docs.lines, null, 2)}\n`);
}

async function main() {
  const [command, dir] = process.argv.slice(2);
  if (command === 'plan' && dir) return plan(dir);
  if (command === 'write' && dir) return write(dir);
  throw new Error(
    'usage: version-channel.mjs plan|write <directory of channel.json and lines.json>',
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
