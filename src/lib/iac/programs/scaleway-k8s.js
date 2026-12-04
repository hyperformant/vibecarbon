/**
 * Pulumi program for a single Scaleway k3s cluster, vultr-k8s.js's contract plus masterId:
 *   - One Vpc and PrivateNetwork per cluster (`${clusterName}-network`, the /24
 *     from vpcCidrForCluster). No group filters the private NIC: the VPC is the isolation.
 *   - DHCP private addresses: the master's is its first IPv4 in the subnet
 *     (`master.privateIps`), so db and worker user data wait on it. No gateway or
 *     default route on the network (_scaleway-metadata.sh refuses one).
 *   - Each node holds a flexible IP (`ipIds`) that survives stops: the master's is
 *     ingress, the db's the WireGuard endpoint. Nodes are replaced delete-first.
 *   - The SecurityGroup declares every rule REST writes, in the writers' order (web,
 *     replication, 22, 6443), since each up resets it and compares in order
 *     (tests/unit/iac/k8s-firewall-round-trip-census.test.ts).
 *   - Ids are `<zone>/<uuid>`; masterId, networkId and the join trigger use bare UUIDs.
 */

import { isIPv4 } from 'node:net';
import * as pulumi from '@pulumi/pulumi';
import * as scaleway from '@pulumiverse/scaleway';
import { cidrContainsIp } from '../../cidr.js';
import { encodeLabels, ScalewayProvider } from '../../providers/scaleway.js';
import { serverResourceOptions, workerResourceOptions } from '../create-timeout.js';
import { requireK3sToken } from '../k3s-token.js';
import { k8sNode } from '../k8s-node.js';
import {
  requireK8sNodeNamesFit,
  requireOperatorCidrs,
  sshKeyIdOutput,
  stackIdentity,
} from '../program-inputs.js';
import { vpcCidrForCluster } from '../vpc-cidr.js';

const SERVER = ScalewayProvider.SERVER_RESOURCE_TYPE;

/** The replication rule's port: WireGuard between the HA pair's database nodes. */
const REPLICATION_PORT = 51821;

/**
 * A Scaleway program's inbound security-group rules, k8s and compose alike,
 * in the one order the REST writers leave the group (the header): the web
 * (80, 443), the replication rule, then 22, then 6443 (k8s only). One rule
 * per (port, source): a Scaleway rule carries one ipRange. Ports are numbers
 * here (dest_port_from and dest_port_to on the wire).
 * @param {{allowedSshIps: string[], allowedK8sApiIps?: string[], replicationPeerIp?: string}} config
 * @returns {object[]}
 */
export function scalewayInboundRules(config) {
  const WORLD = ['0.0.0.0/0', '::/0'];
  const tcp = (port, ipRange) => ({ action: 'accept', protocol: 'TCP', port, ipRange });
  return [
    ...WORLD.map((cidr) => tcp(80, cidr)),
    ...WORLD.map((cidr) => tcp(443, cidr)),
    // Field for field ScalewayProvider.buildReplicationFirewallRules's rule,
    // which has no description. None until the peer is on record: the
    // deploy's REST step opens it then.
    ...(config.replicationPeerIp
      ? [
          {
            action: 'accept',
            protocol: 'UDP',
            port: REPLICATION_PORT,
            ipRange: `${config.replicationPeerIp}/32`,
          },
        ]
      : []),
    ...config.allowedSshIps.map((cidr) => tcp(22, cidr)),
    ...(config.allowedK8sApiIps ?? []).map((cidr) => tcp(6443, cidr)),
  ];
}

const IPAM_HINT =
  "If your API key's policy lacks IPAMReadOnly, Scaleway hides that address; add it and deploy again.";

/** A zoned or regional Scaleway id (`<zone>/<uuid>`) as the bare UUID the REST API takes. */
const bareId = (id) => String(id).split('/').pop();

/**
 * A server's address in the cluster's Private Network: the `address` of the
 * first entry of `privateIps` (IPAM's view of the server's NICs, IPv6 among
 * them) that is IPv4 and inside `cidr`. Null when none is, which is also what
 * an API key without IPAM read access sees.
 * @param {Array<{address?: string}>|undefined} privateIps
 * @param {string} cidr the cluster's subnet
 * @returns {string|null}
 */
export function privateIpv4In(privateIps, cidr) {
  for (const entry of privateIps ?? []) {
    const address = entry?.address;
    if (typeof address === 'string' && isIPv4(address) && cidrContainsIp(cidr, address, 4)) {
      return address;
    }
  }
  return null;
}

/**
 * @typedef {Object} K8sStackConfig
 * @property {string} projectName
 * @property {string} environment
 * @property {string} sshPublicKey       OpenSSH-format public key
 * @property {string} [existingSshKeyId] k8s-ha's shared key: reuse, create nothing
 * @property {string} k3sToken          The stack's recorded token, or one derived from the state passphrase. Required.
 * @property {boolean} [k3sTokenReplayed] Recorded token. Unused here: every worker keeps its join trigger.
 * @property {{id: string, privateIp: string}} [priorMaster] The master as prior state records it
 *   (bare id, from masterId); set only by converge-cluster.js so the db and workers resize with it.
 * @property {string} location           Scaleway zone (e.g. fr-par-1)
 * @property {string} masterServerType
 * @property {string} dbServerType
 * @property {string} workerServerType
 * @property {number} [minWorkers]       Default 1
 * @property {string} k3sVersion
 * @property {Record<string,string>} [labels]
 * @property {string[]} allowedSshIps    CIDR list, required: TCP 22, one rule per CIDR
 * @property {string[]} allowedK8sApiIps CIDR list, required: TCP 6443, one rule per CIDR
 * @property {string} [replicationPeerIp] k8s-ha: the peer database node's recorded IPv4 (replicationPeerIpFor)
 * No API token in user data: deployK3s hands the cluster its credential (applyCloudSecrets).
 */

/**
 * @param {K8sStackConfig} config
 * @returns {() => Promise<Record<string, unknown>>}
 */
export function buildScalewayK8sProgram(config) {
  const { name: clusterName, labels } = stackIdentity(config);
  // A deploy with no list would make a cluster no operator can reach:
  // refused here, before any server exists.
  requireOperatorCidrs(config, { k8sApi: true });
  // Every server's name is its hostname in Scaleway's metadata, and the boot
  // scripts make that the k8s node name.
  requireK8sNodeNamesFit(clusterName, ScalewayProvider.NAME);
  // Always the CLI's: the stack's recorded token or the one derived from the
  // state passphrase (lib/iac/k3s-token.js). Never made here.
  const k3sToken = requireK3sToken(config, 'buildScalewayK8sProgram');
  const zone = config.location;
  // Private Networks and VPCs are regional: fr-par-1 is in fr-par.
  const region = zone.replace(/-\d+$/, '');
  const vpcCidr = vpcCidrForCluster(clusterName, 24);
  const minWorkers = config.minWorkers ?? 1;
  // No private-network rule: the group never sees that traffic (the header).
  const inboundRules = scalewayInboundRules(config);

  /** A node's private address, or the program fails, saying why. */
  const requireAddress = (what, consequence) => (privateIps) => {
    const ip = privateIpv4In(privateIps, vpcCidr);
    if (ip) return ip;
    throw new Error(
      `Scaleway gave ${what} no address in the cluster's Private Network ${vpcCidr}, ` +
        `so ${consequence}. ${IPAM_HINT}`,
    );
  };

  return async () => {
    let sshKeyId; // frozen-contract shape: string | Output<string>
    if (config.existingSshKeyId) {
      sshKeyId = config.existingSshKeyId;
    } else {
      // Scaleway keys are Project-wide: a server takes no key input, and
      // every server in the Project gets every key (see scaleway-compose.js).
      const sshKey = new scaleway.iam.SshKey('ssh-key', {
        name: `${clusterName}-${config.location}-key`,
        publicKey: config.sshPublicKey.trim(),
      });
      sshKeyId = sshKey.id;
    }

    const vpc = new scaleway.network.Vpc('vpc', {
      name: `${clusterName}-network`,
      region,
      tags: encodeLabels(labels),
    });
    // Autoscaled workers join this same network: the autoscaler resolves
    // `${clusterName}-network` to its id (renderCarbonAutoscalerConfig).
    const network = new scaleway.network.PrivateNetwork('network', {
      name: `${clusterName}-network`,
      region,
      vpcId: vpc.id,
      ipv4Subnet: { subnet: vpcCidr },
      // No default route over the network: the boot refuses a Private
      // Network NIC that carries one (_scaleway-metadata.sh), so the source
      // pins it off rather than leave it to the API's default.
      enableDefaultRoutePropagation: false,
      tags: encodeLabels(labels),
    });

    // Autoscaled workers attach this same group (renderCarbonAutoscalerConfig's
    // firewallName), and operator-ip.js finds it by the same name to write
    // the operator ports. Servers attach it at create (securityGroupId).
    const firewall = new scaleway.instance.SecurityGroup('firewall', {
      name: `${clusterName}-firewall`,
      zone,
      stateful: true,
      inboundDefaultPolicy: 'drop',
      outboundDefaultPolicy: 'accept',
      inboundRules,
      tags: encodeLabels(labels),
    });

    /**
     * A node's flexible IP, tagged so destroy finds one no record names
     * (deleteReservedIpsByLabels): the project and environment as their own
     * tags.
     */
    const flexibleIp = (name, role) =>
      new scaleway.instance.Ip(name, {
        zone,
        type: 'routed_ipv4',
        tags: encodeLabels({ ...labels, role }),
      });

    /** What every server shares: zone, image, the network, the group, its IP. */
    const node = (name, type, ip) => ({
      name,
      zone,
      type,
      image: ScalewayProvider.OS_IMAGE,
      securityGroupId: firewall.id,
      ipIds: [ip.id],
      privateNetworks: [{ pnId: network.id }],
      // An SBS root, deleted with the server (terminate only detaches an
      // sbs_volume otherwise), at the size an autoscaled worker gets
      // (ScalewayProvider.createServer).
      rootVolume: {
        volumeType: 'sbs_volume',
        sizeInGb: ScalewayProvider.COMPOSE_ROOT_VOLUME_GB,
        deleteOnTermination: true,
      },
    });

    // Master. Its boot script reads its own identity and finds its Private
    // Network NIC from Scaleway's metadata, so its user data needs neither.
    const ingress = flexibleIp('ingress', 'master');
    const cluster = { clusterName, labels, k3sVersion: config.k3sVersion, k3sToken };
    const masterNode = k8sNode(ScalewayProvider, cluster, 'master');
    const master = new scaleway.instance.Server(
      'master',
      {
        ...node(`${clusterName}-master`, config.masterServerType, ingress),
        // Plain text under the user-data store's `cloud-init` key.
        userData: pulumi.secret({ 'cloud-init': masterNode.userData }),
        tags: encodeLabels(masterNode.labels),
      },
      serverResourceOptions(SERVER, { deleteBeforeReplace: true }),
    );

    // The master's private address and id, and what its db and workers wait
    // on. A deploy reads both off the live master. A scale or failover names
    // the master from prior state (config.priorMaster, see converge-cluster.js
    // priorMasterFrom), where it cannot be replaced, so the db and workers
    // resize alongside it rather than after it.
    const liveMasterId = master.id.apply(bareId);
    const masterId = config.priorMaster?.id ?? liveMasterId;
    const masterPrivateIp =
      config.priorMaster?.privateIp ??
      master.privateIps.apply(requireAddress('the master', 'the other nodes cannot join it'));
    const masterDeps = config.priorMaster ? [] : [master];

    const dbIp = flexibleIp('db-ip', 'db');
    const dbNode = k8sNode(ScalewayProvider, cluster, 'db', { master_ip: masterPrivateIp });
    const db = new scaleway.instance.Server(
      'db',
      {
        ...node(`${clusterName}-db`, config.dbServerType, dbIp),
        userData: pulumi.secret({ 'cloud-init': dbNode.userData }),
        tags: encodeLabels(dbNode.labels),
      },
      serverResourceOptions(SERVER, { deleteBeforeReplace: true, dependsOn: masterDeps }),
    );

    // Every worker joins the same master over the same address, so the user
    // data is rendered once.
    const workerNode = k8sNode(ScalewayProvider, cluster, 'worker', { master_ip: masterPrivateIp });
    const workerIps = [];
    for (let i = 0; i < minWorkers; i++) {
      const ip = flexibleIp(`worker-${i + 1}-ip`, 'worker');
      workerIps.push(ip);
      new scaleway.instance.Server(
        `worker-${i + 1}`,
        {
          ...node(`${clusterName}-worker-${i + 1}`, config.workerServerType, ip),
          userData: pulumi.secret({ 'cloud-init': workerNode.userData }),
          tags: encodeLabels(workerNode.labels),
        },
        // The join trigger stays on a first deploy too: the worker waits on
        // the master's address anyway, so leaving it out would gain nothing
        // (see workerResourceOptions).
        workerResourceOptions(SERVER, {
          deleteBeforeReplace: true,
          dependsOn: masterDeps,
          joinTarget: { masterId, masterPrivateIp, k3sVersion: config.k3sVersion },
        }),
      );
    }

    return {
      masterIp: ingress.address,
      // Read back by a scale or failover (converge-cluster.js priorMasterFrom).
      masterId: liveMasterId,
      masterPrivateIp,
      dbIp: dbIp.address,
      dbPrivateIp: db.privateIps.apply(
        requireAddress('the database node', 'the cluster cannot reach its database'),
      ),
      workerIps: workerIps.map((ip) => ip.address),
      floatingIp: ingress.address,
      networkId: network.id.apply(bareId),
      sshKeyId: sshKeyIdOutput(sshKeyId),
      k3sToken: pulumi.secret(k3sToken),
      clusterName,
      vpcCidr,
    };
  };
}
