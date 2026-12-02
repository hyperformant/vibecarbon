import { describe, expect, it } from 'vitest';
import { completionSummaryLines, entryIpFor } from '../../../src/lib/deploy/completion-summary.js';
import { k8sHaSideNode } from '../../../src/lib/deploy/effects/k8s-ha.js';
import { k8sClusterNodes, primaryNodeOf } from '../../../src/lib/deploy/orchestrator.js';

/** The serving node's entry IP, from the nodes a deploy result lists. */
const entryOf = (nodes: Array<Record<string, unknown>>) => entryIpFor(primaryNodeOf({ nodes }));
const where = { region: 'nbg1', serverType: 'cx23' };

// Without a domain the deploy used to end on "complete!" with the server IP
// long scrolled away. The closing note must always say where the site lives.
describe('entryIpFor', () => {
  it('uses the lone VPS for compose', () => {
    expect(entryOf([{ name: 'master', ip: '1.1.1.1' }])).toBe('1.1.1.1');
  });
  it('uses the primary for compose-HA', () => {
    expect(
      entryOf([
        { role: 'standby', name: 'standby', ip: '3.3.3.3' },
        { role: 'primary', name: 'primary', ip: '2.2.2.2' },
      ]),
    ).toBe('2.2.2.2');
  });
  it('prefers the floating IP for k8s', () => {
    expect(
      entryOf(
        k8sClusterNodes({ masterIp: '1.1.1.1', floatingIp: '9.9.9.9', dbIp: '1.1.1.2' }, where),
      ),
    ).toBe('9.9.9.9');
  });
  it('prefers the primary floating IP for k8s-HA', () => {
    expect(
      entryOf([
        k8sHaSideNode('primary', { masterIp: '1.1.1.1', floatingIp: '9.9.9.9' }, 'nbg1'),
        k8sHaSideNode('standby', { masterIp: '2.2.2.1', floatingIp: '8.8.8.8' }, 'hel1'),
      ]),
    ).toBe('9.9.9.9');
  });
  it('uses the master for a k8s cluster without a floating IP (DigitalOcean)', () => {
    expect(entryOf(k8sClusterNodes({ masterIp: '1.1.1.1' }, where))).toBe('1.1.1.1');
    expect(
      entryOf([
        k8sHaSideNode('primary', { masterIp: '1.1.1.1' }, 'nyc3'),
        k8sHaSideNode('standby', { masterIp: '2.2.2.1' }, 'sfo3'),
      ]),
    ).toBe('1.1.1.1');
  });
  it('returns null when nothing is known', () => {
    expect(entryOf([])).toBeNull();
    expect(entryIpFor(undefined)).toBeNull();
  });
});

describe('completionSummaryLines', () => {
  const servers = [{ name: 'master', ip: '178.156.217.45' }];

  it('links the bare IP over http when no domain is set (manual DNS fallback)', () => {
    const lines = completionSummaryLines({
      environment: 'prod',
      domain: null,
      dnsProvider: 'manual',
      entryIp: '178.156.217.45',
      servers,
    });
    expect(lines[0]).toBe('Open:     http://178.156.217.45');
    expect(lines.join('\n')).toContain('no domain yet');
    expect(lines.join('\n')).not.toContain('A record');
  });

  it('asks for an A record when the domain uses manual DNS', () => {
    const text = completionSummaryLines({
      environment: 'prod',
      domain: 'app.example.com',
      dnsProvider: 'manual',
      entryIp: '178.156.217.45',
      servers,
    }).join('\n');
    expect(text).toContain('Open:     https://app.example.com');
    expect(text).toContain('A record   app.example.com  →  178.156.217.45');
  });

  it('skips the A-record step when a DNS provider manages the zone', () => {
    const text = completionSummaryLines({
      environment: 'prod',
      domain: 'app.example.com',
      dnsProvider: 'cloudflare',
      entryIp: '178.156.217.45',
      servers,
    }).join('\n');
    expect(text).toContain('https://app.example.com');
    expect(text).not.toContain('A record');
  });

  it('lists every server for HA tiers', () => {
    const text = completionSummaryLines({
      environment: 'prod',
      domain: 'app.example.com',
      dnsProvider: 'hetzner',
      entryIp: '2.2.2.2',
      servers: [
        { name: 'primary', ip: '2.2.2.2' },
        { name: 'standby', ip: '3.3.3.3' },
      ],
    }).join('\n');
    expect(text).toContain('primary   2.2.2.2');
    expect(text).toContain('standby   3.3.3.3');
  });

  it('always ends with next-step commands for the environment', () => {
    const lines = completionSummaryLines({
      environment: 'staging',
      domain: null,
      dnsProvider: 'manual',
      entryIp: '1.1.1.1',
      servers,
    });
    expect(lines.at(-2)).toMatch(/^vibecarbon status staging/);
    expect(lines.at(-1)).toMatch(/^vibecarbon diagnose staging/);
  });
});
