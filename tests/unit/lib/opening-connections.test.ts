/**
 * A fetch that is aborted while its connection is still opening leaves that
 * connection to undici's 10 s connect timeout, and it keeps the process
 * alive: a command whose last request timed out sat for up to 10 s after its
 * last line. closeOpeningConnections() closes such connections, cli.js calls
 * it when a command has ended, and the census keeps every fetch in src/ on a
 * dispatcher that remembers them.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { fetchPublicDomain } from '../../../src/lib/deploy/public-domain-probe.js';
import '../../../src/lib/fetch-retry.js';
import { closeOpeningConnections } from '../../../src/lib/opening-connections.js';
import { settlesWithin, silentSite } from '../../_shared/silent-site.js';
import { REPO_ROOT, readRepoFile, sourceFiles, stripComments } from '../../_shared/source-files.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
async function site() {
  const s = await silentSite();
  cleanups.push(s.close);
  return s;
}

const toLocal = (_host: string, opts: unknown, cb: (...a: unknown[]) => void) => {
  if ((opts as { all?: boolean })?.all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
  else cb(null, '127.0.0.1', 4);
};

describe('closeOpeningConnections', () => {
  it.each([
    ['fetch', (url: string, signal: AbortSignal) => fetch(url, { signal })],
    [
      'fetchPublicDomain',
      (url: string, signal: AbortSignal) =>
        fetchPublicDomain(url.replace('127.0.0.1', 'app.probe.invalid'), { signal }, {
          lookup: toLocal,
        } as never),
    ],
  ])('closes the connection an aborted %s left opening', async (_name, send) => {
    const s = await site();
    const controller = new AbortController();
    const pending = send(s.url, controller.signal);
    await s.sawOpen;
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    // The abort alone leaves it open: this is what held the process.
    expect(await settlesWithin(300, s.sawClose)).toBe(false);
    closeOpeningConnections();
    expect(await settlesWithin(1000, s.sawClose)).toBe(true);
  });
});

describe('census: every fetch in src/ is on a dispatcher that tracks its connections', () => {
  const files = sourceFiles(`${REPO_ROOT}/src`, {
    exts: ['.js'],
    // The autoscaler is a service: it never ends with a command.
    skip: ['autoscaler'],
    relativeTo: `${REPO_ROOT}/src`,
  }).map((file) => ({ file, code: stripComments(readRepoFile('src', file)) }));

  it('a file that uses the global fetch loads fetch-retry.js, which installs the dispatcher', () => {
    const usesGlobalFetch = /(?<![.\w])fetch\(|=\s*fetch\b|globalThis\.fetch/;
    const users = files.filter(({ code }) => usesGlobalFetch.test(code)).map(({ file }) => file);
    expect(users).toContain('status.js');
    const loadsIt = /(?:from|import) '[./]+\/(?:lib\/)?fetch-retry\.js'/;
    expect(
      users.filter(
        (file) =>
          file !== 'lib/fetch-retry.js' &&
          !loadsIt.test(files.find((f) => f.file === file)?.code ?? ''),
      ),
    ).toEqual([]);
  });

  it('every undici Agent connects through trackOpening', () => {
    const builders = files.filter(({ code }) => /new Agent\(/.test(code));
    expect(builders.map(({ file }) => file).sort()).toEqual([
      'lib/deploy/public-domain-probe.js',
      'lib/fetch-retry.js',
    ]);
    for (const { file, code } of builders) {
      const agents = code.match(/new Agent\(\{[^}]*\}/g) ?? [];
      expect(agents.length, file).toBeGreaterThan(0);
      for (const agent of agents) expect(agent, file).toMatch(/connect: trackOpening\(/);
    }
  });

  it('cli.js closes them once the command has ended, after the telemetry it waits for', () => {
    expect(stripComments(readRepoFile('src', 'cli.js'))).toMatch(
      /finally \{[\s\S]*await settlePendingTelemetry\(\);\s*closeOpeningConnections\(\);/,
    );
  });
});
