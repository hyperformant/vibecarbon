import { describe, expect, it, vi } from 'vitest';
import {
  buildHetznerK8sProgram,
  networkZoneFor,
} from '../../../src/lib/iac/programs/hetzner-k8s.js';

const { created } = vi.hoisted(() => ({
  created: [] as Array<{ type: string; name: string; args: unknown; opts?: unknown }>,
}));
vi.mock('@pulumi/hcloud', async () =>
  (await import('../../_shared/pulumi-recorder.js')).recorderModule('hcloud', created),
);

// CD1: networkZone moved from shared deploy/utils.js into the Pulumi program
// itself — it's now derived at the single consumption site (the
// NetworkSubnet's `networkZone`, hetzner-k8s.js ~:113) from `config.location`
// instead of being computed by two producers (k3s.js deploy path,
// scale-plan.js scale path) and passed in as a config field. Deriving inside
// the program makes deploy/scale agreement structural instead of
// convention — there is exactly one place location maps to a zone.
//
// This relocates the coverage that used to live in
// tests/unit/lib/scale-plan.test.ts under
// "networkZoneFor (shared deploy/scale derivation)": both the
// location→zone mapping table and the regression guard against a
// hardcoded literal (2026-07-10: a US-region scale against an eu-central
// subnet plans an impossible replacement). The hardcode class of bug is now
// impossible by construction — the blocking grep gate for CD1 confines
// networkZoneFor to this module, so there is nowhere else for a second,
// possibly-drifted derivation to live.
describe('networkZoneFor (Pulumi-program-local derivation)', () => {
  it('maps representative Hetzner locations to their private-network zone', () => {
    expect(networkZoneFor('fsn1')).toBe('eu-central');
    expect(networkZoneFor('nbg1')).toBe('eu-central');
    expect(networkZoneFor('hel1')).toBe('eu-central');
    expect(networkZoneFor('ash')).toBe('us-east');
    expect(networkZoneFor('hil')).toBe('us-west');
    expect(networkZoneFor('sin')).toBe('ap-southeast');
  });

  it('falls back to eu-central for an unknown location', () => {
    expect(networkZoneFor('unknown-loc')).toBe('eu-central');
  });

  // REGRESSION 2026-07-10 (mirrored from the retired scale-plan.test.ts
  // tripwire): a US-region cluster against an eu-central subnet plans an
  // impossible replacement. The program's own subnet must carry the zone of
  // the location it is built in.
  it('REGRESSION 2026-07-10: the NetworkSubnet takes the zone of the location, never a hardcoded eu-central', async () => {
    created.length = 0;
    await buildHetznerK8sProgram({
      projectName: 'p',
      environment: 'e',
      sshPublicKey: 'ssh-ed25519 AAAA',
      location: 'ash',
      labels: {},
      allowedSshIps: ['203.0.113.7/32'],
      allowedK8sApiIps: ['203.0.113.7/32'],
      k3sVersion: 'v1.31.0+k3s1',
      masterServerType: 'cpx21',
      dbServerType: 'cpx21',
      workerServerType: 'cpx21',
      minWorkers: 1,
      k3sToken: 'SENTINEL-k3s-token',
    })();
    const subnets = created.filter((r) => r.type === 'hcloud.NetworkSubnet');
    expect(subnets).toHaveLength(1);
    expect((subnets[0].args as { networkZone?: string }).networkZone).toBe('us-east');
  });
});
