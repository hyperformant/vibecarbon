import * as pulumi from '@pulumi/pulumi';
import { load as loadYaml } from 'js-yaml';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { unsealMockInput } from '../../_shared/pulumi-secrets.js';

// The real resource classes, and only those the program builds: one it
// reached for beyond these (a deprecated flat alias such as
// scaleway.InstanceServer, or a miscased scaleway.iam.SSHKey) is undefined
// here and fails to construct.
vi.mock('@pulumiverse/scaleway', async (orig) => {
  const actual = (await orig()) as Record<string, Record<string, unknown>>;
  const only = (ns: string, classes: string[]) =>
    Object.fromEntries(classes.map((k) => [k, actual[ns][k]]));
  return {
    iam: only('iam', ['SshKey']),
    instance: only('instance', ['SecurityGroup', 'Ip', 'Server']),
  };
});

import {
  buildScalewayComposeProgram,
  loadScalewayComposeUserData,
} from '../../../src/lib/iac/programs/scaleway-compose.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';

// biome-ignore lint/suspicious/noExplicitAny: mock inputs of every resource shape
type Captured = { type: string; name: string; inputs: Record<string, any> };
const captured: Captured[] = [];
const ZONE = 'fr-par-1';

pulumi.runtime.setMocks(
  {
    newResource(args: pulumi.runtime.MockResourceArgs) {
      captured.push({ type: args.type, name: args.name, inputs: args.inputs });
      // A zoned resource's id is `<zone>/<uuid>` (the bridged provider's form).
      return { id: `${ZONE}/${args.name}-uuid`, state: { ...args.inputs, address: '51.15.0.9' } };
    },
    call(args: pulumi.runtime.MockCallArgs) {
      return args.inputs;
    },
  },
  'vibecarbon',
  'test',
);

// Same parity check as the DO/Linode/Vultr splices: `ubuntu_resolute` ships no
// Docker (the Docker InstantApp's base OS is unpinnable — audit), so the
// Docker-CE install must land in `runcmd:` BEFORE the shared file's
// `systemctl enable --now docker` step.
describe('loadScalewayComposeUserData (cloud-init parity splice)', () => {
  it('produces syntactically valid cloud-config YAML', () => {
    const rendered = loadScalewayComposeUserData();
    expect(rendered.startsWith('#cloud-config')).toBe(true);
    const parsed = loadYaml(rendered.replace(/^#cloud-config\n/, '')) as {
      runcmd: unknown[];
    };
    expect(parsed).toBeTypeOf('object');
    expect(Array.isArray(parsed.runcmd)).toBe(true);
  });

  it('runs the Docker install steps BEFORE the shared file’s systemctl enable --now docker step', () => {
    const rendered = loadScalewayComposeUserData();
    const parsed = loadYaml(rendered.replace(/^#cloud-config\n/, '')) as {
      runcmd: unknown[][];
    };
    const runcmd = parsed.runcmd;
    const dockerEnableIdx = runcmd.findIndex(
      (step) => Array.isArray(step) && step.join(',') === 'systemctl,enable,--now,docker',
    );
    const installIdx = runcmd.findIndex(
      (step) => Array.isArray(step) && String(step.at(-1)).includes('docker-ce'),
    );
    expect(installIdx).toBeGreaterThanOrEqual(0);
    expect(dockerEnableIdx).toBeGreaterThan(installIdx);
  });
});

describe('loadScalewayComposeUserData (wire-encoding guard)', () => {
  it('renders ASCII-clean output — the plain-text wire contract holds today', () => {
    // Scaleway user data crosses the wire as PLAIN TEXT (no base64 leg,
    // gzip unsupported) — assertAsciiCloudInit inside the loader throws on
    // any non-ASCII byte, so a green run IS the byte-fidelity proof for
    // the current template.
    const rendered = loadScalewayComposeUserData();
    // biome-ignore lint/suspicious/noControlCharactersInRegex: byte-range check is the point
    expect(/[^\x00-\x7F]/.test(rendered)).toBe(false);
  });
});

// The wire-shape decisions, read from the resources the program registers.
// Each names the failure it prevents; the audit is the source for every literal.
describe('buildScalewayComposeProgram resources', () => {
  // biome-ignore lint/suspicious/noExplicitAny: the program's outputs, resolved
  let outputs: Record<string, any>;
  const of = (type: string) => {
    const found = captured.filter((r) => r.type === type);
    expect(found, type).toHaveLength(1);
    return found[0].inputs;
  };

  beforeAll(async () => {
    captured.length = 0;
    const raw = await buildScalewayComposeProgram({
      projectName: 'acme',
      environment: 'prod',
      sshPublicKey: 'ssh-ed25519 AAAAtest test@example.com\n',
      location: ZONE,
      serverType: 'DEV1-S',
      allowedSshIps: ['203.0.113.5/32'],
      labels: { 'managed-by': 'vibecarbon' },
    })();
    outputs = await pulumi.output(raw).promise();
  });

  it('builds the namespaced classes with the audited casings (SshKey not SSHKey; Ip not IP)', () => {
    expect(captured.map((r) => r.type).sort()).toEqual([
      'scaleway:iam/sshKey:SshKey',
      'scaleway:instance/ip:Ip',
      'scaleway:instance/securityGroup:SecurityGroup',
      'scaleway:instance/server:Server',
    ]);
  });

  it('roots the server on an SBS volume it deletes EXPLICITLY on terminate (terminate only detaches sbs_volume)', () => {
    // volumeType once held `sbsVolume`, a typo every Scaleway provision
    // refused: "expected volume_type to be one of [...], got sbsVolume" (CI
    // run 31706718048). Pulumi camelCases property NAMES but passes enum
    // VALUES through, so the value is checked against the provider's set.
    const { rootVolume } = of('scaleway:instance/server:Server');
    const ACCEPTED = ['l_ssd', 'b_ssd', 'unified', 'scratch', 'sbs_volume', 'sbs_snapshot'];
    expect(ACCEPTED).toContain(rootVolume.volumeType);
    expect(rootVolume).toMatchObject({ volumeType: 'sbs_volume', deleteOnTermination: true });
  });

  it('boots the marketplace LABEL, not a UUID (UUIDs are per-zone and per-volume-type)', () => {
    // Labels are lowercase snake_case `distro_codename`; a camelCased or
    // hyphenated spelling is refused at provision time. Ubuntu LTS is the
    // only base this program's cloud-init is written for.
    const { image } = of('scaleway:instance/server:Server');
    expect(image).toBe(ScalewayProvider.OS_IMAGE);
    expect(image).toMatch(/^[a-z][a-z0-9]*_[a-z0-9_]+$/);
    expect(image).not.toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/i);
    expect(image).toBe('ubuntu_resolute');
  });

  it('delivers cloud-init under the `cloud-init` user-data key (the key-value store contract)', () => {
    const userData = unsealMockInput<Record<string, unknown>>(
      of('scaleway:instance/server:Server').userData,
    );
    expect(Object.keys(userData)).toEqual(['cloud-init']);
    expect(unsealMockInput(userData['cloud-init'])).toBe(loadScalewayComposeUserData());
  });

  it('makes the security group stateful, inbound default-deny and outbound open', () => {
    // `inbound_default_policy` / `outbound_default_policy` accept exactly
    // `accept` or `drop`; reversing them would still be provider-valid.
    expect(of('scaleway:instance/securityGroup:SecurityGroup')).toMatchObject({
      stateful: true,
      inboundDefaultPolicy: 'drop',
      outboundDefaultPolicy: 'accept',
    });
  });

  it('strips zoned composite ids to bare UUIDs for the frozen outputs', () => {
    // The REST paths the outputs feed (destroy/scale/status) speak bare UUIDs.
    expect(outputs).toMatchObject({
      serverId: 'server-uuid',
      firewallId: 'firewall-uuid',
      sshKeyId: 'ssh-key-uuid',
    });
  });
});
