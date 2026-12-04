/**
 * Pulumi program for a single DigitalOcean k3s cluster, shaped like hetzner-k8s.js.
 * Where DigitalOcean differs:
 *   - Vpc: one flat region network, no static IPs; private addresses are outputs.
 *   - Firewall: attached by the `cluster:<name>` tag, created first as a
 *     `digitalocean.Tag` (DO's firewall create 422s on a missing tag).
 *   - No reserved IP: DNS points at the master's IPv4
 *     (docs/decisions/2026-11-11-digitalocean-k8s-drops-its-reserved-ip.md).
 *   - No placement group. User data from `DigitalOceanProvider.getK8s*UserData`
 *     is ASCII-only (docs/decisions/2026-07-25-digitalocean-user-data-is-ascii-only.md).
 * Outputs: hetzner-k8s.js's set minus `floatingIp`, plus `vpcCidr` (the Vpc's
 * `ipRange`), which applyK3sManifests adds to the S3 NetworkPolicy egress.
 */

import * as digitalocean from '@pulumi/digitalocean';
import * as pulumi from '@pulumi/pulumi';
import { DigitalOceanProvider, encodeLabels } from '../../providers/digitalocean.js';
import { serverResourceOptions, workerResourceOptions } from '../create-timeout.js';
import { requireK3sToken } from '../k3s-token.js';
import { k8sNode } from '../k8s-node.js';
import { requireOperatorCidrs, sshKeyIdOutput, stackIdentity } from '../program-inputs.js';
import { vpcCidrForCluster } from '../vpc-cidr.js';

/**
 * @typedef {Object} K8sStackConfig
 * @property {string} projectName
 * @property {string} environment      Environment name (used for cluster name + tags)
 * @property {string} sshPublicKey     OpenSSH-format public key
 * @property {string} [existingSshKeyId]  If set, skip creating a new SSH key
 *                                        (HA case: shared key across clusters)
 * @property {string} k3sToken           k3s node-join token: the stack's
 *                                        recorded one, or one derived from
 *                                        the state passphrase. Required.
 * @property {boolean} [k3sTokenReplayed] The token is the stack's recorded
 *                                        one. Unused here: every worker
 *                                        keeps its join trigger.
 * @property {{id: string, privateIp: string}} [priorMaster] The master as prior
 *   state records it, set only by converge-cluster.js, so the db and workers
 *   resize alongside the master.
 * @property {string} location         DigitalOcean region slug (e.g. nyc3); a DO VPC is single-region.
 * @property {string} masterServerType
 * @property {string} dbServerType
 * @property {string} workerServerType
 * @property {number} minWorkers   Static floor of worker droplets (provisioned by Pulumi). Default 1.
 * @property {number} maxWorkers   Upper bound for cluster-autoscaler. Not consumed by Pulumi; flows to the CA Deployment in applyK3sManifests. Default 3.
 * @property {string} k3sVersion
 * @property {string} [vpcIpRange]  Default: `vpcCidrForCluster(clusterName)`, a
 *   per-cluster /20. DO requires /16 to /24 and VPC ranges unique account-wide,
 *   so a fixed default could never provision a second cluster
 *   (docs/decisions/2026-08-27-k8s-ha-on-digitalocean.md).
 * @property {string} [image]      Base droplet image slug. Defaults to
 *   `DigitalOceanProvider.OS_IMAGE`, the static CA-spawned workers read too.
 * @property {Record<string,string>} [labels]  Flat key/value pairs, encoded
 *                                  into DO tags via `encodeLabels` (colon-
 *                                  joined, `/` → `-`; see digitalocean.js).
 * @property {string[]} [allowedSshIps]       CIDR list, REQUIRED (no default — H-2 guard)
 * @property {string[]} [allowedK8sApiIps]    CIDR list, REQUIRED (no default — H-2 guard;
 *                                             public 6443 is operator-only)
 * @property {string} [replicationPeerIp]     k8s-ha: the peer cluster's database node
 *                                             public IPv4, as recorded (replicationPeerIpFor)
 *
 * No API token: no node's user data carries it. deployK3s hands it to the
 * cluster's `digitalocean` kube-system Secret itself (applyCloudSecrets).
 */

// The per-cluster VPC /20 (DigitalOcean enforces VPC CIDR uniqueness across
// the account) lives in ../vpc-cidr.js, shared with Vultr's /24. Re-exported
// for the tests that pin DigitalOcean's ranges here.
export { vpcCidrForCluster };

/**
 * The HA replication rule (UDP 51821 from the peer), k8s and compose alike:
 * declared from the peer's recorded address (replicationPeerIpFor), so an up
 * keeps what the deploy's REST step wrote: the firewall PUT replaces the
 * whole rule set. Field for field
 * DigitalOceanProvider.buildReplicationFirewallRules's rule, placed where the
 * REST writers leave it (tests/unit/iac/k8s-firewall-round-trip-census.test.ts).
 * None until the peer is on record: the deploy's REST step opens it then.
 * @param {string} [peerIp] the peer's database node (k8s-ha) or server
 *                          (compose-ha), as recorded
 */
export function digitaloceanReplicationRules(peerIp) {
  return peerIp
    ? [
        {
          protocol: 'udp',
          portRange: '51821',
          sourceAddresses: [`${peerIp}/32`],
        },
      ]
    : [];
}

/**
 * Build an inline Pulumi program for the given cluster config.
 * @param {K8sStackConfig} config
 * @returns {() => Promise<Record<string, unknown>>}
 */
export function buildDigitalOceanK8sProgram(config) {
  const { name: clusterName, labels } = stackIdentity(config);
  requireOperatorCidrs(config, { k8sApi: true });
  const allowedSshIps = config.allowedSshIps;
  const allowedK8sApiIps = config.allowedK8sApiIps;
  // Always the CLI's: the stack's recorded token or the one derived from the
  // state passphrase (lib/iac/k3s-token.js). Never made here.
  const k3sToken = requireK3sToken(config, 'buildDigitalOceanK8sProgram');
  const vpcIpRange = config.vpcIpRange ?? vpcCidrForCluster(clusterName);
  const image = config.image ?? DigitalOceanProvider.OS_IMAGE;
  const minWorkers = config.minWorkers ?? 1;
  const clusterTag = `cluster:${clusterName}`;
  // k8s-ha: the replication rule from the peer cluster's database node.
  const replicationRules = digitaloceanReplicationRules(config.replicationPeerIp);

  return async () => {
    // SSH key — either reuse an existing one (HA shared key) or create.
    // DO SshKey has no tags/labels input (untaggable resource — mirrors
    // digitalocean-compose.js's identical comment).
    let sshKeyId; // frozen-contract shape: string | Output<string>
    let sshKeyIdForDroplet; // Droplet.sshKeys wants Input<string>[] too
    if (config.existingSshKeyId) {
      sshKeyId = config.existingSshKeyId;
      sshKeyIdForDroplet = config.existingSshKeyId;
    } else {
      const sshKey = new digitalocean.SshKey('ssh-key', {
        name: `${clusterName}-${config.location}-key`,
        publicKey: config.sshPublicKey,
      });
      sshKeyId = sshKey.id;
      sshKeyIdForDroplet = sshKey.id;
    }

    // Private network. DO VPCs are region-scoped with no separate
    // subnet/zone object (contrast hetzner-k8s.js's Network+NetworkSubnet
    // pair) and assign member droplets' private IPs dynamically — there is
    // no static-IP `networks: [{ip}]` equivalent to pin master/database/
    // worker addresses at declare time.
    const network = new digitalocean.Vpc('network', {
      name: `${clusterName}-network`,
      region: config.location,
      ipRange: vpcIpRange,
    });

    // Pre-create the cluster tag (M3 Task 9b) — the firewall below
    // references `clusterTag` by name, and DO's firewall-create API 422s
    // ("tag ... does not exist") unless that tag already exists as a real
    // Tag resource; droplets don't have this requirement (DO auto-creates
    // any droplet tag that's new — see the module doc's Firewall bullet for
    // the verified source). Named off the SAME `clusterTag` const every
    // droplet below also carries — never a hand-copied literal.
    const tag = new digitalocean.Tag('cluster-tag', { name: clusterTag });

    // Firewall — attached by TAG (every droplet below carries `clusterTag`),
    // not by droplet-id list. DO firewalls have no droplet-count cap this
    // way (contrast the id-list form's max-10 limit). Captured in a
    // variable (M3 Task 5b) so every droplet below can `dependsOn` it —
    // tag-based attachment means a droplet created BEFORE the firewall
    // exists sits default-OPEN until the firewall catches up; explicit
    // ordering closes that window.
    const firewall = new digitalocean.Firewall(
      'firewall',
      {
        name: `${clusterName}-firewall`,
        tags: [clusterTag],
        inboundRules: [
          { protocol: 'tcp', portRange: '22', sourceAddresses: allowedSshIps },
          { protocol: 'tcp', portRange: '80', sourceAddresses: ['0.0.0.0/0', '::/0'] },
          { protocol: 'tcp', portRange: '443', sourceAddresses: ['0.0.0.0/0', '::/0'] },
          { protocol: 'tcp', portRange: '6443', sourceAddresses: allowedK8sApiIps },
          // Internal cluster traffic (flannel vxlan 8472/udp, kubelet 10250,
          // the app registry mirror on 5000, etc.) — scoped to the VPC CIDR,
          // not 0.0.0.0/0, mirroring hetzner-k8s.js's private-network-range
          // internal rules.
          { protocol: 'tcp', portRange: '1-65535', sourceAddresses: [vpcIpRange] },
          { protocol: 'udp', portRange: '1-65535', sourceAddresses: [vpcIpRange] },
          { protocol: 'icmp', sourceAddresses: [vpcIpRange] },
          ...replicationRules,
        ],
        outboundRules: [
          { protocol: 'tcp', portRange: '1-65535', destinationAddresses: ['0.0.0.0/0', '::/0'] },
          { protocol: 'udp', portRange: '1-65535', destinationAddresses: ['0.0.0.0/0', '::/0'] },
          { protocol: 'icmp', destinationAddresses: ['0.0.0.0/0', '::/0'] },
        ],
      },
      // dependsOn the pre-created Tag (M3 Task 9b) — closes the ordering
      // window that caused the 422: `tags: [clusterTag]` above is the same
      // string, byte-for-byte, `tag` was created with; this just tells
      // Pulumi the Tag resource must land first.
      { dependsOn: [tag] },
    );

    // Master droplet. Cloud-init derives its own public/private IPs and
    // droplet id from DigitalOcean's metadata service AT BOOT (see
    // do-master-init.sh), so unlike hetzner-k8s.js's master render (which
    // needs the floating IP + network id as template vars), the master
    // user-data here needs neither its own private IP (unknowable
    // pre-create) nor an ingress IP (the cluster has none besides its own
    // address) — its var set is exactly {k3s_version, k3s_token}. No API
    // token: deployK3s hands it to the cluster itself (applyCloudSecrets).
    const cluster = { clusterName, labels, k3sVersion: config.k3sVersion, k3sToken };
    const masterNode = k8sNode(DigitalOceanProvider, cluster, 'master');
    const master = new digitalocean.Droplet(
      'master',
      {
        name: `${clusterName}-master`,
        region: config.location,
        size: config.masterServerType,
        image,
        vpcUuid: network.id,
        sshKeys: [sshKeyIdForDroplet],
        tags: encodeLabels(masterNode.labels),
        userData: pulumi.secret(masterNode.userData),
        dropletAgent: false, // skip DO's Droplet Console agent (saves 44-68s of first boot)
      },
      // dependsOn firewall (M3 Task 5b): DO firewalls attach by tag, not by
      // droplet-id list — a droplet created before the firewall resource
      // exists sits default-OPEN until Pulumi later reconciles it. Ordering
      // closes that window. The database node/workers below also depend on firewall
      // explicitly, rather than relying on their (also-present) dependsOn
      // master to carry it transitively.
      serverResourceOptions('digitalocean:index/droplet:Droplet', { dependsOn: [firewall] }),
    );

    // The master's private address, and what its db and workers wait on. A
    // deploy reads both off the live master. A scale or failover names the
    // master from prior state (config.priorMaster, see converge-cluster.js
    // priorMasterFrom), where it cannot be replaced, so the db and workers
    // resize alongside it rather than after it.
    const masterPrivateIp = config.priorMaster?.privateIp ?? master.ipv4AddressPrivate;
    const masterDeps = config.priorMaster ? [firewall] : [master, firewall];

    // Database droplet — joins master via k3s agent, pinned to the
    // dedicated database node-pool (label + NoSchedule taint baked into
    // the db role's k3s agent argv). master_ip MUST be the
    // master's REAL private IP, only known once Pulumi has created it —
    // unlike Hetzner's hardcoded '10.0.1.1', DO has no static-IP
    // assignment to pin this to ahead of time (M3 dossier §4-repo).
    const dbNode = k8sNode(DigitalOceanProvider, cluster, 'db', { master_ip: masterPrivateIp });
    const dbServer = new digitalocean.Droplet(
      'db',
      {
        name: `${clusterName}-db`,
        region: config.location,
        size: config.dbServerType,
        image,
        vpcUuid: network.id,
        sshKeys: [sshKeyIdForDroplet],
        tags: encodeLabels(dbNode.labels),
        userData: pulumi.secret(dbNode.userData),
        dropletAgent: false, // skip DO's Droplet Console agent (saves 44-68s of first boot)
      },
      // dependsOn firewall explicitly (M3 Task 5b), not just transitively
      // through master — see master's own dependsOn comment.
      serverResourceOptions('digitalocean:index/droplet:Droplet', {
        dependsOn: masterDeps,
      }),
    );

    // Workers. NO PlacementGroup here — DO has no droplet spread/anti-
    // affinity primitive (hcloud.PlacementGroup's DO equivalent simply
    // doesn't exist; M3 dossier §8-repo). Every worker shares the SAME
    // rendered user-data (all join the same master over the same private
    // IP), so it's computed once outside the loop.
    const workerNode = k8sNode(DigitalOceanProvider, cluster, 'worker', {
      master_ip: masterPrivateIp,
    });
    const workers = [];
    for (let i = 0; i < minWorkers; i++) {
      workers.push(
        new digitalocean.Droplet(
          `worker-${i + 1}`,
          {
            name: `${clusterName}-worker-${i + 1}`,
            region: config.location,
            size: config.workerServerType,
            image,
            vpcUuid: network.id,
            sshKeys: [sshKeyIdForDroplet],
            // 'cluster-autoscaler/node': 'static' encodes to
            // 'cluster-autoscaler-node:static' (Task 1 canonical tag
            // contract).
            tags: encodeLabels(workerNode.labels),
            userData: pulumi.secret(workerNode.userData),
            dropletAgent: false, // skip DO's Droplet Console agent (saves 44-68s of first boot)
          },
          // dependsOn firewall explicitly (M3 Task 5b), not just
          // transitively through master — see master's own dependsOn
          // comment.
          workerResourceOptions('digitalocean:index/droplet:Droplet', {
            dependsOn: masterDeps,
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
      masterIp: master.ipv4Address,
      // Read back by a scale or failover (converge-cluster.js priorMasterFrom).
      masterId: master.id,
      // REAL output (not hardcoded) — see module doc + Task 2's Hetzner
      // byte-identical contrast.
      masterPrivateIp: master.ipv4AddressPrivate,
      dbIp: dbServer.ipv4Address,
      dbPrivateIp: dbServer.ipv4AddressPrivate,
      workerIps: workers.map((w) => w.ipv4Address),
      networkId: network.id,
      sshKeyId: sshKeyIdOutput(sshKeyId),
      k3sToken: pulumi.secret(k3sToken),
      clusterName,
      // M3 Task 9c: the Vpc's actual ipRange (a plain string — Vpc.ipRange
      // is an input we set, not a Pulumi-computed Output, so no .apply()
      // needed). DO-only additive output key; see the module doc above.
      vpcCidr: vpcIpRange,
    };
  };
}
