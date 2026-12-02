/**
 * dockerLoginOnServer merges a login into the server's docker config with
 * python3. A server without it must fail loudly: the old fallback overwrote
 * the whole file and dropped every other registry's login.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ scripts: [] as string[] }));
vi.mock('../../../src/lib/command.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  runCommandAsync: vi.fn(async (_argv: string[], opts: { input?: string }) => {
    h.scripts.push(opts.input ?? '');
    return '';
  }),
}));

const { dockerLoginOnServer } = await import('../../../src/lib/deploy/compose/index.js');

const DIR = mkdtempSync(join(tmpdir(), 'vc-docker-login-'));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

describe('dockerLoginOnServer on a server with no python3', () => {
  it('fails and leaves the other logins in place', async () => {
    await dockerLoginOnServer('203.0.113.5', '/key', {
      username: 'u',
      token: 't',
      registry: 'ghcr.io',
    });
    // Run the script as the server would, but against a temp docker dir and a PATH with no python3.
    const dockerDir = join(DIR, 'docker');
    const bin = join(DIR, 'bin');
    mkdirSync(dockerDir);
    mkdirSync(bin);
    for (const tool of ['mkdir', 'chmod', 'grep', 'bash']) {
      const found = spawnSync('sh', ['-c', `command -v ${tool}`])
        .stdout.toString()
        .trim();
      symlinkSync(found, join(bin, tool));
    }
    const config = join(dockerDir, 'config.json');
    const before = '{"auths":{"https://index.docker.io/v1/":{"auth":"aHViOnRva2Vu"}}}';
    writeFileSync(config, before);
    chmodSync(config, 0o600);
    const script = h.scripts[0]?.replaceAll('/root/.docker', dockerDir) ?? '';
    const run = spawnSync(join(bin, 'bash'), ['-s'], {
      input: script,
      env: { PATH: bin },
      encoding: 'utf-8',
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('no python3');
    expect(readFileSync(config, 'utf-8')).toBe(before);
  });
});
