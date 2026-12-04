/**
 * Census: every address or route a server is given by hand (`ip addr add`,
 * `ip route replace`), outside the daemon that configures its link.
 *
 * The incident (docs/decisions/2026-12-04-systemd-networkd-owns-the-hetzner-floating-ip.md): a Hetzner k8s master bound its
 * Floating IP, the address the domain points at, with `ip addr add`, and a
 * loop re-added it every 30 s if it was missing. systemd-networkd removes
 * every address it did not configure from a link it manages when it restarts,
 * and unattended-upgrades restarts it after a libc or systemd update: public
 * ingress was dead for up to 30 s with every node Ready. The address is now
 * one networkd configures (_hetzner-floating-ip.sh), and the loop is gone.
 * tests/integration/docker/floating-ip-networkd.test.ts proves both halves on
 * a real networkd.
 *
 * A keeper loop cannot exist without a hand-add to repeat, so one walk covers
 * both: each hand-add left is listed here with who owns the address and why a
 * networkd restart does not take it.
 */
import { relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { k8sBootScripts } from '../../_shared/k3s-boot-scripts.js';
import { REPO_ROOT, readRepoFile, sourceFiles, stripComments } from '../../_shared/source-files.js';

const HAND_ADD = /\bip\s+(?:-\S+\s+)*(addr|address|route)\s+(add|replace|change)\b/g;

const OWNED: Record<string, { adds: string[]; why: string }> = {
  'carbon/cloud-init/k3s/_private-net-guard.sh': {
    adds: ['route replace', 'addr add'],
    why:
      "The Hetzner private NIC. hc-utils' DHCP client owns its address, and a networkd " +
      'restart leaves it (measured 2026-12-04 on a hetzner/k8s node). The guard pins it by ' +
      'hand only after that client has lost its lease and will not get one back.',
  },
  'src/lib/deploy/wireguard.js': {
    adds: ['addr add'],
    why:
      'wg0, a link the same command sequence creates and networkd has no unit for: networkd ' +
      'leaves an unmanaged link alone. A boot oneshot rebuilds it, with no loop.',
  },
};

/** The hand-adds in a file's code, comments left out. */
function handAdds(path: string): string[] {
  const text = readRepoFile(path);
  const code = path.endsWith('.js')
    ? stripComments(text)
    : text
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n');
  return Array.from(code.matchAll(HAND_ADD), (m) => `${m[1]} ${m[2]}`);
}

describe('addresses and routes added by hand', () => {
  it('are only the ones listed with their owner', () => {
    const files = [
      ...sourceFiles(`${REPO_ROOT}/carbon/cloud-init`),
      ...sourceFiles(`${REPO_ROOT}/src`, { exts: ['.js'] }),
    ].map((file) => relative(REPO_ROOT, file));
    expect(files.length).toBeGreaterThan(100);
    const found = Object.fromEntries(
      files.map((file) => [file, handAdds(file)]).filter(([, adds]) => adds.length > 0),
    );
    expect(
      found,
      'An address added by hand on a link systemd-networkd manages goes at its next restart. ' +
        'Give it to networkd (a drop-in, as _hetzner-floating-ip.sh does), or list it in OWNED ' +
        'with who owns the address.',
    ).toEqual(Object.fromEntries(Object.entries(OWNED).map(([file, { adds }]) => [file, adds])));
  });

  it('no k8s master binds an address by hand outside a heredoc it installs', async () => {
    // The user data as a node gets it. The private-NIC guard's hand-add is
    // inside the script it writes to disk, which runs only on a lost lease.
    const masters = (await k8sBootScripts()).filter(({ role }) => role === 'master');
    expect(masters.length).toBeGreaterThanOrEqual(5);
    for (const { provider, userData } of masters) {
      const top = userData.replace(/<< *'?(\w+)'?\n[\s\S]*?\n\1\n/g, '\n');
      expect(top.match(HAND_ADD), provider).toBeNull();
    }
  });
});

describe('the Hetzner Floating IP is an address systemd-networkd owns', () => {
  it('the master writes a drop-in for the unit networkd names, reloads, and installs no keeper', async () => {
    const master = await HetznerProvider.getK8sMasterUserData({
      k3s_version: 'v1.37.2+k3s1',
      k3s_token: 'deadbeefcafe1234567890abcdef',
      cluster_name: 'acme-prod',
      disable_traefik: 'true',
      floating_ip: '203.0.113.10',
      project_name: 'acme',
    });
    expect(master).toContain(
      "networkctl status eth0 2>/dev/null | sed -n 's/^ *Network File: *//p'",
    );
    expect(master).toContain(
      'FIP_DROPIN="/etc/systemd/network/$(basename "$FIP_UNIT").d/10-floating-ip.conf"',
    );
    expect(master).toContain(
      `printf '[Address]\\nAddress=%s/32\\n' "203.0.113.10" > "$FIP_DROPIN"`,
    );
    expect(master).toContain('\nnetworkctl reload\n');
    // Bound before k3s installs with it as a TLS SAN.
    expect(master.indexOf('networkctl reload')).toBeLessThan(master.indexOf('--tls-san'));
    expect(master).not.toMatch(/floating-ip\.service|re-added/);
    // The one unit a Hetzner master installs itself is the private-NIC guard.
    expect(
      Array.from(master.matchAll(/\/etc\/systemd\/system\/([\w.-]+\.service)/g), (m) => m[1]),
    ).toEqual(['vibecarbon-private-net.service']);
  });
});
