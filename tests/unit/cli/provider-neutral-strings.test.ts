/**
 * R9 pass (task A6) — user-visible provider strings derive from Provider
 * statics instead of hardcoded "Hetzner" literals, plus the two new
 * provider gates (console hetzner-only, diagnose hcloud section).
 *
 * Hetzner behavior stays byte-identical everywhere EXCEPT five sanctioned
 * deviations, each pinned below:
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
import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';
import { buildShellTryHint } from '../../../src/shell.js';
import { readRepoFile } from '../../_shared/source-files.js';

describe('scale.js pricing line — Provider.NAME + Provider.PRICING_URL (sanctioned deviation)', () => {
  const SCALE_SRC = readRepoFile('src/scale.js');

  it('both call sites interpolate Provider.NAME and Provider.PRICING_URL', () => {
    const pattern =
      /p\.note\(`Current \$\{Provider\.NAME\} pricing: \$\{link\(Provider\.PRICING_URL\)\}`, 'Cost'\)/g;
    expect(SCALE_SRC.match(pattern) || []).toHaveLength(2);
  });

  it('renders "Current Hetzner Cloud pricing: <url>" for Hetzner — not the old "Current Hetzner pricing"', () => {
    const rendered = `Current ${HetznerProvider.NAME} pricing: ${HetznerProvider.PRICING_URL}`;
    expect(rendered).toBe('Current Hetzner Cloud pricing: https://www.hetzner.com/cloud/');
  });
});

describe('scale.js SSH-key registration message — Provider.NAME interpolation (sanctioned deviation 6)', () => {
  const SCALE_SRC = readRepoFile('src/scale.js');

  it('interpolates Provider.NAME instead of a hardcoded "Hetzner" literal', () => {
    const pattern = /prep\.start\(`Registering SSH key with \$\{Provider\.NAME\}\.\.\.`\);/;
    expect(SCALE_SRC).toMatch(pattern);
  });

  it('renders "Registering SSH key with Hetzner Cloud..." for Hetzner — not the old "...with Hetzner..."', () => {
    expect(`Registering SSH key with ${HetznerProvider.NAME}...`).toBe(
      'Registering SSH key with Hetzner Cloud...',
    );
  });

  it('renders "Registering SSH key with DigitalOcean..." for DigitalOcean', () => {
    expect(`Registering SSH key with ${DigitalOceanProvider.NAME}...`).toBe(
      'Registering SSH key with DigitalOcean...',
    );
  });
});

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

describe('destroy.js console-hint + orphan-token strings — Provider.NAME/.TOKEN_ENV interpolation (sanctioned deviation)', () => {
  const DESTROY_SRC = readRepoFile('src/destroy.js');

  // deleteAppBucketEffect's no-credentials issue. It used to say "Run
  // `vibecarbon destroy` again", which cannot run: the environment has moved
  // to destroyedEnvironments by then.
  const appBucketNoCredentialsHint =
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserting the literal source-code ${Provider.NAME} placeholder, not a JS template
    'hint: `Empty it via the ${Provider.NAME} Object Storage console, then DeleteBucket; it keeps billing until removed.`,';

  it('interpolates Provider.NAME in the app bucket no-credentials hint, which names no rerun', () => {
    const occurrences = DESTROY_SRC.split(appBucketNoCredentialsHint).length - 1;
    expect(occurrences).toBe(1);
    expect(DESTROY_SRC).not.toContain('again with credentials configured');
  });

  // Was shared by the state-bucket and app-bucket error paths; the state bucket
  // is no longer deleted, so only deleteAppBucketEffect's error path remains.
  const emptyManuallyHint =
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserting the literal source-code ${Provider.NAME} placeholder, not a JS template
    'hint: `Empty manually via the ${Provider.NAME} Object Storage console, then DeleteBucket. Bucket continues to incur storage charges until deleted.`,';

  it('interpolates Provider.NAME at its one remaining call site (app bucket)', () => {
    const occurrences = DESTROY_SRC.split(emptyManuallyHint).length - 1;
    expect(occurrences).toBe(1);
  });

  it('renders "Empty manually via the Hetzner Cloud Object Storage console..." for Hetzner — not the old "...Hetzner Object Storage console..."', () => {
    const rendered = `Empty manually via the ${HetznerProvider.NAME} Object Storage console, then DeleteBucket. Bucket continues to incur storage charges until deleted.`;
    expect(rendered).toBe(
      'Empty manually via the Hetzner Cloud Object Storage console, then DeleteBucket. Bucket continues to incur storage charges until deleted.',
    );
  });

  it('the firewall-leak hint interpolates Provider.NAME', () => {
    expect(DESTROY_SRC).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserting the literal source-code ${Provider.NAME} placeholder, not a JS template
      'hint: `Delete it via the ${Provider.NAME} console, because a leaked firewall makes the next deploy fail with a name-already-in-use error.`,',
    );
  });

  it('renders "Delete it via the Hetzner Cloud console, ..." for Hetzner — not the old "...Hetzner console..."', () => {
    const rendered = `Delete it via the ${HetznerProvider.NAME} console, because a leaked firewall makes the next deploy fail with a name-already-in-use error.`;
    expect(rendered).toBe(
      'Delete it via the Hetzner Cloud console, because a leaked firewall makes the next deploy fail with a name-already-in-use error.',
    );
  });

  // The deferred-volume hint once sent every provider's user to
  // scripts/sweep-hetzner.js, a Hetzner-only script that is not in the npm
  // package. The console is the route on every provider.
  it('the deferred-volume hint interpolates Provider.NAME and names no repo script', () => {
    expect(DESTROY_SRC).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserting the literal source-code ${Provider.NAME} placeholder, not a JS template
      'hint: `Confirm no live cluster owns it, then delete it in the ${Provider.NAME} console (Volumes); it keeps billing until it is removed.`,',
    );
    expect(DESTROY_SRC).not.toContain('sweep-hetzner');
  });

  it('renders "... in the Vultr console (Volumes); ..." for Vultr', () => {
    const rendered = `Confirm no live cluster owns it, then delete it in the ${VultrProvider.NAME} console (Volumes); it keeps billing until it is removed.`;
    expect(rendered).toBe(
      'Confirm no live cluster owns it, then delete it in the Vultr console (Volumes); it keeps billing until it is removed.',
    );
  });

  it('both SSH-key leak hints interpolate Provider.NAME, with no em dash', () => {
    const sshKeyHint =
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserting the literal source-code ${Provider.NAME} placeholder, not a JS template
      "hint: `Delete it via the ${Provider.NAME} console, because a leaked key blocks the next deploy's key registration by name.`,";
    expect(DESTROY_SRC.split(sshKeyHint).length - 1).toBe(2);
    expect(DESTROY_SRC).not.toContain('console — a leaked key');
  });

  it('the k8s manual-cleanup hint interpolates Provider.NAME', () => {
    expect(DESTROY_SRC).toContain(
      // providerName is Provider.NAME, handed to settleFailedStackDestroys,
      // which says this once the sweeps and the second pass left something.
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserting the literal source-code ${dirLabel}/${providerName} placeholders, not a JS template
      '`You may need to manually clean up resources${dirLabel} in the ${providerName} console.`,',
    );
  });

  it('renders "You may need to manually clean up resources in the Hetzner Cloud console." for Hetzner (non-HA, empty dirLabel)', () => {
    const dirLabel = '';
    const rendered = `You may need to manually clean up resources${dirLabel} in the ${HetznerProvider.NAME} console.`;
    expect(rendered).toBe(
      'You may need to manually clean up resources in the Hetzner Cloud console.',
    );
  });

  it('the orphan-token error interpolates Provider.NAME and Provider.TOKEN_ENV', () => {
    expect(DESTROY_SRC).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserting the literal source-code ${orphanProvider.NAME}/${orphanProvider.TOKEN_ENV} placeholders, not a JS template
      "`No ${orphanProvider.NAME} API token found. Set ${orphanProvider.TOKEN_ENV} in your shell or the project's .env.local — cannot destroy orphan stacks.`,",
    );
  });

  it('renders "No Hetzner Cloud API token found. Set HETZNER_API_TOKEN..." for Hetzner — not the old "No Hetzner API token found..."', () => {
    const rendered = `No ${HetznerProvider.NAME} API token found. Set ${HetznerProvider.TOKEN_ENV} in your shell or the project's .env.local — cannot destroy orphan stacks.`;
    expect(rendered).toBe(
      "No Hetzner Cloud API token found. Set HETZNER_API_TOKEN in your shell or the project's .env.local — cannot destroy orphan stacks.",
    );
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
