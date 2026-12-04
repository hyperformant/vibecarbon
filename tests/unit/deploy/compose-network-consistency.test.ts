import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../_shared/source-files.js';

// The vibecarbon-network subnet pin lives in the base compose file: a file
// set without the overlay that pinned it saw a different network, and Docker
// failed recreating it mid-op (`has active endpoints`).
//
// The subnet derives from ${DEV_SUBNET_PREFIX} (`vibecarbon up` writes it when
// the default /24 is taken), so two projects on one daemon do not overlap.
// That expression, name and default, must be identical in the base subnet,
// the observability Traefik ipv4_address and GF_AUTH_PROXY_WHITELIST, or
// subsets diverge again or Grafana trusts the wrong IP.
const BASE = join(REPO_ROOT, 'carbon/docker-compose.yml');
const OBS = join(REPO_ROOT, 'services/observability/compose/docker-compose.yml');
// biome-ignore lint/suspicious/noTemplateCurlyInString: literal compose ${VAR:-default} placeholder, not a JS template
const PREFIX_EXPR = '${DEV_SUBNET_PREFIX:-172.30.0}';

// Extract the top-level `networks:` block (a column-0 `networks:` key up to the
// next column-0 key or EOF) so an `ipv4_address` inside a service block doesn't
// count as a network-level definition.
function topLevelNetworksBlock(content: string): string {
  const lines = content.split('\n');
  const start = lines.findIndex((l) => /^networks:\s*$/.test(l));
  if (start === -1) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

describe('vibecarbon-network is defined consistently across compose overlay subsets', () => {
  it('pins the IPAM subnet in the BASE compose file via the shared prefix expression', () => {
    const net = topLevelNetworksBlock(readFileSync(BASE, 'utf-8'));
    expect(net).toContain('vibecarbon-network');
    expect(net).toContain('ipam');
    expect(net).toContain(`${PREFIX_EXPR}.0/24`);
  });

  it('does NOT define the subnet in the observability overlay (would diverge from base)', () => {
    // The overlay may still set Traefik's `ipv4_address` on the network inside
    // its service block, but it must NOT define the network's IPAM subnet —
    // that lives in base so ops which omit this overlay resolve the identical
    // network and never trigger a recreate.
    const net = topLevelNetworksBlock(readFileSync(OBS, 'utf-8'));
    expect(net).not.toContain('subnet');
  });

  it("derives Traefik's static IP and Grafana's auth-proxy whitelist from the SAME prefix", () => {
    const obs = readFileSync(OBS, 'utf-8');
    expect(obs).toContain(`ipv4_address: ${PREFIX_EXPR}.10`);
    expect(obs).toContain(`GF_AUTH_PROXY_WHITELIST=${PREFIX_EXPR}.10`);
  });

  it('uses one identical DEV_SUBNET_PREFIX default everywhere', () => {
    for (const file of [BASE, OBS]) {
      const content = readFileSync(file, 'utf-8');
      const defaults = [...content.matchAll(/\$\{DEV_SUBNET_PREFIX:-([^}]+)\}/g)].map((m) => m[1]);
      expect(defaults.length).toBeGreaterThan(0);
      for (const d of defaults) expect(d).toBe('172.30.0');
    }
  });

  it('leaves no literal subnet octets that bypass the prefix expression', () => {
    // A hardcoded 172.30.x address in either file would silently detach from
    // the env-derived subnet the moment `up` writes a non-default prefix.
    for (const file of [BASE, OBS]) {
      const lines = readFileSync(file, 'utf-8').split('\n');
      const literals = lines.filter(
        (l) => /172\.30\.\d+\.\d+/.test(l) && !l.trim().startsWith('#'),
      );
      expect(literals).toEqual([]);
    }
  });
});
