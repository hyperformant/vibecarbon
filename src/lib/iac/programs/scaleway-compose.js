import * as pulumi from '@pulumi/pulumi';
import * as scaleway from '@pulumiverse/scaleway';
import {
  assertAsciiCloudInit,
  encodeLabels,
  ScalewayProvider,
  transliterateCloudInitToAscii,
} from '../../providers/scaleway.js';
import { loadComposeUserData } from '../compose-cloud-init.js';
import { serverResourceOptions } from '../create-timeout.js';
import { requireOperatorCidrs, stackIdentity } from '../program-inputs.js';
import { scalewayInboundRules } from './scaleway-k8s.js';

// SBS root-volume size: the static the REST replacement path derives its
// volume template from, so the two cannot differ.
const ROOT_VOLUME_GB = ScalewayProvider.COMPOSE_ROOT_VOLUME_GB;

/**
 * This provider's compose-tier boot user-data: the shared one
 * (loadComposeUserData) through Scaleway's ASCII step. RAW plain
 * text is also the WIRE encoding on Scaleway (no base64 leg anywhere), so
 * the transliterate-then-assert pipeline applies here at the single source
 * of truth for both consumers (this program and
 * ScalewayProvider.createServer's REST path): known typography in the
 * shared template's comments degrades deterministically to ASCII, anything
 * unmapped fails loudly (see the map's RCA in providers/scaleway.js).
 * @returns {string}
 */
export function loadScalewayComposeUserData() {
  return assertAsciiCloudInit(transliterateCloudInitToAscii(loadComposeUserData()));
}

/**
 * @typedef {Object} ComposeStackConfig
 * @property {string} projectName
 * @property {string} environment
 * @property {string} sshPublicKey
 * @property {string} [existingSshKeyId]
 * @property {string} location - Scaleway ZONE (fr-par-1 …)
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
export function buildScalewayComposeProgram(config) {
  const { name, labels } = stackIdentity(config);
  requireOperatorCidrs(config);
  const zone = config.location;
  const userData = loadScalewayComposeUserData();

  // The world-open web ports, on compose-ha the replication rule (UDP 51821
  // from the peer server), then SSH from the operator CIDRs (kept in
  // lockstep by applyOperatorCidrs' OPERATOR_LOCKED_PORTS): the order the
  // REST writers leave the group, which the provider compares in order, as
  // on k8s (tests/unit/iac/k8s-firewall-round-trip-census.test.ts).
  const inboundRules = scalewayInboundRules({
    allowedSshIps: config.allowedSshIps,
    replicationPeerIp: config.replicationPeerIp,
  });

  return async () => {
    // Project-level IAM SSH key — see the module header's dedicated-Project
    // doctrine. The frozen-contract sshKeyId output is THIS resource's id.
    let sshKeyId; // frozen-contract shape: string | Output<string>
    if (config.existingSshKeyId) {
      sshKeyId = config.existingSshKeyId;
    } else {
      const sshKey = new scaleway.iam.SshKey('ssh-key', {
        name: `${name}-${zone}-key`,
        publicKey: config.sshPublicKey.trim(),
      });
      sshKeyId = sshKey.id;
    }

    // Security group FIRST — the instance attaches at create time via
    // securityGroupId (no unfirewalled window). See the module header for
    // the stateful/zone-scope pins.
    const securityGroup = new scaleway.instance.SecurityGroup('firewall', {
      name: `${name}-firewall`,
      zone,
      stateful: true,
      inboundDefaultPolicy: 'drop',
      outboundDefaultPolicy: 'accept',
      inboundRules,
      tags: encodeLabels(labels),
    });

    // Flexible (routed) IPv4 — survives server replacement and gives the
    // frozen serverIp output a stable source. Tagged so the sweep's
    // flexible-IP arm can attribute ownership (IPs have no name field).
    // Pulumi's delete handles the release; the raw-API teardown path has
    // its own release step (ScalewayProvider.deleteServer step 5).
    const ip = new scaleway.instance.Ip('ip', {
      zone,
      type: 'routed_ipv4',
      tags: encodeLabels(labels),
    });

    const server = new scaleway.instance.Server(
      'server',
      {
        name,
        zone,
        type: config.serverType,
        // A marketplace label, not a UUID (ScalewayProvider.OS_IMAGE says why).
        image: ScalewayProvider.OS_IMAGE,
        securityGroupId: securityGroup.id,
        ipIds: [ip.id],
        // SBS root with EXPLICIT deleteOnTermination — never default-trusted
        // (terminate only detaches sbs_volume; see the module header).
        rootVolume: {
          // Provider ENUM VALUE — snake_case, and not subject to the camelCase
          // conversion Pulumi applies to property NAMES. `sbsVolume` reads
          // plausible next to `volumeType`/`sizeInGb` and is rejected at
          // provision time: "expected volume_type to be one of [... sbs_volume
          // ...], got sbsVolume" (CI run 31706718048).
          volumeType: 'sbs_volume',
          sizeInGb: ROOT_VOLUME_GB,
          deleteOnTermination: true,
        },
        // Plain text under the `cloud-init` user-data key (audit: the
        // key-value user-data store; no base64/gzip leg).
        userData: pulumi.secret({ 'cloud-init': userData }),
        tags: encodeLabels({ ...labels, role: 'compose' }),
      },
      // Bounded create: a provider host that never finishes the create fails the
      // deploy at 15 minutes instead of holding it forever (see create-timeout.js).
      serverResourceOptions('scaleway:instance/server:Server'),
    );

    // Zoned Pulumi resources carry COMPOSITE ids (`{zone}/{uuid}` — the
    // bridged TF provider's convention for zone-scoped resources). The
    // frozen outputs feed the provider's REST paths (destroy, scale,
    // status probes), which speak bare UUIDs — strip to the last segment.
    // iam.SshKey is global (bare UUID already); the strip is identity there.
    const bareId = (id) => String(id).split('/').pop();

    return {
      serverIp: ip.address,
      serverId: server.id.apply(bareId),
      firewallId: securityGroup.id.apply(bareId),
      sshKeyId: typeof sshKeyId === 'string' ? sshKeyId : sshKeyId.apply(bareId),
    };
  };
}
