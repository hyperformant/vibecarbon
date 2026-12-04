/**
 * The Hetzner Floating IP against a real systemd-networkd (Ubuntu 26.04, the
 * release every provider boots).
 *
 * The incident (docs/decisions/2026-12-04-systemd-networkd-owns-the-hetzner-floating-ip.md): the master bound the Floating
 * IP with `ip addr add`, and networkd removes every address it did not
 * configure from a link it manages when it restarts, which
 * unattended-upgrades does after a libc or systemd update. Public ingress was
 * dead for up to 30 s, until a loop put the address back.
 *
 * Proven here on the daemon itself: a hand-added address goes at a restart;
 * the block the master boots with (_hetzner-floating-ip.sh, run as shipped)
 * makes networkd the address's owner and it stays through restarts; and the
 * block fails the boot, naming what it expected, when eth0 has no networkd
 * unit or the address never appears.
 *
 * networkd runs without systemd as PID 1: as its own user with the
 * capabilities its unit grants, beside a system D-Bus (`networkctl reload`
 * and `networkctl status` speak D-Bus). A restart is what `systemctl restart`
 * does to it: SIGTERM, then a fresh start. `eth0` is a dummy link, the
 * container's own NIC disconnected first.
 *
 * The container is named vctest-* and removed in afterAll.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderScript } from '../../../src/lib/iac/cloud-init.js';
import { dockerRunner, dockerTierSkip } from '../../_shared/docker-sync.js';
import { readRepoFile } from '../../_shared/source-files.js';

const SKIPPED = dockerTierSkip('floating-ip-networkd', 'Docker');

const NAME = `vctest-fip-networkd-${process.pid}`;
const LONG = 240_000;
const FIP = '203.0.113.10';
const PRIMARY = '198.51.100.5';
const UNIT = '/run/systemd/network/10-netplan-eth0.network';
const DROPIN = '/etc/systemd/network/10-netplan-eth0.network.d/10-floating-ip.conf';

const BLOCK = renderScript(readRepoFile('carbon/cloud-init/k3s/_hetzner-floating-ip.sh'), {
  floating_ip: FIP,
});

/** Stop networkd if it runs, start it, and wait until it has decided about eth0. */
const NETWORKD_RESTART = `#!/bin/sh
pkill -TERM -x systemd-network
while pgrep -x systemd-network >/dev/null; do sleep 0.1; done
caps=+net_admin,+net_raw,+net_bind_service,+net_broadcast
setpriv --reuid systemd-network --regid systemd-network --init-groups \\
  --inh-caps $caps --ambient-caps $caps /usr/lib/systemd/systemd-networkd >>/tmp/networkd.log 2>&1 &
for i in $(seq 1 200); do
  networkctl status eth0 2>/dev/null | grep -Eq 'State: .*\\((configured|unmanaged)\\)' && exit 0
  sleep 0.1
done
echo "networkd did not settle on eth0" >&2
exit 1
`;

const { run } = dockerRunner({ timeoutMs: LONG });
const sh = (script: string) => run('docker', ['exec', '-i', NAME, 'bash', '-s'], { input: script });
/** The block as the master's boot script runs it: under `set -euo pipefail`. */
const boot = (prelude = '') =>
  run('docker', ['exec', '-i', NAME, 'bash', '-euo', 'pipefail', '-s'], {
    input: `${prelude}\n${BLOCK}`,
  });
const addresses = (link: string) =>
  sh(`ip -4 -o addr show dev ${link} | awk '{print $4}'`).stdout.split('\n').filter(Boolean).sort();
const restartNetworkd = () => {
  const r = sh('networkd-restart');
  expect(r.status, r.stderr).toBe(0);
};

describe.skipIf(SKIPPED)('the Hetzner Floating IP on a real systemd-networkd', () => {
  beforeAll(() => {
    const up = run('docker', [
      'run',
      '-d',
      '--init',
      '--name',
      NAME,
      '--cap-add',
      'NET_ADMIN',
      '--cap-add',
      'NET_BROADCAST',
      'ubuntu:26.04',
      'sleep',
      '3600',
    ]);
    if (up.status !== 0) throw new Error(`docker run failed: ${up.stderr.trim()}`);
    const apt = sh(
      'export DEBIAN_FRONTEND=noninteractive; apt-get -o DPkg::Lock::Timeout=60 update -qq && apt-get -o DPkg::Lock::Timeout=60 install -y -qq --no-install-recommends systemd dbus iproute2 >/dev/null',
    );
    if (apt.status !== 0) throw new Error(`apt failed: ${apt.stderr.trim()}`);
    const off = run('docker', ['network', 'disconnect', 'bridge', NAME]);
    if (off.status !== 0) throw new Error(`network disconnect failed: ${off.stderr.trim()}`);
    const setup = sh(
      [
        'set -e',
        'ip link add eth0 type dummy',
        // A link networkd has no unit for, as wg0 is on a server.
        'ip link add wg0 type dummy && ip link set wg0 up && ip addr add 10.99.0.1/30 dev wg0',
        'mkdir -p /run/dbus /run/systemd/network /run/systemd/netif',
        'chown systemd-network:systemd-network /run/systemd/netif',
        'dbus-daemon --system --fork',
        `cat > /usr/local/bin/networkd-restart <<'VCEOF'\n${NETWORKD_RESTART}VCEOF`,
        'chmod 755 /usr/local/bin/networkd-restart',
        'networkd-restart',
      ].join('\n'),
    );
    if (setup.status !== 0) throw new Error(`setup failed: ${setup.stderr.trim()}`);
  }, LONG);

  afterAll(() => {
    run('docker', ['rm', '-f', '-v', NAME]);
  });

  it('fails the boot, naming the unit it expected, when networkd has no unit for eth0', () => {
    const r = boot();
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(
      "FATAL: systemd-networkd configures eth0 from no .network unit (got 'n/a', expected the one netplan generates, /run/systemd/network/10-netplan-eth0.network)",
    );
    expect(sh(`test -e ${DROPIN}`).status).not.toBe(0);
  });

  it('a hand-added address goes when networkd restarts (the incident), and one on an unmanaged link stays', () => {
    // The unit netplan generates for eth0, with a static primary address in
    // place of Hetzner's DHCP.
    const unit = sh(
      `printf '[Match]\\nName=eth0\\n\\n[Network]\\nLinkLocalAddressing=no\\nAddress=${PRIMARY}/24\\n' > ${UNIT} && networkd-restart && ip addr add ${FIP}/32 dev eth0`,
    );
    expect(unit.status, unit.stderr).toBe(0);
    expect(addresses('eth0')).toEqual([`${PRIMARY}/24`, `${FIP}/32`]);

    restartNetworkd();
    expect(addresses('eth0')).toEqual([`${PRIMARY}/24`]);
    expect(addresses('wg0')).toEqual(['10.99.0.1/30']);
  });

  it('the boot block makes networkd the owner, and the address stays through restarts', () => {
    const r = boot();
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain(`Floating IP ${FIP} bound on eth0 by systemd-networkd (${DROPIN})`);
    expect(sh(`cat ${DROPIN}`).stdout).toBe(`[Address]\nAddress=${FIP}/32\n`);
    expect(addresses('eth0')).toEqual([`${PRIMARY}/24`, `${FIP}/32`]);

    for (let i = 0; i < 2; i++) {
      restartNetworkd();
      expect(addresses('eth0')).toEqual([`${PRIMARY}/24`, `${FIP}/32`]);
    }
    // Nothing is left running to keep it there.
    expect(sh('ls /etc/systemd/system/*.service 2>/dev/null').stdout).toBe('');
  });

  it('fails the boot, naming the drop-in and the unit, when the address never appears', () => {
    // `ip` finds no address and `sleep` returns at once: the 30 s wait, unwaited.
    const r = boot('ip() { :; }; sleep() { :; }');
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(
      `FATAL: Floating IP ${FIP} is not on eth0 30 s after networkctl reload (drop-in ${DROPIN} for ${UNIT})`,
    );
  });
});
