/**
 * HetznerProvider.buildReplicationFirewallRules: the pure rule computation
 * that opens the WireGuard port (udp/51821; 51820 is flannel-wg's, see
 * src/lib/deploy/wireguard.js) so the two database nodes reach each other
 * cross-cluster. deployK8sHA applies it to both clusters' firewalls with the
 * peer IP swapped. It takes the firewall object findFirewallByName returns,
 * not a rules array, so callers need not know where a provider keeps its
 * inbound rules; fixtures wrap rules as `{ rules: [...] }`, Hetzner's shape.
 */

import { describe, expect, it } from 'vitest';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';

const BASE_RULES = [
  { direction: 'in', protocol: 'tcp', port: '22', source_ips: ['0.0.0.0/0', '::/0'] },
  { direction: 'in', protocol: 'tcp', port: '443', source_ips: ['0.0.0.0/0', '::/0'] },
];

const provider = new HetznerProvider('test-token');

describe('HetznerProvider.buildReplicationFirewallRules', () => {
  it('appends the udp/51821 rule scoped to the peer /32 when absent', () => {
    const updated = provider.buildReplicationFirewallRules({ rules: BASE_RULES }, '203.0.113.7');
    expect(updated).not.toBeNull();
    expect(updated).toContainEqual({
      direction: 'in',
      protocol: 'udp',
      port: '51821',
      source_ips: ['203.0.113.7/32'],
      destination_ips: [],
    });
    // Untouched rules survive.
    expect(updated).toEqual(expect.arrayContaining(BASE_RULES));
  });

  it('returns null (no update needed) when the exact rule already exists', () => {
    const withRule = [
      ...BASE_RULES,
      {
        direction: 'in',
        protocol: 'udp',
        port: '51821',
        source_ips: ['203.0.113.7/32'],
        destination_ips: [],
      },
    ];
    expect(provider.buildReplicationFirewallRules({ rules: withRule }, '203.0.113.7')).toBeNull();
  });

  it('drops the stale tcp 5433/30432 replication-era rules but PRESERVES tcp/5432', () => {
    // 5432 is not in the stale set: the replication-era direct-5432 rule
    // this scrub once targeted never worked and predates every pre-release
    // rig still alive, and the reconcile only owns replication rules.
    const stale = [
      ...BASE_RULES,
      { direction: 'in', protocol: 'tcp', port: '5432', source_ips: ['198.51.100.1/32'] },
      { direction: 'in', protocol: 'tcp', port: '5433', source_ips: ['198.51.100.1/32'] },
      { direction: 'in', protocol: 'tcp', port: '30432', source_ips: ['198.51.100.1/32'] },
    ];
    const updated = provider.buildReplicationFirewallRules({ rules: stale }, '203.0.113.7');
    expect(updated?.some((r) => r.port === '5432')).toBe(true);
    expect(updated?.some((r) => r.port === '5433')).toBe(false);
    expect(updated?.some((r) => r.port === '30432')).toBe(false);
  });

  it('leaves tcp rules it does not own (5432/6543) untouched', () => {
    const withOtherRules = [
      ...BASE_RULES,
      { direction: 'in', protocol: 'tcp', port: '5432', source_ips: ['192.0.2.1/32'] },
      { direction: 'in', protocol: 'tcp', port: '6543', source_ips: ['192.0.2.1/32'] },
    ];
    const updated = provider.buildReplicationFirewallRules(
      { rules: withOtherRules },
      '203.0.113.7',
    );
    expect(updated?.filter((r) => r.port === '5432' || r.port === '6543')).toHaveLength(2);
  });

  it('replaces a udp/51821 rule for a different (stale) peer with the current one', () => {
    const stalePeer = [
      ...BASE_RULES,
      {
        direction: 'in',
        protocol: 'udp',
        port: '51821',
        source_ips: ['198.51.100.9/32'],
        destination_ips: [],
      },
    ];
    const updated = provider.buildReplicationFirewallRules({ rules: stalePeer }, '203.0.113.7');
    const replRules = updated?.filter((r) => r.protocol === 'udp' && r.port === '51821');
    expect(replRules).toEqual([expect.objectContaining({ source_ips: ['203.0.113.7/32'] })]);
  });
});
