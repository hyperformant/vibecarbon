import * as vultr from '@ediri/vultr';
import * as pulumi from '@pulumi/pulumi';
import { cidrToVultrRuleFields, encodeLabels, VultrProvider } from '../../providers/vultr.js';
import { loadComposeUserData } from '../compose-cloud-init.js';
import { serverResourceOptions } from '../create-timeout.js';
import { requireOperatorCidrs, sshKeyIdOutput, stackIdentity } from '../program-inputs.js';

/**
 * @typedef {Object} ComposeStackConfig
 * @property {string} projectName
 * @property {string} environment
 * @property {string} sshPublicKey
 * @property {string} [existingSshKeyId]
 * @property {string} location
 * @property {string} serverType
 * @property {Record<string,string>} [labels]
 * @property {string[]} allowedSshIps CIDR list, required. Not a rule here:
 *                                    the deploy writes it after the up.
 */

/**
 * @param {ComposeStackConfig} config
 * @returns {() => Promise<Record<string, unknown>>}
 */
export function buildVultrComposeProgram(config) {
  const { name, labels } = stackIdentity(config);
  // The program writes no operator rule (the deploy does, after the up), but
  // a deploy with no list would make a server no operator can reach: refused
  // here, before any server exists.
  requireOperatorCidrs(config);
  const userData = loadComposeUserData();

  // One rule resource per (port × source) — Vultr's one-subnet-per-rule
  // shape. Only the rules nothing else writes: the world-open web ports, a
  // v4+v6 pair each. SSH (22) from the operator CIDRs is REST's, as on k8s
  // (vultr-k8s.js says why): the deploy writes it right after the up, before
  // its first ssh (writeOperatorRulesAfterUp,
  // VultrProvider.OPERATOR_RULES_AFTER_UP), and `vibecarbon access` rewrites
  // it. So is compose-ha's replication rule (UDP 51821 from the peer server):
  // the deploy and the scale write it over REST, and no up touches it. A rule
  // both wrote was created again by the next up, which Vultr refuses ("This
  // rule is already defined").
  const WORLD = ['0.0.0.0/0', '::/0'];
  const ruleSpecs = [
    ...WORLD.map((cidr) => ({ port: '80', cidr, notes: 'http' })),
    ...WORLD.map((cidr) => ({ port: '443', cidr, notes: 'https' })),
  ];

  return async () => {
    // Account-level SSH key resource (Vultr keys are id-referenced at
    // create, like DO/Hetzner — the frozen sshKeyId output is real).
    let sshKeyId; // frozen-contract shape: string | Output<string>
    let sshKeyIdForInstance;
    if (config.existingSshKeyId) {
      sshKeyId = config.existingSshKeyId;
      sshKeyIdForInstance = config.existingSshKeyId;
    } else {
      // NOTE the class casing: @ediri/vultr exports `SSHKey` (all-caps
      // SSH), unlike @pulumi/linode's `SshKey` — live-verified against the
      // installed package's exports after the first v1 attempt failed with
      // "vultr.SshKey is not a constructor".
      const sshKey = new vultr.SSHKey('ssh-key', {
        name: `${name}-${config.location}-key`,
        sshKey: config.sshPublicKey.trim(),
      });
      sshKeyId = sshKey.id;
      sshKeyIdForInstance = sshKey.id;
    }

    // Group first; instance attaches at create (no unfirewalled window).
    // No description squeeze needed: a 62-char description round-tripped
    // exactly in the live probe (2026-08-08) — Vultr has no Linode-style
    // 32-char cap at our name lengths.
    const firewall = new vultr.FirewallGroup('firewall', {
      description: `${name}-firewall`,
    });

    for (const spec of ruleSpecs) {
      const fields = cidrToVultrRuleFields(spec.cidr);
      // Named by what the rule admits, as on k8s, never by its place in the
      // list: a rule that comes or goes would rename every rule after it.
      // `source` is deliberately NOT set here, and must not be. The
      // provider schema takes `"" | "cloudflare"` (a rule SOURCE TYPE),
      // while the Vultr API's READ derives a CIDR and returns it in that
      // same field — so a refresh imports a value the provider itself
      // rejects as input. Repaired centrally after each refresh by
      // VultrProvider.repairRefreshedState (lib/providers/vultr.js), which
      // carries the full RCA. Do NOT "fix" it here: declaring source fails validation
      // (invalid value), and ignoreChanges feeds the poisoned state value
      // straight back in — both were tried live on 2026-08-20 and failed.
      new vultr.FirewallRule(`rule-${spec.notes}-${fields.ip_type}`, {
        firewallGroupId: firewall.id,
        ipType: fields.ip_type,
        protocol: 'tcp',
        port: spec.port,
        subnet: fields.subnet,
        subnetSize: fields.subnet_size,
        notes: spec.notes,
      });
    }

    const instance = new vultr.Instance(
      'server',
      {
        label: name,
        region: config.location,
        plan: config.serverType,
        osId: Number(VultrProvider.OS_IMAGE),
        sshKeyIds: [sshKeyIdForInstance],
        // RAW — see the module doc's encoding VERIFY note.
        userData: pulumi.secret(userData),
        firewallGroupId: firewall.id,
        tags: encodeLabels({ ...labels, role: 'compose' }),
      },
      // Bounded create: a provider host that never finishes the create fails the
      // deploy at 15 minutes instead of holding it forever (see create-timeout.js).
      serverResourceOptions('vultr:index/instance:Instance'),
    );

    return {
      serverIp: instance.mainIp,
      serverId: instance.id.apply((id) => String(id)),
      firewallId: firewall.id.apply((id) => String(id)),
      sshKeyId: sshKeyIdOutput(sshKeyId),
    };
  };
}
