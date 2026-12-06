/**
 * Pulumi program for a single Vultr k3s cluster: linode-k8s.js's config
 * contract and outputs, minus `floatingIp`. The domain points at the
 * master's own IPv4 (K8S_FLOATING_IP is false).
 * Why: docs/decisions/2026-11-27-vultr-k8s-clusters-point-dns-at-the-master-with-no-reserved.md
 *
 * Each instance holds exactly one VPC, a per-cluster /24: Vultr sets
 * `internal_ip` only then (terraform-provider-vultr issue 173). Vultr picks
 * the addresses, so db and worker user data wait on the master's. UFW is off
 * and Vultr enforces a firewall group only once it has a rule, so every
 * instance waits on the rules. The program declares only the web and VPC
 * rules; the operator ports and k8s-ha's UDP 51821 are written over REST.
 * Why: docs/decisions/2026-12-02-the-operator-ssh-rules-of-a-vultr-compose-firewall-have-one.md
 */

import * as vultr from '@ediri/vultr';
import * as pulumi from '@pulumi/pulumi';
import { cidrToVultrRuleFields, encodeLabels, VultrProvider } from '../../providers/vultr.js';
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

const INSTANCE = 'vultr:index/instance:Instance';

/**
 * @typedef {Object} K8sStackConfig
 * @property {string} projectName
 * @property {string} environment
 * @property {string} sshPublicKey       OpenSSH-format public key
 * @property {string} [existingSshKeyId] k8s-ha's shared key: reuse, create nothing
 * @property {string} k3sToken          The stack's recorded or derived token. Required.
 * @property {boolean} [k3sTokenReplayed] Unused here: every worker keeps its join trigger.
 * @property {{id: string, privateIp: string}} [priorMaster] Prior state's master (converge-cluster.js); db and workers build from it.
 * @property {string} location           Vultr region id (e.g. ewr)
 * @property {string} masterServerType
 * @property {string} dbServerType
 * @property {string} workerServerType
 * @property {number} [minWorkers]       Default 1
 * @property {boolean} [replaceWorkersOnSizeChange] Set by a scale's up alone, which retires each worker first (convergeClusterInfra).
 * @property {string} k3sVersion
 * @property {Record<string,string>} [labels]
 * @property {string[]} allowedSshIps    CIDR list, required; deployK3s writes the rule after the up.
 * @property {string[]} allowedK8sApiIps CIDR list, required, as allowedSshIps
 *
 * No API token: deployK3s puts it in the `vultr-csi` Secret (applyCloudSecrets).
 */

/**
 * @param {K8sStackConfig} config
 * @returns {() => Promise<Record<string, unknown>>}
 */
export function buildVultrK8sProgram(config) {
  const { name: clusterName, labels } = stackIdentity(config);
  // The program writes no operator rule (deployK3s does, after the up), but a
  // deploy with no list would make a cluster no operator can reach: refused
  // here, before any server exists.
  requireOperatorCidrs(config, { k8sApi: true });
  // Every node's hostname is its k8s node name (see the boot scripts).
  requireK8sNodeNamesFit(clusterName, VultrProvider.NAME);
  // Always the CLI's: the stack's recorded token or the one derived from the
  // state passphrase (lib/iac/k3s-token.js). Never made here.
  const k3sToken = requireK3sToken(config, 'buildVultrK8sProgram');
  const vpcCidr = vpcCidrForCluster(clusterName, 24);
  const osId = Number(VultrProvider.OS_IMAGE);
  const minWorkers = config.minWorkers ?? 1;

  // One rule per (port, source): Vultr keeps one subnet per rule. No
  // operator port: those rules are REST's (see the header).
  const WORLD = ['0.0.0.0/0', '::/0'];
  const ruleSpecs = [
    ...WORLD.map((cidr) => ({ protocol: 'tcp', port: '80', cidr, notes: 'http' })),
    ...WORLD.map((cidr) => ({ protocol: 'tcp', port: '443', cidr, notes: 'https' })),
    // Internal cluster traffic (flannel VXLAN, kubelet, registry mirror),
    // scoped to the VPC. Vultr's docs do not say whether a group filters VPC
    // traffic; accepting it explicitly is correct either way.
    { protocol: 'tcp', port: '1:65535', cidr: vpcCidr, notes: 'vpc-tcp' },
    { protocol: 'udp', port: '1:65535', cidr: vpcCidr, notes: 'vpc-udp' },
    { protocol: 'icmp', cidr: vpcCidr, notes: 'vpc-icmp' },
  ];

  return async () => {
    let sshKeyId; // frozen-contract shape: string | Output<string>
    if (config.existingSshKeyId) {
      sshKeyId = config.existingSshKeyId;
    } else {
      // @ediri/vultr spells it `SSHKey` (see vultr-compose.js).
      const sshKey = new vultr.SSHKey('ssh-key', {
        name: `${clusterName}-${config.location}-key`,
        sshKey: config.sshPublicKey.trim(),
      });
      sshKeyId = sshKey.id;
    }
    const sshKeyIds = [sshKeyId];

    const [vpcSubnet, vpcMask] = vpcCidr.split('/');
    const network = new vultr.Vpc('network', {
      description: `${clusterName}-network`,
      region: config.location,
      v4Subnet: vpcSubnet,
      v4SubnetMask: Number(vpcMask),
    });

    // Autoscaled workers attach this same group: the autoscaler resolves
    // `${clusterName}-firewall` to its id (renderCarbonAutoscalerConfig's
    // firewallName) and VultrProvider.createServer sends it as
    // `firewall_group_id`. operator-ip.js finds it by the same description
    // (firewallName) to write the operator ports.
    const firewall = new vultr.FirewallGroup('firewall', {
      description: `${clusterName}-firewall`,
    });

    const rules = ruleSpecs.map((spec) => {
      const fields = cidrToVultrRuleFields(spec.cidr);
      // `source` is deliberately NOT set here, and must not be: a refresh
      // imports a CIDR into it that the provider rejects as input. Repaired
      // centrally by VultrProvider.repairRefreshedState (lib/providers/vultr.js),
      // which carries the full RCA; see vultr-compose.js.
      // Named by what the rule admits (its notes, one per port and scope, and
      // its family), never by its place in the list: a rule that comes or
      // goes would rename every rule after it, and Pulumi deletes a renamed
      // rule and makes it again.
      return new vultr.FirewallRule(`rule-${spec.notes}-${fields.ip_type}`, {
        firewallGroupId: firewall.id,
        ipType: fields.ip_type,
        protocol: spec.protocol,
        ...(spec.port ? { port: spec.port } : {}),
        subnet: fields.subnet,
        subnetSize: fields.subnet_size,
        notes: spec.notes,
      });
    });

    /** What every instance shares: region, image, key, the one VPC, the group. */
    const node = (label, plan) => ({
      label,
      hostname: label,
      region: config.location,
      plan,
      osId,
      sshKeyIds,
      vpcIds: [network.id],
      firewallGroupId: firewall.id,
    });

    // Master. Its boot script reads its own addresses and instance id from
    // Vultr's metadata, so its user data needs neither. Replaced
    // create-first, as on DigitalOcean: it holds no address a successor needs
    // freed first, and Vultr picks every VPC address itself.
    const cluster = { clusterName, labels, k3sVersion: config.k3sVersion, k3sToken };
    const masterNode = k8sNode(VultrProvider, cluster, 'master');
    const master = new vultr.Instance(
      'master',
      {
        ...node(`${clusterName}-master`, config.masterServerType),
        userData: pulumi.secret(masterNode.userData),
        tags: encodeLabels(masterNode.labels),
      },
      serverResourceOptions(INSTANCE, { dependsOn: rules }),
    );

    // The master's private address, and what its db and workers wait on. A
    // deploy reads both off the live master. A scale or failover names the
    // master from prior state (config.priorMaster, see converge-cluster.js
    // priorMasterFrom), where it cannot be replaced, so the db and workers
    // resize alongside it rather than after it.
    const masterPrivateIp =
      config.priorMaster?.privateIp ??
      master.internalIp.apply((ip) => {
        if (!ip) {
          throw new Error(
            'Vultr gave the master no VPC address (internal_ip is empty), so the other ' +
              'nodes cannot join it over the private network.',
          );
        }
        return ip;
      });
    const masterDeps = config.priorMaster ? [firewall, ...rules] : [master, firewall, ...rules];

    const dbNode = k8sNode(VultrProvider, cluster, 'db', { master_ip: masterPrivateIp });
    const dbServer = new vultr.Instance(
      'db',
      {
        ...node(`${clusterName}-db`, config.dbServerType),
        userData: pulumi.secret(dbNode.userData),
        tags: encodeLabels(dbNode.labels),
      },
      serverResourceOptions(INSTANCE, { dependsOn: masterDeps }),
    );

    // Every worker joins the same master over the same address, so the user
    // data is rendered once.
    const workerNode = k8sNode(VultrProvider, cluster, 'worker', { master_ip: masterPrivateIp });
    const workers = [];
    for (let i = 0; i < minWorkers; i++) {
      workers.push(
        new vultr.Instance(
          `worker-${i + 1}`,
          {
            ...node(`${clusterName}-worker-${i + 1}`, config.workerServerType),
            userData: pulumi.secret(workerNode.userData),
            tags: encodeLabels(workerNode.labels),
          },
          // The join trigger stays on a first deploy too: the worker waits
          // on the master's address anyway, so leaving it out would gain
          // nothing (see workerResourceOptions).
          workerResourceOptions(INSTANCE, {
            dependsOn: masterDeps,
            replaceOnSizeChange: config.replaceWorkersOnSizeChange,
            joinTarget: {
              masterId: config.priorMaster?.id ?? master.id,
              masterPrivateIp,
              k3sVersion: config.k3sVersion,
            },
          }),
        ),
      );
    }

    return {
      // The cluster's ingress: its domain points here (clusterIngressIp).
      masterIp: master.mainIp,
      // Read back by a scale or failover (converge-cluster.js priorMasterFrom).
      masterId: master.id,
      masterPrivateIp,
      dbIp: dbServer.mainIp,
      dbPrivateIp: dbServer.internalIp,
      workerIps: workers.map((w) => w.mainIp),
      networkId: network.id,
      sshKeyId: sshKeyIdOutput(sshKeyId),
      k3sToken: pulumi.secret(k3sToken),
      clusterName,
      vpcCidr,
    };
  };
}
