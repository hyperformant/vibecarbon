/**
 * The compose twin of podMountsWalgRoleDir: does the RUNNING db container bind
 * the role directory? A container created from a scaffold before the role file
 * has no bind, so a role write on the host never reaches it. Failover refuses
 * that node before any change (compose-ha-failover-role-bind.test.ts).
 *
 * The probe script runs here for real against a fake `docker` on PATH.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  composeDbMountsWalgRoleDir,
  composeRoleBindProbeShell,
  WALG_ROLE_DIR,
} from '../../../src/lib/deploy/walg-role.js';
import { shEscape, shJoin } from '../../../src/lib/shell.js';
import { sshArgv } from '../../../src/lib/ssh.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const work = createTempDir('vc-role-bind-');

const FORMAT = '{{range .Mounts}}{{println .Destination}}{{end}}';

/**
 * A PATH dir whose `docker` answers `inspect --type container -f <format>
 * acme-db` like the real one: it renders FORMAT (one Destination per line) and
 * refuses any other format, type or object, or fails like a missing container.
 */
function fakeDocker(name: string, mounts: string[] | null) {
  const bin = join(work, name);
  mkdirSync(bin, { recursive: true });
  const body =
    mounts === null
      ? 'echo "Error: No such container: acme-db" >&2; exit 1'
      : [
          '[ "$1" = inspect ] || exit 9',
          '[ "$2" = --type ] && [ "$3" = container ] || exit 8',
          '[ "$4" = -f ] || exit 7',
          `[ "$5" = ${shEscape(FORMAT)} ] || { echo "unexpected format: $5" >&2; exit 6; }`,
          '[ "$6" = acme-db ] && [ $# -eq 6 ] || exit 5',
          `printf '%s\\n' ${mounts.map(shEscape).join(' ')}`,
        ].join('\n');
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  return bin;
}
/**
 * Run the probe as the remote shell would: the one string sshArgv sends it.
 * Built here from the probe alone, and checked against sshArgv's last
 * argument, so the local shell never sees the rest of sshArgv (its key and
 * known_hosts paths).
 */
function probe(bin: string) {
  const argv = ['sh', '-c', composeRoleBindProbeShell('acme')];
  const remote = shJoin(argv);
  expect(sshArgv('203.0.113.5', '/k', argv).at(-1)).toBe(remote);
  return spawnSync('sh', ['-c', remote], {
    encoding: 'utf-8',
    env: { PATH: `${bin}:/usr/bin:/bin` },
  });
}

describe('composeRoleBindProbeShell', () => {
  it('reports present when the db container binds the role directory', () => {
    const r = probe(fakeDocker('yes', ['/var/lib/postgresql/data', WALG_ROLE_DIR]));
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('VC_ROLE_BIND=present');
  });

  it('reports absent for a container from before the bind (a prefix is not a match)', () => {
    const r = probe(fakeDocker('no', ['/var/lib/postgresql/data', `${WALG_ROLE_DIR}-old`]));
    expect(r.stdout.trim()).toBe('VC_ROLE_BIND=absent');
  });

  it('prints nothing when the container cannot be inspected', () => {
    const r = probe(fakeDocker('gone', null));
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('');
  });

  it('refuses an unsafe project name', () => {
    expect(() => composeRoleBindProbeShell('a b; rm -rf /')).toThrow();
  });
});

describe('composeDbMountsWalgRoleDir', () => {
  const args = { ip: '203.0.113.5', sshKeyPath: '/k', projectName: 'acme' };

  it('sends the probe as one `sh -c` token and reads the verdict', async () => {
    const run = vi.fn(async () => 'VC_ROLE_BIND=present\n');
    expect(await composeDbMountsWalgRoleDir({ ...args, run })).toBe(true);
    expect(run.mock.calls[0]).toEqual([
      '203.0.113.5',
      '/k',
      ['sh', '-c', composeRoleBindProbeShell('acme')],
      { timeout: 30_000 },
    ]);
    run.mockResolvedValueOnce('VC_ROLE_BIND=absent\n');
    expect(await composeDbMountsWalgRoleDir({ ...args, run })).toBe(false);
  });

  it('is null (unknown, never a refusal) when the probe prints nothing or ssh fails', async () => {
    expect(await composeDbMountsWalgRoleDir({ ...args, run: vi.fn(async () => '') })).toBeNull();
    const fail = vi.fn(async () => {
      throw new Error('ssh: connect timed out');
    });
    expect(await composeDbMountsWalgRoleDir({ ...args, run: fail })).toBeNull();
  });
});
