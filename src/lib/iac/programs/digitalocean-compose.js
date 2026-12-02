import * as digitalocean from '@pulumi/digitalocean';
import * as pulumi from '@pulumi/pulumi';
import {
  DigitalOceanProvider,
  encodeLabels,
  transliterateToAscii,
} from '../../providers/digitalocean.js';
import { loadComposeUserData } from '../compose-cloud-init.js';
import { serverResourceOptions } from '../create-timeout.js';
import { requireOperatorCidrs, sshKeyIdOutput, stackIdentity } from '../program-inputs.js';

// DO's user-data delivery pipeline double-encodes non-ASCII (RCA
// 2026-07-25, droplet evidence: a rendered em-dash — UTF-8 `E2 80 94` —
// arrived on the droplet as `C3 A2 C2 80 C2 94`, i.e. the UTF-8 bytes were
// reinterpreted as Latin-1 and re-encoded to UTF-8 a second time). Decoded,
// that sequence contains U+0080, a C1 control character the YAML spec
// forbids anywhere, including comments — DO's cloud-init (PyYAML) rejects
// the ENTIRE #cloud-config part with SCHEMA_ERROR, silently dropping the
// Docker install steps and the ready-marker. b257af8's byte-fidelity pin
// proved this repo's read -> splice -> Droplet-userData-input pipeline
// emits clean, single-encoded UTF-8 throughout, so the mangling happens
// downstream — most likely the vendored @pulumi/digitalocean /
// terraform-bridge marshaling layer, or DO's own user-data ingestion —
// neither of which is reachable or fixable from this repo.
//
// The durable sidestep, correct regardless of which downstream layer is
// responsible: never hand DO user-data any non-ASCII byte in the first
// place. ASCII-only output is the wire contract for DO user-data. Known
// typography used in the shared cloud-init template is transliterated
// explicitly (the map in providers/cloud-init-ascii.js, shared with
// Scaleway); anything else non-ASCII (unexpected today — the shared file is
// maintained outside this program) falls back to '?' rather than risk
// shipping bytes the downstream pipeline can mangle into invalid YAML. The
// Hetzner path is untouched: its user-data goes to the Hetzner API directly
// with no observed mangling, so byte-identity there is preserved.

/**
 * This provider's compose-tier boot user-data: the shared one
 * (loadComposeUserData) transliterated to pure ASCII, see the RCA above for
 * why. Single source of truth for BOTH this module's own Pulumi program
 * (buildDigitalOceanComposeProgram, below) and
 * DigitalOceanProvider.getComposeUserData (the scale/replacement path's
 * direct createServer() call, providers/digitalocean.js).
 * @returns {string}
 */
export function loadDoComposeUserData() {
  return transliterateToAscii(loadComposeUserData());
}

/**
 * @typedef {Object} ComposeStackConfig
 * @property {string} projectName
 * @property {string} environment
 * @property {string} sshPublicKey
 * @property {string} [existingSshKeyId]
 * @property {string} location
 * @property {string} serverType
 * @property {Record<string,string>} [labels]
 * @property {string[]} [allowedSshIps]
 * @property {string} [replicationPeerIp] compose-ha: the peer server's public
 *                                       IPv4, as recorded (replicationPeerIpFor)
 */

/**
 * @param {ComposeStackConfig} config
 * @returns {() => Promise<Record<string, unknown>>}
 */
export function buildDigitalOceanComposeProgram(config) {
  const { name, labels } = stackIdentity(config);
  requireOperatorCidrs(config);
  const allowedSshIps = config.allowedSshIps;
  const userData = loadDoComposeUserData();
  // compose-ha: the WireGuard replication rule (UDP 51821 from the peer
  // server), as digitalocean-k8s.js declares it: field for field
  // DigitalOceanProvider.buildReplicationFirewallRules's rule, last, where
  // REST appends it (tests/unit/iac/k8s-firewall-round-trip-census.test.ts).
  // None until the peer is on record: the deploy's REST step opens it then.
  const replicationRules = config.replicationPeerIp
    ? [
        {
          protocol: 'udp',
          portRange: '51821',
          sourceAddresses: [`${config.replicationPeerIp}/32`],
        },
      ]
    : [];

  return async () => {
    // SshKey has no tags/labels input in @pulumi/digitalocean (DO's SSH-key
    // API is untaggable — see DigitalOceanProvider.createSSHKey, B3, which
    // posts no tags field either).
    let sshKeyId; // frozen-contract shape: string | Output<string>
    let sshKeyIdForDroplet; // Droplet.sshKeys wants Input<string>[] too — see below
    if (config.existingSshKeyId) {
      sshKeyId = config.existingSshKeyId;
      sshKeyIdForDroplet = config.existingSshKeyId;
    } else {
      // Name includes region so parallel or re-deploys across regions don't
      // collide in DigitalOcean's account-wide SSH-key namespace.
      const sshKey = new digitalocean.SshKey('ssh-key', {
        name: `${name}-${config.location}-key`,
        publicKey: config.sshPublicKey,
      });
      sshKeyId = sshKey.id;
      sshKeyIdForDroplet = sshKey.id;
    }

    const droplet = new digitalocean.Droplet(
      'server',
      {
        name,
        region: config.location,
        size: config.serverType,
        // Plain Ubuntu LTS: see the module doc comment for why this isn't
        // a docker-preinstalled marketplace image yet (Step 1 parity note).
        image: DigitalOceanProvider.OS_IMAGE,
        // Despite DO's REST API using numeric key IDs, @pulumi/digitalocean's
        // DropletArgs.sshKeys type is Input<string>[] — the TF-bridged
        // provider does its own string/id marshaling internally, so this
        // must NOT be parseInt'd (unlike dropletIds below, which the SDK
        // types as number[]).
        sshKeys: [sshKeyIdForDroplet],
        tags: encodeLabels({ ...labels, role: 'compose' }),
        userData: pulumi.secret(userData),
        // Skip DO's Droplet Console agent (44-68s of vendor cloud-init per boot).
        dropletAgent: false,
      },
      // Bounded create: a provider host that never finishes the create fails the
      // deploy at 15 minutes instead of holding it forever (see create-timeout.js).
      serverResourceOptions('digitalocean:index/droplet:Droplet'),
    );

    const firewall = new digitalocean.Firewall('firewall', {
      name: `${name}-firewall`,
      dropletIds: [droplet.id.apply((id) => Number.parseInt(id, 10))],
      inboundRules: [
        { protocol: 'tcp', portRange: '22', sourceAddresses: allowedSshIps },
        { protocol: 'tcp', portRange: '80', sourceAddresses: ['0.0.0.0/0', '::/0'] },
        { protocol: 'tcp', portRange: '443', sourceAddresses: ['0.0.0.0/0', '::/0'] },
        ...replicationRules,
      ],
      outboundRules: [
        { protocol: 'tcp', portRange: '1-65535', destinationAddresses: ['0.0.0.0/0', '::/0'] },
        { protocol: 'udp', portRange: '1-65535', destinationAddresses: ['0.0.0.0/0', '::/0'] },
        { protocol: 'icmp', destinationAddresses: ['0.0.0.0/0', '::/0'] },
      ],
    });

    return {
      serverIp: droplet.ipv4Address,
      serverId: droplet.id.apply((id) => String(id)),
      firewallId: firewall.id.apply((id) => String(id)),
      sshKeyId: sshKeyIdOutput(sshKeyId),
    };
  };
}
