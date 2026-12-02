/**
 * The values every provider shares, pinned on each registered provider: the
 * cloud-init ready budget, and the port a firewall rule carries on the wire.
 *
 * The operator ports (22, 6443) and the retired database ports (5432, 6543)
 * are pinned by what each provider sends: hetzner-operator-firewall.test.ts,
 * digitalocean-methods.test.ts and operator-firewall-db-port-scrub.test.ts.
 * This file holds what those leave out: the budget on all five, the
 * WireGuard rule each provider builds, byte for byte, and Scaleway's ports
 * as the numbers its API lists and takes.
 */
import { describe, expect, it } from 'vitest';
import { WG_PORT } from '../../../src/lib/deploy/wireguard.js';
import { PROVIDERS } from '../../../src/lib/providers/index.js';

const PEER = '198.51.100.20';

// The firewall object findFirewallByName returns, holding `rules`.
const FIREWALL: Record<string, (rules: object[]) => object> = {
  hetzner: (rules) => ({ id: 1, rules }),
  digitalocean: (rules) => ({ id: 'fw', inbound_rules: rules }),
  linode: (rules) => ({ id: 1, rules: { inbound: rules, outbound: [] } }),
  vultr: (rules) => ({ id: 'grp', rules }),
  scaleway: (rules) => ({ id: 'sg', zone: 'fr-par-1', rules }),
};

// The peer's rule as each provider builds it. A port is a string on four
// APIs and a number on Scaleway's: JSON keeps the difference.
const PEER_RULE: Record<string, string> = {
  hetzner:
    '{"direction":"in","protocol":"udp","port":"51821","source_ips":["198.51.100.20/32"],"destination_ips":[]}',
  digitalocean: '{"protocol":"udp","ports":"51821","sources":{"addresses":["198.51.100.20/32"]}}',
  linode:
    '{"label":"wg-replication","action":"ACCEPT","protocol":"UDP","ports":"51821","addresses":{"ipv4":["198.51.100.20/32"]}}',
  vultr:
    '{"ip_type":"v4","subnet":"198.51.100.20","subnet_size":32,"protocol":"udp","port":"51821","notes":"wg-replication"}',
  scaleway:
    '{"action":"accept","protocol":"UDP","direction":"inbound","ip_range":"198.51.100.20/32","dest_port_from":51821,"dest_port_to":51821}',
};

// biome-ignore lint/suspicious/noExplicitAny: provider classes share BaseProvider's contract
const registry = PROVIDERS as Record<string, any>;

describe('the tables cover every registered provider', () => {
  it.each([
    ['FIREWALL', FIREWALL],
    ['PEER_RULE', PEER_RULE],
  ])('%s', (_name, table) => {
    expect(Object.keys(table).sort()).toEqual(Object.keys(PROVIDERS).sort());
  });
});

describe.each(Object.keys(PROVIDERS))('%s', (id) => {
  it('waits 600 s for cloud-init: every provider installs Docker at first boot', () => {
    expect(registry[id].CLOUD_INIT_READY_TIMEOUT_MS).toBe(600_000);
  });

  it('builds the WireGuard peer rule with the recorded bytes', () => {
    const rules = new registry[id]('tok').buildReplicationFirewallRules(FIREWALL[id]([]), PEER);
    expect(JSON.stringify(rules)).toBe(`[${PEER_RULE[id]}]`);
  });

  it("opens the port the tunnel listens on (wireguard.js's WG_PORT)", () => {
    const rule = JSON.parse(PEER_RULE[id]);
    const port = rule.port ?? rule.ports ?? rule.dest_port_from;
    expect(Number(port)).toBe(WG_PORT);
  });
});

describe('Scaleway ports are numbers', () => {
  const rule = (protocol: string, port: number | string, ip_range = '0.0.0.0/0') => ({
    id: `r-${port}`,
    action: 'accept',
    protocol,
    direction: 'inbound',
    ip_range,
    dest_port_from: port,
    dest_port_to: port,
  });
  const strip = ({ id: _id, ...rest }: ReturnType<typeof rule>) => rest;
  const peerRule = JSON.parse(PEER_RULE.scaleway);
  const build = (rules: object[]) =>
    new registry.scaleway('tok').buildReplicationFirewallRules(FIREWALL.scaleway(rules), PEER);

  // buildReplicationFirewallRules moves the operator-locked rules after
  // every other. A rule on 22 or 6443 that stayed where it was listed would
  // mean OPERATOR_LOCKED_PORTS no longer holds the number the API returns.
  it('a rule listed on the number 22 or 6443 is operator-locked', () => {
    const ssh = rule('TCP', 22, '9.9.9.9/32');
    const api = rule('TCP', 6443, '9.9.9.9/32');
    const web = rule('TCP', 443);
    expect(build([ssh, api, web])).toEqual([strip(web), peerRule, strip(ssh), strip(api)]);
  });

  it('a port listed as a string is read as its number', () => {
    const ssh = rule('TCP', '22', '9.9.9.9/32');
    const web = rule('TCP', 443);
    expect(build([ssh, web])).toEqual([strip(web), peerRule, strip(ssh)]);
  });

  it('a UDP rule on 22 is not operator-locked, and neither is TCP 2222', () => {
    const udp = rule('UDP', 22);
    const other = rule('TCP', 2222);
    const ssh = rule('TCP', 22, '9.9.9.9/32');
    expect(build([ssh, udp, other])).toEqual([strip(udp), strip(other), peerRule, strip(ssh)]);
  });
});
