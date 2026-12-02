/**
 * `vibecarbon status`'s held-IP rows (formatAddressLines). A Hetzner, Linode
 * or Scaleway k8s cluster takes traffic at a floating IP, which the record
 * names; a DigitalOcean or Vultr cluster takes it at its master's own address
 * and records none.
 */
import { describe, expect, it } from 'vitest';
import { formatAddressLines } from '../../../src/status.js';

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI stripping for assertions
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
const lines = (envConfig: object) => formatAddressLines(envConfig).map(strip);

describe('formatAddressLines', () => {
  it('DigitalOcean and Vultr: no floating IP on record, no row', () => {
    for (const provider of ['digitalocean', 'vultr']) {
      expect(lines({ provider, ingressIp: '198.51.100.7' }), provider).toEqual([]);
    }
  });

  it('Hetzner, Linode and Scaleway: the floating IP is the ingress', () => {
    for (const provider of ['hetzner', 'linode', 'scaleway']) {
      expect(lines({ provider, floatingIp: '203.0.113.9' }), provider).toEqual([
        'Floating IP    203.0.113.9',
      ]);
    }
    expect(lines({ provider: 'hetzner' })).toEqual([]);
  });
});
