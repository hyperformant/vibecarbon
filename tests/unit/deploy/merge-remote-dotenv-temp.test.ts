/**
 * mergeRemoteDotenv (src/lib/deploy/utils.js) pulls the server's .env, every
 * secret on it, into a local temp dir, merges the updates in, and pushes it
 * back. The dir is gone when it returns, and when the pull or the push fails.
 *
 * scp is mocked: the pull writes a server .env to the local path, the push
 * records what it would send.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDotenv } from '../../../src/lib/dotenv.js';
import { tempLeftovers } from '../../_shared/temp-census.js';

const SERVER_ENV = 'A=1\nSECRET=not-a-real-secret\n';

const h = vi.hoisted(() => ({
  pulled: '',
  pushed: null as null | string,
  localDirs: [] as string[],
  failPull: false,
  failPush: false,
}));

vi.mock('../../../src/lib/ssh.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  scpWithRetry: vi.fn(async (argv: string[]) => {
    const [from, to] = argv.slice(-2);
    if (to.startsWith('root@')) {
      if (h.failPush) throw new Error('lost connection');
      h.pushed = readFileSync(from, 'utf-8');
      return;
    }
    h.localDirs.push(dirname(to));
    if (h.failPull) throw new Error('lost connection');
    writeFileSync(to, h.pulled);
  }),
}));

const { mergeRemoteDotenv } = await import('../../../src/lib/deploy/utils.js');

const merge = () =>
  mergeRemoteDotenv('203.0.113.7', '-o BatchMode=yes', '/opt/app', { A: '2', B: '3' });

beforeEach(() => {
  h.pulled = SERVER_ENV;
  h.pushed = null;
  h.localDirs = [];
  h.failPull = false;
  h.failPush = false;
});

describe('mergeRemoteDotenv and its local copy of the server .env', () => {
  it('pushes the merged file, then removes the local copy', async () => {
    await merge();
    expect(h.pushed).toBe('A=2\nSECRET=not-a-real-secret\n\nB=3');
    expect(h.localDirs).toHaveLength(1);
    expect(existsSync(h.localDirs[0])).toBe(false);
    expect(tempLeftovers(tmpdir())).toEqual([]);
  });

  it.each([
    ['the pull', 'failPull', /Failed to pull \/opt\/app\/\.env/],
    // The push wording tells the operator the server kept its old .env, so
    // the deploy is half-applied rather than corrupt.
    [
      'the push',
      'failPush',
      /Failed to push merged \.env back to .*, remote still has the previous contents/,
    ],
  ] as const)('removes the local copy when %s fails', async (_what, flag, message) => {
    h[flag] = true;
    await expect(merge()).rejects.toThrow(message);
    expect(existsSync(h.localDirs[0])).toBe(false);
    expect(tempLeftovers(tmpdir())).toEqual([]);
  });

  it('re-encodes merged values so they read back exactly, and keeps other lines verbatim', async () => {
    const untouched = ['# server env', '', "KEEP='a  b'", 'A=1'];
    h.pulled = [...untouched, 'B="old"'].join('\n');
    const updates = { B: '  padded  ', C: 'abc #def $HOME', D: 'line1\nline2', E: "it's" };

    await mergeRemoteDotenv('203.0.113.7', '-o BatchMode=yes', '/opt/app', updates);

    expect(parseDotenv(h.pushed ?? '')).toMatchObject(updates);
    expect(h.pushed?.split('\n').slice(0, untouched.length)).toEqual(untouched);
  });
});
