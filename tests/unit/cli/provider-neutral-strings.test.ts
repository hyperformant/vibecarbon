/**
 * R9 pass (task A6) — user-visible provider strings derive from Provider
 * statics instead of hardcoded "Hetzner" literals, plus the two new
 * provider gates (console hetzner-only, diagnose hcloud section).
 *
 * Hetzner behavior stays byte-identical everywhere EXCEPT these sanctioned
 * deviations. 2-4 are pinned below; 1, 5 and 6 run the real code against a
 * fake provider in provider-name-hints.test.ts:
 *   1. scale.js pricing line: "Current Hetzner pricing" -> "Current Hetzner
 *      Cloud pricing" (Provider.NAME is 'Hetzner Cloud', not 'Hetzner').
 *   2. destroy.js SPEC teardown bullets: "Hetzner servers/volumes/
 *      firewalls/SSH keys" -> "Hetzner Cloud ..." (same NAME expansion).
 *   3. shell.js welcome-banner "Try:" hint: conditionally drops the
 *      "hcloud server list" segment for a non-Hetzner provider.
 *   4. console.js: new loud failure for a non-Hetzner provider (previously
 *      unconditional Hetzner-only behavior with no gate at all).
 *   5. destroy.js console-hint sites (deleteStateBucket, deleteAppBucketEffect,
 *      the firewall-leak hint, the k8s manual-cleanup hint, the
 *      deferred-volume hint) and the orphan-token error: "...the Hetzner console" -> "...the Hetzner Cloud
 *      console" / "No Hetzner API token found..." -> "No Hetzner Cloud API
 *      token found..." (same NAME expansion, plus TOKEN_ENV interpolation).
 *   6. scale.js register-ssh-key spinner: "Registering SSH key with
 *      Hetzner..." -> "Registering SSH key with ${Provider.NAME}..." (this
 *      one was a genuine straggler, missed by the original R9 pass and
 *      caught fixing the DO createSSHKey fingerprint-recovery regression —
 *      see digitalocean-methods.test.ts's createSSHKey describe block).
 *
 * 'digitalocean' is used as the non-Hetzner probe id throughout, even though
 * it IS registered in PROVIDERS (see tests/unit/providers/registry.test.ts).
 * Every assertion here only exercises provider-ID-level logic (providerIdFor,
 * or the small pure helpers each gated command exports) — never
 * providerFor()/getProviderClass() — because the gates under test are
 * deliberately id-only (see the docblocks in console.js/diagnose.js): they
 * only need the id to build their message, so reading it directly is
 * simpler and more robust than resolving a provider class they never use.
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
