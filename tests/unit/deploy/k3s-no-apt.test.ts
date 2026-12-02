/**
 * k3s nodes boot without apt. Each of these scripts used to spend 27-60 s on
 * `apt-get update` plus an install of tools nothing consumes: curl ships on
 * the images, jq has no user on a node, and k3s image delivery goes through
 * `k3s ctr`, never docker. This walks the whole directory, so a new init
 * script (or an old one growing the lines back) is covered without a list.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCloudInit } from '../../../src/lib/iac/cloud-init.js';
import { REPO_ROOT } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

const DIR = join(REPO_ROOT, 'carbon/cloud-init/k3s');
const scripts = readdirSync(DIR)
  .filter((f) => f.endsWith('.sh'))
  .map((f) => ({ name: f, lines: readFileSync(join(DIR, f), 'utf8').split('\n') }));
// The init scripts as a node runs them, their includes spliced in.
const inits = scripts
  .filter((s) => s.name.endsWith('-init.sh'))
  .map((s) => ({ name: s.name, lines: loadCloudInit(s.name).split('\n') }));

/** Lines that execute: comments dropped. */
const code = (lines: string[]) => lines.filter((l) => !l.trim().startsWith('#'));

describe('k3s cloud-init scripts', () => {
  it('walk finds all ten init scripts, so the assertions below are not vacuous', () => {
    // A master and a worker script per provider; each provider's db node
    // boots its worker script as the db role.
    expect(inits.map((s) => s.name).sort()).toEqual([
      'do-master-init.sh',
      'do-worker-init.sh',
      'linode-master-init.sh',
      'linode-worker-init.sh',
      'master-init.sh',
      'scaleway-master-init.sh',
      'scaleway-worker-init.sh',
      'vultr-master-init.sh',
      'vultr-worker-init.sh',
      'worker-init.sh',
    ]);
  });

  it.each(scripts.map((s) => [s.name, s] as const))('%s never runs apt', (_n, s) => {
    expect(code(s.lines).filter((l) => /\bapt(-get)?\b/.test(l))).toEqual([]);
  });

  it.each(inits.map((s) => [s.name, s] as const))('%s writes no apt phase mark', (_n, s) => {
    expect(code(s.lines).filter((l) => /^\s*_m a\b/.test(l))).toEqual([]);
  });

  it.each(inits.map((s) => [s.name, s] as const))('%s keeps the network phase mark', (_n, s) => {
    expect(code(s.lines).filter((l) => /^\s*_m n\b/.test(l))).toHaveLength(1);
  });

  it.each(scripts.map((s) => [s.name, s] as const))('%s runs no jq or docker command', (_n, s) => {
    const bare = /(^|[\s;|&(`])(jq|docker)\s/;
    expect(code(s.lines).filter((l) => bare.test(l))).toEqual([]);
  });

  it('no comment still describes a 30 s wait before dhcpcd', () => {
    for (const s of inits.filter(
      (x) => !x.name.startsWith('do-') && !x.name.startsWith('linode-'),
    )) {
      const stale = s.lines.filter((l) => /no lease after 30s|After 30s with no 10\.0/.test(l));
      expect(stale, s.name).toEqual([]);
    }
  });
});

/**
 * The private-NIC wait loop of the two Hetzner scripts, actually run under
 * bash with shimmed ip / dhcpcd / sleep. The loop asks dhcpcd for a lease from
 * about 5 s in, when the NIC can exist while the attachment is still settling,
 * so it must keep asking until a lease lands instead of latching after one
 * failed attempt.
 */
describe('Hetzner private-NIC wait loop (executed)', () => {
  const START = 'echo "Waiting for private network interface..."';
  const END = 'echo "Private interface: $PRIVATE_IFACE"';
  // The database node boots worker-init.sh as the db role.
  const hetzner = ['master-init.sh', 'worker-init.sh'];
  let tmp = '';

  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = '';
  });

  function run(file: string, opts: { failFirst: number; leased: boolean; maxRetries: number }) {
    const text = loadCloudInit(file);
    const from = text.indexOf(START);
    const to = text.indexOf(END);
    expect(from, `${file}: loop start marker`).toBeGreaterThan(-1);
    expect(to, `${file}: loop end marker`).toBeGreaterThan(from);
    const loop = text.slice(from, to + END.length);

    tmp = createTempDir('nicwait-');
    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    const shim = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    const leased = join(tmp, 'leased');
    const calls = join(tmp, 'dhcpcd-calls');
    if (opts.leased) writeFileSync(leased, '');
    shim(
      'ip',
      `case "$*" in
  "-4 addr show") [ -e ${leased} ] && echo "    inet 10.0.0.5/32 brd 10.0.0.255 scope global enp7s0" ;;
  "-o link show") echo "3: enp7s0: <BROADCAST,MULTICAST> mtu 1450 state DOWN" ;;
esac
exit 0`,
    );
    const sleeps = join(tmp, 'sleeps');
    shim('sleep', `echo "$*" >> ${sleeps}\nexit 0`);
    shim(
      'dhcpcd',
      `echo "$*" >> ${calls}
n=$(wc -l < ${calls})
if [ "$n" -gt ${opts.failFirst} ]; then touch ${leased}; exit 0; fi
exit 1`,
    );
    const script = `set -euo pipefail\nPRIVATE_IFACE=""\nRETRY_COUNT=0\nMAX_RETRIES=${opts.maxRetries}\n${loop}\n`;
    const r = spawnSync('bash', ['-c', script], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: tmp },
      encoding: 'utf8',
      timeout: 20_000,
    });
    const callLines = existsSync(calls)
      ? readFileSync(calls, 'utf8').split('\n').filter(Boolean)
      : [];
    const sleepLines = existsSync(sleeps)
      ? readFileSync(sleeps, 'utf8').split('\n').filter(Boolean)
      : [];
    return {
      status: r.status,
      out: `${r.stdout}${r.stderr}`,
      calls: callLines,
      sleeps: sleepLines,
    };
  }

  it.each(hetzner)('%s: keeps asking after failed attempts and ends with the interface', (f) => {
    const r = run(f, { failFirst: 2, leased: false, maxRetries: 120 });
    expect(r.out).not.toContain('FATAL');
    expect(r.out).toContain('Private interface: enp7s0');
    expect(r.status).toBe(0);
    expect(r.calls).toHaveLength(3);
  });

  it.each(hetzner)('%s: a lease that never comes ends at MAX_RETRIES with FATAL', (f) => {
    const r = run(f, { failFirst: 1_000_000, leased: false, maxRetries: 7 });
    expect(r.status).toBe(1);
    expect(r.out).toContain('FATAL: Private network interface not found after 7 retries');
    // Retry 0 never asks; every later pass does, bounded by MAX_RETRIES.
    expect(r.calls).toHaveLength(6);
  });

  it.each(hetzner)('%s: an address already present never calls dhcpcd', (f) => {
    const r = run(f, { failFirst: 0, leased: true, maxRetries: 120 });
    expect(r.status).toBe(0);
    expect(r.out).toContain('Private interface: enp7s0');
    expect(r.calls).toEqual([]);
  });

  it.each(hetzner)('%s: every dhcpcd call is bounded with -t', (f) => {
    const r = run(f, { failFirst: 3, leased: false, maxRetries: 120 });
    expect(r.calls.length).toBeGreaterThan(0);
    for (const c of r.calls) expect(c).toMatch(/(^|\s)-t \d+(\s|$)/);
  });

  // dhcpcd's ARP duplicate-address probe takes 6-7 s, so `-1 -t 4` killed every
  // attempt mid-probe (5 of 5 failed on real dhcpcd 10.0.6). -A skips the probe
  // (and IPv4LL); Hetzner assigns these addresses.
  it.each(hetzner)('%s: every dhcpcd call is `-1 -A -t 4`', (f) => {
    const r = run(f, { failFirst: 3, leased: false, maxRetries: 120 });
    expect(r.calls.length).toBeGreaterThan(0);
    for (const c of r.calls) expect(c).toMatch(/^-1 -A -t 4 \S+$/);
  });

  it.each(hetzner)('%s: a pass that asked dhcpcd sleeps 1 s, the first pass 5 s', (f) => {
    const r = run(f, { failFirst: 1_000_000, leased: false, maxRetries: 7 });
    expect(r.sleeps[0]).toBe('5');
    expect(r.sleeps.slice(1)).toEqual(Array(6).fill('1'));
  });
});
