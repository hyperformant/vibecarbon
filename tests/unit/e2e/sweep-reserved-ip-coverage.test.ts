/**
 * The safety-net sweep must LOOK for reserved IPs: they bill while
 * unassigned and survive their server's deletion, so a failed destroy strands
 * one only this sweep catches. A hardcoded `floatingIps: 0` once reported
 * "never looked" as "found none" after linode-k8s.js began minting them
 * (digitalocean-k8s.js did until 2026-11; older DO clusters still hold one).
 * DigitalOcean and Linode tag none, so an unassigned one is REPORTED and the
 * sweep marked incomplete, never deleted: it could be someone's production
 * address. Vultr has no reserved-IP pass while both its flags say no program
 * makes one, and the census pins that absence to them.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';

const sweep = (p: string) =>
  readFileSync(fileURLToPath(new URL(`../../e2e/utils/sweep-${p}.ts`, import.meta.url)), 'utf8');
// Comment-ONLY lines: a naive `//` stripper eats the `//` in https:// too.
const code = (p: string) =>
  sweep(p)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const K8S_IP_PROVIDERS = ['digitalocean', 'linode'];

describe('reserved-IP sweep coverage', () => {
  it('no sweep still claims reserved IPs are never provisioned', () => {
    // The exact stale comment that caused this. Its return would mean the
    // counter went back to asserting a fact that is no longer true.
    for (const p of [...K8S_IP_PROVIDERS, 'vultr', 'scaleway']) {
      expect(sweep(p), `${p}: the stale never-provisioned claim is back`).not.toMatch(
        /reserved IPs are never provisioned/i,
      );
    }
  });

  it('Vultr looks for no reserved IP only while no Vultr program makes one', () => {
    // Either flag turning true means a Vultr program mints a billing address
    // again: this fails until the sweep has a pass that reaps it.
    expect(VultrProvider.K8S_FLOATING_IP).toBe(false);
    expect(VultrProvider.COMPOSE_FLOATING_IP).toBe(false);
    expect(code('vultr')).not.toMatch(/reserved[_-]?ips/i);
    // And it says why, rather than counting a class it never looked at.
    expect(code('vultr')).not.toMatch(/\['reserved-ips', 'floatingIps'\]/);
    expect(sweep('vultr')).toMatch(/No reserved-IP pass: no Vultr program makes one/);
  });
});
