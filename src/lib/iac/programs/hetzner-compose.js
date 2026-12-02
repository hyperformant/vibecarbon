import * as hcloud from '@pulumi/hcloud';
import * as pulumi from '@pulumi/pulumi';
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
 * @property {string[]} [allowedSshIps]
 */

/**
 * @param {ComposeStackConfig} config
 * @returns {() => Promise<Record<string, unknown>>}
 */
export function buildHetznerComposeProgram(config) {
  const { name, labels } = stackIdentity(config);
  requireOperatorCidrs(config);
  const allowedSshIps = config.allowedSshIps;
  const userData = loadComposeUserData();

  return async () => {
    let sshKeyId;
    if (config.existingSshKeyId) {
      sshKeyId = config.existingSshKeyId;
    } else {
      // Name includes region so parallel or re-deploys across regions don't
      // collide in Hetzner's per-project SSH-key namespace.
      const sshKey = new hcloud.SshKey('ssh-key', {
        name: `${name}-${config.location}-key`,
        publicKey: config.sshPublicKey,
        labels,
      });
      sshKeyId = sshKey.id;
    }

    const firewall = new hcloud.Firewall(
      'firewall',
      {
        name: `${name}-firewall`,
        labels,
        rules: [
          {
            direction: 'in',
            protocol: 'tcp',
            port: '22',
            sourceIps: allowedSshIps,
            description: 'SSH',
          },
          {
            direction: 'in',
            protocol: 'tcp',
            port: '80',
            sourceIps: ['0.0.0.0/0', '::/0'],
            description: 'HTTP',
          },
          {
            direction: 'in',
            protocol: 'tcp',
            port: '443',
            sourceIps: ['0.0.0.0/0', '::/0'],
            description: 'HTTPS',
          },
        ],
      },
      // Force recreate instead of an in-place Update: upstream
      // hetznercloud/terraform-provider-hcloud#931 silently drops EVERY rule
      // from a live firewall on an in-place update (open + maintainer-pinned
      // since 2024-05-22; regression from upstream PR #874 / provider
      // v1.46.0; we bridge v1.68.0 and there is still no fix release).
      // `deleteBeforeReplace` is required because Hetzner firewall names are
      // unique per project — create-before-delete would fail with
      // `uniqueness_error`. See the long-form note in hetzner-k8s.js.
      { replaceOnChanges: ['*'], deleteBeforeReplace: true },
    );

    const server = new hcloud.Server(
      'server',
      {
        name,
        serverType: config.serverType,
        // Plain Ubuntu 26.04, like every other provider: the latest Docker
        // is installed by the cloud-init user data (../docker-install.js), not
        // by Hetzner's prebuilt `docker-ce` app image, which ships an older
        // Docker (27.5.1) than the deploy's `docker save --platform` needs.
        image: 'ubuntu-26.04',
        location: config.location,
        sshKeys: [sshKeyId],
        firewallIds: [firewall.id.apply((id) => Number.parseInt(id, 10))],
        labels: { ...labels, role: 'compose' },
        userData: pulumi.secret(userData),
      },
      // Bounded create: a provider host that never finishes the create fails the
      // deploy at 15 minutes instead of holding it forever (see create-timeout.js).
      serverResourceOptions('hcloud:index/server:Server'),
    );

    return {
      serverIp: server.ipv4Address,
      serverId: server.id.apply((id) => String(id)),
      firewallId: firewall.id.apply((id) => String(id)),
      sshKeyId: sshKeyIdOutput(sshKeyId),
    };
  };
}
