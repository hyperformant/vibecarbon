/**
 * The version channel's client side (src/lib/version-channel.js). lines.json
 * chooses what runs on customer servers, so the validation here is a security
 * boundary: anything outside the exact shape rejects the whole file, and a
 * deploy goes on with the bundled copy. A read never blocks or fails a deploy.
 *
 * lines.json holds one set per line set a release bundles. A CLI takes the one
 * set whose every entry is on its own major and minor, at or above the patch
 * it bundles. Sets on other lines, or with other keys, are other releases' and
 * are never read; no set for this CLI means the bundled copy and one note.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activateImageSet,
  bundledImageSet,
  K3S_VERSION,
  k3sVersion,
  PRE_CHANNEL_KUBERNETES,
  traefikImageRef,
} from '../../../src/lib/images.js';
import {
  CHANNEL_READ_TIMEOUT_MS,
  CHANNEL_SCHEMA,
  CHANNEL_URL,
  channelStep,
  chooseImageSet,
  lineOf,
  parseChannelFile,
  parseImageSet,
  readChannel,
  resolveDeployImageSet,
  useRecordedImageSet,
} from '../../../src/lib/version-channel.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const bundled = bundledImageSet();
type ImageSet = ReturnType<typeof bundledImageSet>;
/** A fresh copy of the bundled set, to change one entry of. */
const set = () => structuredClone(bundled);
/** A lines.json holding `sets`, the bundled set alone by default. */
const file = (...sets: unknown[]) => ({
  schema: CHANNEL_SCHEMA,
  sets: sets.length > 0 ? sets : [set()],
});
/** The bundled ref with its version part replaced: a same-package newer ref. */
const withTag = (ref: string, tag: string) => `${ref.slice(0, ref.indexOf(':'))}:${tag}@${DIGEST}`;
const tagOf = (ref: string) => ref.slice(ref.indexOf(':') + 1, ref.indexOf('@'));
/** `version` one up at part `at` (0 major, 1 minor, 2 patch), later parts zeroed. */
const bump = (version: string, at: number) => {
  let i = -1;
  return version.replace(/\d+/g, (d) => {
    i += 1;
    if (i < at) return d;
    return i === at ? String(Number(d) + 1) : '0';
  });
};
/** The bundled image ref one patch up: what the channel carries for a fix. */
const patched = (ref: string) => withTag(ref, bump(tagOf(ref), 2));
const [, K3S_MAJOR, K3S_MINOR, K3S_PATCH, K3S_REV] = K3S_VERSION.match(
  /^v(\d+)\.(\d+)\.(\d+)\+k3s(\d+)$/,
) as RegExpMatchArray;
/** The bundled k3s with its +k3sN revision one up: a patch. */
const k3sPatched = `v${K3S_MAJOR}.${K3S_MINOR}.${K3S_PATCH}+k3s${Number(K3S_REV) + 1}`;
/** The bundled k3s one minor up: a newer CLI's Kubernetes. */
const k3sNextMinor = `v${K3S_MAJOR}.${Number(K3S_MINOR) + 1}.0+k3s1`;
/** The bundled image ref one minor up: a newer release's line. */
const nextMinor = (ref: string) => withTag(ref, bump(tagOf(ref), 1));
/** The set a newer release bundles: Traefik and the whole Kubernetes set a minor up. */
const newerRelease = (): ImageSet => {
  const s = set();
  s.images.traefik = nextMinor(bundled.images.traefik);
  s.kubernetes.k3s = k3sNextMinor;
  s.kubernetes.clusterAutoscaler = nextMinor(bundled.kubernetes.clusterAutoscaler);
  s.kubernetes.kubectl = nextMinor(bundled.kubernetes.kubectl);
  return s;
};

afterEach(() => {
  activateImageSet(null);
  vi.unstubAllGlobals();
});

describe('parseChannelFile accepts only the exact shape', () => {
  it('takes the bundled set as a file, and returns a fresh object', () => {
    const input = file();
    const taken = parseChannelFile(input, bundled);
    expect(taken).toEqual(bundled);
    expect(taken.images).not.toBe(input.sets[0].images);
  });

  it('takes a newer patch of every key', () => {
    const s = set();
    s.images.traefik = patched(bundled.images.traefik);
    s.kubernetes.k3s = k3sPatched;
    const taken = parseChannelFile(file(s), bundled);
    expect(taken.images.traefik).toBe(s.images.traefik);
    expect(taken.kubernetes.k3s).toBe(k3sPatched);
  });

  const traefik = bundled.images.traefik;
  const name = traefik.slice(0, traefik.indexOf(':'));
  const tag = traefik.slice(traefik.indexOf(':') + 1, traefik.indexOf('@'));
  it.each([
    ['another registry', `docker.io/traefik:${tag}@${DIGEST}`],
    ['another org', `ghcr.io/evil/traefik:${tag}@${DIGEST}`],
    ['a host that starts like ghcr', `ghcr.io.evil.example/hyperformant/traefik:${tag}@${DIGEST}`],
    ['an org that starts like ours', `ghcr.io/hyperformant-evil/traefik:${tag}@${DIGEST}`],
    ['a path traversal', `ghcr.io/hyperformant/../evil/traefik:${tag}@${DIGEST}`],
    ['a nested path', `ghcr.io/hyperformant/evil/traefik:${tag}@${DIGEST}`],
    ['another of our packages', `ghcr.io/hyperformant/socat:${tag}@${DIGEST}`],
    ['no digest', `${name}:${tag}`],
    ['no tag', `${name}@${DIGEST}`],
    ['a short digest', `${name}:${tag}@sha256:abc`],
    ['an uppercase digest', `${name}:${tag}@sha256:${'A'.repeat(64)}`],
    ['another digest algorithm', `${name}:${tag}@sha512:${'a'.repeat(128)}`],
    ['two digests', `${name}:${tag}@${DIGEST}@${DIGEST}`],
    ['a floating tag', `${name}:latest@${DIGEST}`],
    ['a trailing newline', `${name}:${tag}@${DIGEST}\n`],
    ['a second line', `${name}:${tag}@${DIGEST}\n  command: [evil]`],
    ['a shell substitution', `${name}:$(reboot)@${DIGEST}`],
    ['a shell separator', `${name}:${tag}@${DIGEST};reboot`],
    ['a leading space', ` ${name}:${tag}@${DIGEST}`],
    ['a number', 7],
    ['an object', { ref: traefik }],
    ['null', null],
  ])('rejects the whole file for %s', (_what, ref) => {
    const s = set() as unknown as { images: Record<string, unknown> };
    s.images.traefik = ref;
    expect(() => parseChannelFile(file(s), bundled)).toThrow(/images\.traefik/);
    // Beside a good set for this CLI too: there is no partial channel.
    expect(() => parseChannelFile(file(set(), s), bundled)).toThrow(/images\.traefik/);
  });

  it.each([
    ['a shell substitution', 'v1.37.2+k3s1$(reboot)'],
    ['a quote', 'v1.37.2+k3s1"; reboot; "'],
    ['a newline', 'v1.37.2+k3s1\n'],
    ['a channel name', 'stable'],
    ['no k3s suffix', 'v1.37.2'],
    ['a prerelease', 'v1.37.2-rc1+k3s1'],
  ])('rejects the whole file for a k3s version with %s', (_what, version) => {
    const s = set();
    s.kubernetes.k3s = version;
    expect(() => parseChannelFile(file(s), bundled)).toThrow(/kubernetes\.k3s/);
  });

  /** A lines.json being broken on purpose. */
  type LooseFile = Record<string, unknown> & { sets: unknown };

  it.each([
    ['an unknown top-level key', (f: LooseFile) => (f.evil = true)],
    ['no sets', (f: LooseFile) => delete (f as Record<string, unknown>).sets],
    ['sets as an object', (f: LooseFile) => (f.sets = { 0: set() })],
    ['a set that is not an object', (f: LooseFile) => (f.sets = [set(), 'x'])],
    ['a set that is a list', (f: LooseFile) => (f.sets = [[set()]])],
    ['a set with a third group', (f: LooseFile) => (f.sets = [{ ...set(), evil: {} }])],
    ['a set whose images are a list', (f: LooseFile) => (f.sets = [{ ...set(), images: [] }])],
    ['another schema', (f: LooseFile) => (f.schema = CHANNEL_SCHEMA + 1)],
    ["channel.json's schema-1 shape", () => undefined],
  ])('rejects the whole file for %s', (what, mutate) => {
    const input: LooseFile = what.startsWith('channel.json')
      ? ({ schema: 1, ...set() } as unknown as LooseFile)
      : file();
    mutate(input);
    expect(() => parseChannelFile(input, bundled)).toThrow();
  });

  it('rejects a file that is not an object', () => {
    for (const value of [null, [], 'x', 1]) {
      expect(() => parseChannelFile(value, bundled)).toThrow();
    }
  });

  it('refuses a patch below the bundled copy on its own line, so a list cannot roll a fix back', () => {
    const s = set();
    s.images.socat = withTag(bundled.images.socat, '1.8.1.2');
    expect(() => parseChannelFile(file(s), bundled)).toThrow(/^images\.socat is older than/);
    const k3s = set();
    k3s.kubernetes.k3s = `v${K3S_MAJOR}.${K3S_MINOR}.${K3S_PATCH}+k3s${Number(K3S_REV) - 1}`;
    expect(() => parseChannelFile(file(k3s), bundled)).toThrow(/^kubernetes\.k3s is older than/);
  });

  it('never repeats the rejected value in its reason', () => {
    const s = set() as unknown as { images: Record<string, unknown> };
    s.images.traefik = 'ghcr.io/evil/\u001b[2Jx';
    expect(() => parseChannelFile(file(s), bundled)).toThrow(/^(?!.*evil).*$/s);
  });
});

describe('a CLI takes only its own lines', () => {
  it('takes its own set from among a newer release’s, which it never reads', () => {
    const mine = set();
    mine.images.socat = patched(bundled.images.socat);
    const newer = newerRelease();
    expect(parseChannelFile(file(newer, mine), bundled)).toEqual(mine);
    expect(parseChannelFile(file(mine, newer), bundled)).toEqual(mine);
    // And the newer release takes its own.
    expect(parseChannelFile(file(newer, mine), newer)).toEqual(newer);
  });

  it('a set off its lines on one key alone is not its set: no set means the bundled copy', () => {
    const s = set();
    s.images.traefik = nextMinor(bundled.images.traefik);
    expect(() => parseChannelFile(file(s), bundled)).toThrow(
      /^it lists no versions for this CLI yet$/,
    );
  });

  /** `version` one minor down, e.g. v3.7.19 to v3.6.19. */
  const minorDown = (v: string) =>
    v.replace(/^(v?\d+\.)(\d+)/, (_m, a, n) => `${a}${Number(n) - 1}`);
  it.each([
    ['a minor below', minorDown],
    ['a minor up', (v: string) => bump(v, 1)],
    ['a major up', (v: string) => bump(v, 0)],
  ])('a set with %s on a key is another line', (_what, moved) => {
    const s = set();
    s.images.traefik = withTag(bundled.images.traefik, moved(tagOf(bundled.images.traefik)));
    expect(() => parseChannelFile(file(s), bundled)).toThrow(/lists no versions for this CLI/);
    expect(parseChannelFile(file(s, set()), bundled)).toEqual(bundled);
  });

  it('a set with other keys is another release’s, unread however it looks', () => {
    const later = set() as unknown as { images: Record<string, unknown> };
    later.images.newKey = 'not even a ref';
    expect(parseChannelFile(file(later, set()), bundled)).toEqual(bundled);
    const fewer = set() as unknown as { images: Record<string, unknown> };
    delete fewer.images.socat;
    expect(parseChannelFile(file(fewer, set()), bundled)).toEqual(bundled);
  });

  it('two sets on its lines reject the whole file', () => {
    const other = set();
    other.images.socat = patched(bundled.images.socat);
    expect(() => parseChannelFile(file(set(), other), bundled)).toThrow(
      /^it lists more than one set for this CLI$/,
    );
  });

  it.each([
    ['a +k3sN revision up is a patch', 'v1.37.2+k3s2', 'take'],
    ['a patch up with the revision reset is a patch', 'v1.37.3+k3s1', 'take'],
    ['the next minor is a minor move', 'v1.38.0+k3s1', 'ahead'],
    ['a major up is a move too', 'v2.0.0+k3s1', 'ahead'],
    ['a revision below is older', 'v1.37.2+k3s0', 'older'],
    ['a patch below is older, whatever its revision', 'v1.37.1+k3s9', 'older'],
  ])('k3s: %s', (_what, version, step) => {
    expect(channelStep(version, 'v1.37.2+k3s1')).toBe(step);
  });

  it.each([
    ['1.8.1.4', '1.8.1.3', 'take'],
    ['1.8.2.0', '1.8.1.3', 'take'],
    ['1.9.0.0', '1.8.1.3', 'ahead'],
    ['1.8.1.2', '1.8.1.3', 'older'],
    ['v0.5.1', 'v0.5.0', 'take'],
    ['v0.6.0', 'v0.5.0', 'ahead'],
    ['3.25.0', '3.24.4', 'ahead'],
  ])('channelStep(%s) over %s is %s', (version, floorVersion, step) => {
    expect(channelStep(version, floorVersion)).toBe(step);
  });

  it.each([
    ['v3.7.19', '3.7'],
    ['1.8.1.3', '1.8'],
    ['v1.37.2+k3s1', '1.37'],
    ['v0.5.0', '0.5'],
  ])('lineOf(%s) is %s', (version, line) => {
    expect(lineOf(version)).toBe(line);
  });
});

describe('parseImageSet on a recorded set', () => {
  it('holds a recorded set to the grammar but not to the floor', () => {
    const recorded = structuredClone(bundled);
    recorded.kubernetes.k3s = 'v1.20.0+k3s1';
    expect(parseImageSet(recorded).kubernetes.k3s).toBe('v1.20.0+k3s1');
  });

  it('still rejects a foreign ref', () => {
    const recorded = structuredClone(bundled);
    recorded.images.traefik = `docker.io/traefik:v3.7.17@${DIGEST}`;
    expect(() => parseImageSet(recorded)).toThrow(/images\.traefik/);
  });
});

describe('readChannel', () => {
  const answer = (body: string, status = 200) => vi.fn(async () => new Response(body, { status }));
  const servers: Server[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections();
      s.close();
    }
  });
  const listen = async (handler: Parameters<typeof createServer>[1]) => {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/channel.json`;
  };

  it('reads the channel branch of this repo, with redirects refused', async () => {
    const fetchFn = answer(JSON.stringify(file()));
    const { set: taken, problem } = await readChannel({ fetchFn });
    expect(problem).toBeUndefined();
    expect(taken).toEqual(bundled);
    expect(CHANNEL_URL).toBe(
      'https://raw.githubusercontent.com/hyperformant/vibecarbon/channel/lines.json',
    );
    expect(fetchFn).toHaveBeenCalledWith(
      CHANNEL_URL,
      expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal) }),
    );
  });

  it("takes its own line's patches from a file that also holds a newer release's", async () => {
    const mine = set();
    mine.images.socat = patched(bundled.images.socat);
    const f = file(newerRelease(), mine);
    const { set: taken, problem } = await readChannel({ fetchFn: answer(JSON.stringify(f)) });
    expect(problem).toBeUndefined();
    expect(taken).toEqual(mine);
  });

  it('a file with no set for this CLI is a problem, named plainly', async () => {
    const f = file(newerRelease());
    const { set: taken, problem } = await readChannel({ fetchFn: answer(JSON.stringify(f)) });
    expect(taken).toBeUndefined();
    expect(problem).toBe('it lists no versions for this CLI yet');
  });

  it('stops reading an answer that never ends, at the cap and not at the timeout', async () => {
    const pull = (c: ReadableStreamDefaultController) =>
      c.enqueue(new Uint8Array(32 * 1024).fill(32));
    const fetchFn = vi.fn(async () => new Response(new ReadableStream({ pull })));
    const { set: taken, problem } = await readChannel({ fetchFn });
    expect(taken).toBeUndefined();
    expect(problem).toBe('the file is too large');
  });

  it.each([
    ['a network failure', vi.fn(async () => Promise.reject(new TypeError('fetch failed')))],
    ['a 404', answer('nope', 404)],
    ['bad JSON', answer('{not json')],
    ['the wrong shape', answer('{"schema":1}')],
    [
      'a foreign ref',
      answer(JSON.stringify(file({ ...set(), images: { traefik: 'docker.io/x' } }))),
    ],
    ['channel.json, the shape older CLIs read', answer(JSON.stringify({ schema: 1, ...set() }))],
    ['an oversized file', answer(' '.repeat(70_000))],
  ])('gives a problem and no set on %s', async (_what, fetchFn) => {
    const { set, problem } = await readChannel({ fetchFn });
    expect(set).toBeUndefined();
    expect(problem).toEqual(expect.any(String));
  });

  it('holds a 3 s bound', () => {
    expect(CHANNEL_READ_TIMEOUT_MS).toBe(3_000);
  });

  it('gives up on a server that never answers', async () => {
    const url = await listen(() => {});
    const started = Date.now();
    const { set, problem } = await readChannel({ url, timeoutMs: 200 });
    expect(set).toBeUndefined();
    expect(problem).toEqual(expect.any(String));
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('gives up on a server that stalls in the middle of the body', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200);
      res.write('{"schema":');
    });
    const started = Date.now();
    const { set, problem } = await readChannel({ url, timeoutMs: 200 });
    expect(set).toBeUndefined();
    expect(problem).toEqual(expect.any(String));
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('never prints what the file said', async () => {
    const secret = 'ghcr.io/evil/payload';
    const { problem } = await readChannel({
      fetchFn: answer(JSON.stringify({ ...file(), evilKey: secret })),
    });
    expect(problem).not.toContain('evil');
  });
});

describe('chooseImageSet', () => {
  const channel = structuredClone(bundled);
  channel.images.traefik = withTag(bundled.images.traefik, 'v3.99.0');
  channel.kubernetes.k3s = 'v1.99.0+k3s1';
  const recorded = structuredClone(bundled);
  recorded.images.traefik = withTag(bundled.images.traefik, 'v3.50.0');
  recorded.kubernetes.k3s = 'v1.40.0+k3s1';

  it('a new environment takes the whole channel', () => {
    expect(chooseImageSet({ channel, bundled, keepKubernetes: null })).toEqual(channel);
  });

  it('an existing cluster keeps its Kubernetes set and moves everything else', () => {
    const set = chooseImageSet({
      channel,
      bundled,
      keepKubernetes: recorded.kubernetes,
    });
    expect(set.kubernetes).toEqual(recorded.kubernetes);
    expect(set.images).toEqual(channel.images);
  });

  it('a bad channel means the bundled copy', () => {
    expect(chooseImageSet({ channel: null, bundled, keepKubernetes: null })).toEqual(bundled);
  });

  it('an existing cluster behind a bad channel still keeps its Kubernetes set', () => {
    const set = chooseImageSet({
      channel: null,
      bundled,
      keepKubernetes: recorded.kubernetes,
    });
    expect(set.kubernetes).toEqual(recorded.kubernetes);
    expect(set.images).toEqual(bundled.images);
  });
});

describe('resolveDeployImageSet', () => {
  const moved = () => {
    const s = set();
    s.images.traefik = patched(bundled.images.traefik);
    s.kubernetes.k3s = k3sPatched;
    return file(s);
  };
  const channelRead = (f: unknown) => vi.fn(async () => ({ set: parseChannelFile(f, bundled) }));

  it('reads once, activates the result, and every ref then comes from it', async () => {
    const read = channelRead(moved());
    const set = await resolveDeployImageSet({ envConfig: undefined, k8s: true, read });
    expect(read).toHaveBeenCalledTimes(1);
    expect(set.images.traefik).toBe(patched(bundled.images.traefik));
    expect(traefikImageRef()).toBe(set.images.traefik);
  });

  it('a bad channel leaves one quiet note and the bundled copy, and never throws', async () => {
    const note = vi.fn();
    const set = await resolveDeployImageSet({
      envConfig: undefined,
      k8s: true,
      read: async () => ({ problem: 'unreachable' }),
      note,
    });
    expect(set).toEqual(bundled);
    expect(note).toHaveBeenCalledTimes(1);
    expect(note.mock.calls[0][0]).toContain('bundled');
  });

  it('a read that throws is the same as a bad channel', async () => {
    const note = vi.fn();
    const set = await resolveDeployImageSet({
      envConfig: undefined,
      k8s: true,
      read: async () => {
        throw new Error('boom');
      },
      note,
    });
    expect(set).toEqual(bundled);
    expect(note).toHaveBeenCalledTimes(1);
  });

  it('an existing k8s environment keeps the recorded Kubernetes set', async () => {
    const recorded = structuredClone(bundled);
    recorded.kubernetes.k3s = 'v1.36.1+k3s1';
    const set = await resolveDeployImageSet({
      envConfig: { deployMode: 'kubernetes', imageSet: recorded, deployedAt: '2026-11-01' },
      k8s: true,
      read: channelRead(moved()),
    });
    expect(set.kubernetes.k3s).toBe('v1.36.1+k3s1');
    expect(set.images.traefik).toBe(patched(bundled.images.traefik));
  });

  it('a live cluster from before the channel keeps the Kubernetes set it was built with', async () => {
    const set = await resolveDeployImageSet({
      envConfig: { deployMode: 'kubernetes', deployedAt: '2026-11-01' },
      k8s: true,
      read: channelRead(moved()),
    });
    expect(set.kubernetes).toEqual(PRE_CHANNEL_KUBERNETES);
    expect(set.kubernetes.k3s).not.toBe(K3S_VERSION);
    expect(set.images.traefik).toBe(patched(bundled.images.traefik));
  });

  it('the pre-channel set survives being recorded and read back', async () => {
    const first = await resolveDeployImageSet({
      envConfig: { deployMode: 'kubernetes', deployedAt: '2026-11-01' },
      k8s: true,
      read: channelRead(moved()),
    });
    const next = await resolveDeployImageSet({
      envConfig: { deployMode: 'kubernetes', deployedAt: '2026-11-01', imageSet: first },
      k8s: true,
      read: channelRead(moved()),
    });
    expect(next.kubernetes).toEqual(PRE_CHANNEL_KUBERNETES);
  });

  it('a compose environment or a first deploy with no record takes no pre-channel set', async () => {
    for (const envConfig of [{ deployMode: 'compose', deployedAt: '2026-11-01' }, {}]) {
      const set = await resolveDeployImageSet({
        envConfig,
        k8s: true,
        read: channelRead(moved()),
      });
      expect(set.kubernetes).not.toEqual(PRE_CHANNEL_KUBERNETES);
    }
  });

  it('a compose environment that becomes k8s starts on the channel, not its old record', async () => {
    const recorded = structuredClone(bundled);
    recorded.kubernetes.k3s = 'v1.36.1+k3s1';
    const set = await resolveDeployImageSet({
      envConfig: { deployMode: 'compose', imageSet: recorded, deployedAt: '2026-11-01' },
      k8s: true,
      read: channelRead(moved()),
    });
    expect(set.kubernetes.k3s).toBe(k3sPatched);
  });

  it('a record that fails validation is not trusted, and the cluster stays on bundled', async () => {
    const note = vi.fn();
    const bad = structuredClone(bundled);
    bad.kubernetes.k3s = 'v1.37.2+k3s1"; reboot; "';
    const set = await resolveDeployImageSet({
      envConfig: { deployMode: 'kubernetes', imageSet: bad, deployedAt: '2026-11-01' },
      k8s: true,
      read: channelRead(moved()),
      note,
    });
    expect(set.kubernetes.k3s).toBe(K3S_VERSION);
    expect(note).toHaveBeenCalledTimes(1);
  });

  it('an unchanged channel resolves to an equal set, so nothing downstream moves', async () => {
    const f = moved();
    const first = await resolveDeployImageSet({
      envConfig: undefined,
      k8s: true,
      read: channelRead(f),
    });
    const second = await resolveDeployImageSet({
      envConfig: { deployMode: 'kubernetes', imageSet: first, deployedAt: '2026-11-01' },
      k8s: true,
      read: channelRead(f),
    });
    expect(second).toEqual(first);
  });
});

describe('a channel with no set for this CLI', () => {
  /** What a deploy hears and runs when the channel answers `body`. */
  const deploy = async (body: unknown, envConfig: unknown = undefined) => {
    const note = vi.fn();
    const read = () => readChannel({ fetchFn: async () => new Response(JSON.stringify(body)) });
    const resolved = await resolveDeployImageSet({ envConfig, k8s: true, read, note });
    return { resolved, note };
  };

  it('deploys the bundled copy, with one quiet note, exactly as for an unreadable file', async () => {
    const { resolved, note } = await deploy(file(newerRelease()));
    expect(resolved).toEqual(bundled);
    expect(traefikImageRef()).toBe(bundled.images.traefik);
    expect(note).toHaveBeenCalledTimes(1);
    expect(note.mock.calls[0][0]).toBe(
      'version channel not used (it lists no versions for this CLI yet), deploying the versions ' +
        'bundled with this CLI',
    );
    const unreadable = await deploy('not a list');
    expect(unreadable.resolved).toEqual(bundled);
    expect(unreadable.note).toHaveBeenCalledTimes(1);
  });

  it('an existing cluster still keeps its recorded Kubernetes set', async () => {
    const recorded = set();
    recorded.kubernetes.k3s = 'v1.36.1+k3s1';
    const { resolved } = await deploy(file(newerRelease()), {
      deployMode: 'kubernetes',
      imageSet: recorded,
      deployedAt: '2026-11-01',
    });
    expect(resolved.kubernetes).toEqual(recorded.kubernetes);
  });

  it('says nothing when its own set is there', async () => {
    const mine = set();
    mine.images.traefik = patched(bundled.images.traefik);
    mine.kubernetes.k3s = k3sPatched;
    const { resolved, note } = await deploy(file(newerRelease(), mine));
    expect(resolved).toEqual(mine);
    expect(note).not.toHaveBeenCalled();
  });
});

describe('useRecordedImageSet', () => {
  it('a cluster from before the channel scales and fails over on its own Kubernetes', () => {
    useRecordedImageSet({ deployMode: 'kubernetes', deployedAt: '2026-11-01' });
    expect(k3sVersion()).toBe(PRE_CHANNEL_KUBERNETES.k3s);
  });

  it('an environment that was never deployed stays on the bundled set', () => {
    useRecordedImageSet({ deployMode: 'kubernetes' });
    expect(k3sVersion()).toBe(K3S_VERSION);
  });

  it('activates the recorded set and never reads the channel', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const recorded = structuredClone(bundled);
    recorded.images.traefik = withTag(bundled.images.traefik, 'v3.50.0');
    useRecordedImageSet({ imageSet: recorded });
    expect(traefikImageRef()).toBe(recorded.images.traefik);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('an environment with no record runs the bundled copy, silently', () => {
    const note = vi.fn();
    useRecordedImageSet({}, { note });
    expect(traefikImageRef()).toBe(bundled.images.traefik);
    expect(note).not.toHaveBeenCalled();
  });

  it('a record that fails validation runs the bundled copy, with a note', () => {
    const note = vi.fn();
    const bad = structuredClone(bundled);
    bad.images.traefik = 'docker.io/traefik:latest';
    useRecordedImageSet({ imageSet: bad }, { note });
    expect(traefikImageRef()).toBe(bundled.images.traefik);
    expect(note).toHaveBeenCalledTimes(1);
  });
});
