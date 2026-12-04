/**
 * A Hetzner k8s node tells cloud-init to read its network settings once.
 * Read at every boot, they cost a DHCP exchange that races the public NIC's
 * rename and, on some boots, waits out a 30 s timeout before k3s starts
 * (docs/history.md, 2026-12-04). Measured on Hetzner only, so only Hetzner
 * scripts carry it.
 */
import { describe, expect, it } from 'vitest';
import { k8sBootScripts } from '../../_shared/k3s-boot-scripts.js';

const WRITE =
  "printf 'updates:\\n  network:\\n    when: [boot-new-instance, hotplug]\\n' > /etc/cloud/cloud.cfg.d/99-vibecarbon-network-once.cfg";

describe('cloud-init reads a Hetzner node network settings once', () => {
  it('on every Hetzner node role, before k3s installs, and on no other provider', async () => {
    const scripts = await k8sBootScripts();
    const hetzner = scripts.filter((s) => s.provider === 'hetzner');
    expect(hetzner.map((s) => s.role).sort()).toEqual(['db', 'master', 'worker']);
    for (const { role, userData } of hetzner) {
      expect(userData, role).toContain(WRITE);
      expect(userData.indexOf(WRITE), role).toBeLessThan(userData.indexOf('k3s_install '));
    }
    const others = scripts.filter((s) => s.provider !== 'hetzner' && s.userData.includes(WRITE));
    expect(others.map((s) => `${s.provider}/${s.role}`)).toEqual([]);
  });
});
