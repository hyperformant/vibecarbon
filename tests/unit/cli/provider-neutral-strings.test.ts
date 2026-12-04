/**
 * User-visible provider strings come from Provider statics (NAME,
 * TOKEN_ENV), not "Hetzner" literals, plus two provider gates (console is
 * Hetzner-only, diagnose's hcloud section). Pinned here: destroy's SPEC
 * teardown bullets say "Hetzner Cloud ...", shell's "Try:" hint drops
 * "hcloud server list" off Hetzner, and console fails loudly off Hetzner.
 * The pricing line, destroy's console hints and orphan-token error, and the
 * register-ssh-key spinner run against a fake provider in
 * provider-name-hints.test.ts.
 *
 * 'digitalocean' is the non-Hetzner id. The gates are id-only (see
 * console.js/diagnose.js), so tests use providerIdFor and each command's
 * pure helpers, never providerFor()/getProviderClass().
 */
import { describe, expect, it } from 'vitest';
import { hetznerOnlyGateError } from '../../../src/console.js';
import { SPEC as DESTROY_SPEC } from '../../../src/destroy.js';
import { hcloudGateSkipNote } from '../../../src/diagnose.js';
import { buildShellTryHint } from '../../../src/shell.js';

describe('destroy.js SPEC — teardown bullets derive from Provider.NAME (sanctioned deviation)', () => {
  it('interpolates the provider name into all four resource bullets', () => {
    expect(DESTROY_SPEC.description).toContain('  • Hetzner Cloud servers and all data on them');
    expect(DESTROY_SPEC.description).toContain(
      '  • Hetzner Cloud volumes (orphaned PVCs from Kubernetes)',
    );
    expect(DESTROY_SPEC.description).toContain('  • Hetzner Cloud firewalls');
    expect(DESTROY_SPEC.description).toContain('  • Hetzner Cloud SSH keys (deployment keys only)');
  });

  it('leaves the non-provider bullet (Cloudflare) untouched, and deletes nothing at GitHub', () => {
    expect(DESTROY_SPEC.description).toContain('  • Cloudflare DNS records and health checks');
    expect(DESTROY_SPEC.description).not.toMatch(/• GitHub/);
    // True of every version: earlier ones did make a GitHub environment, and
    // destroy leaves it, and the cluster's deploy key, where they are.
    const said = DESTROY_SPEC.description.replace(/\s+/g, ' ');
    expect(said).toContain('GitHub is left alone: destroy changes nothing there.');
    expect(said).toContain('"vibecarbon flux <cluster>" deploy key');
    expect(said).not.toMatch(/makes no GitHub environment/);
    expect(DESTROY_SPEC.description).toMatch(/\n {2}gh repo deploy-key list(\n|$)/);
    expect(DESTROY_SPEC.description).toMatch(/\n {2}gh repo deploy-key delete <id>(\n|$)/);
    // The write side stays at GitHub too, and the help names every part of it.
    for (const left of [
      '"vibecarbon deploy branch" key',
      'vibecarbon-deploy environment',
      'ruleset on vibecarbon/deploy',
      'VIBECARBON_GITOPS',
    ]) {
      expect(said).toContain(left);
    }
  });
});

describe('shell.js welcome-banner "Try:" hint — hcloud-gated (sanctioned deviation)', () => {
  it('includes "hcloud server list" for the Hetzner provider — byte-identical to the pre-R9 static line', () => {
    expect(buildShellTryHint('hetzner')).toBe(
      'Try: kubectl get nodes -o wide   |   ssh root@<ip> journalctl -u k3s   |   hcloud server list',
    );
  });

  it('drops the hcloud-specific segment for a non-Hetzner provider', () => {
    expect(buildShellTryHint('digitalocean')).toBe(
      'Try: kubectl get nodes -o wide   |   ssh root@<ip> journalctl -u k3s',
    );
  });
});

describe('console.js — Hetzner-only gate (new: previously no gate existed)', () => {
  it('passes for an explicit hetzner envConfig (no error)', () => {
    expect(hetznerOnlyGateError({ provider: 'hetzner' })).toBeNull();
  });

  it('passes when envConfig has no provider field (default hetzner)', () => {
    expect(hetznerOnlyGateError(undefined)).toBeNull();
    expect(hetznerOnlyGateError({})).toBeNull();
  });

  it('fails loudly for a non-Hetzner provider, naming it in the message', () => {
    expect(hetznerOnlyGateError({ provider: 'digitalocean' })).toBe(
      'console is Hetzner-only today (VNC via Hetzner Cloud Console). Not supported for digitalocean.',
    );
  });
});

describe('diagnose.js — hcloud section skip note (new gate, provider-id-only — never throws on an unregistered provider)', () => {
  it('names the given provider id in the skip note', () => {
    expect(hcloudGateSkipNote('digitalocean')).toBe(
      'Skipping hcloud section, provider is digitalocean, not Hetzner.',
    );
  });
});
