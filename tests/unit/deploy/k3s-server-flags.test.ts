import { describe, expect, it } from 'vitest';
import { loadCloudInit } from '../../../src/lib/iac/cloud-init.js';
import {
  bootScriptFiles,
  k8sBootScripts,
  loadBootScript,
  type Role,
} from '../../_shared/k3s-boot-scripts.js';
import { k3sServerFlags } from '../../_shared/k3s-server-flags.js';

/** Each k8s provider's boot script for each node role, from the providers. */
const BOOT = await k8sBootScripts();
const scriptsFor = (roles: Role[]) =>
  [
    ...new Set(BOOT.filter(({ role }) => roles.includes(role)).flatMap(({ files }) => files)),
  ].sort();
const SERVER_SCRIPTS = scriptsFor(['master']);
const AGENT_SCRIPTS = scriptsFor(['worker', 'db']);

/** A boot script as a node runs it: includes spliced in, role slots filled. */
const read = (file: string) => loadCloudInit(file);
/** Every variable a script names, filled with its own name, so any line reads. */
const named = (text: string) =>
  Object.fromEntries(
    [...text.matchAll(/\$\{(\w+)\}|\$(\w+)/g)].map(([, braced, bare]) => [
      braced ?? bare,
      `<${braced ?? bare}>`,
    ]),
  );

const script = read('master-init.sh');
const VARS = {
  k3s_token: 'token',
  floating_ip: '10.0.1.1',
  PUBLIC_IP: '10.0.1.1',
  PRIVATE_IFACE: 'eth0',
};

describe('k3sServerFlags', () => {
  it('reads every flag of the install line, in order, and stops where it ends', () => {
    const flags = k3sServerFlags(script, VARS);
    expect(flags.slice(0, 3)).toEqual([
      '--disable-default-registry-endpoint',
      '--cluster-init',
      '--agent-token',
    ]);
    expect(flags.at(-1)).toBe('--write-kubeconfig-mode=600');
    expect(flags).toEqual(expect.arrayContaining(['--flannel-backend=wireguard-native']));
    expect(flags).not.toContain('then');
    expect(flags).not.toContain('\\');
  });

  it('keeps the flags the mirror depends on, with their values', () => {
    const flags = k3sServerFlags(script, VARS);
    const flagValue = (flag: string) => flags[flags.indexOf(flag) + 1];
    expect(flagValue('--system-default-registry')).toBe('vibecarbon-system.invalid');
    expect(flagValue('--flannel-iface')).toBe('eth0');
    expect(flagValue('--node-ip')).toBe('10.0.1.1');
    expect(flags).toContain('--kubelet-arg=cloud-provider=external');
    expect(flags.filter((flag) => flag === '--tls-san')).toHaveLength(3);
  });

  describe('Linode scripts', () => {
    const LINODE_VARS = {
      k3s_token: 'token',
      k3s_version: 'v1',
      master_ip: '10.0.1.2',
      PUBLIC_IP: '203.0.113.9',
      PRIVATE_IP: '10.0.1.2',
      NODE_ID: '777',
    };
    // Loaded, not read raw: the worker script's install line ends in a role
    // slot, which the db role fills with its labels and taint.
    const linode = (role: Role) =>
      loadBootScript(`linode-${role === 'master' ? 'master' : 'worker'}-init.sh`, role) ?? '';
    const flagArg = (flags: string[], flag: string) => flags[flags.indexOf(flag) + 1];

    it.each([
      ['master', 'server'],
      ['worker', 'agent'],
      ['db', 'agent'],
    ] as const)(
      '%s runs k3s on the VPC with a Linode provider-id and no cloud controller',
      (role, kind) => {
        const flags = k3sServerFlags(linode(role), LINODE_VARS, kind);
        expect(flagArg(flags, '--node-ip')).toBe('10.0.1.2');
        expect(flagArg(flags, '--node-external-ip')).toBe('203.0.113.9');
        expect(flagArg(flags, '--flannel-iface')).toBe('eth1');
        expect(flags).toContain('--kubelet-arg=provider-id=linode://777');
        expect(flags).not.toContain('--disable-cloud-controller');
        expect(flags).not.toContain('--kubelet-arg=cloud-provider=external');
      },
    );

    it('only the master advertises the private address and carries the mirror flags', () => {
      const flags = k3sServerFlags(linode('master'), LINODE_VARS);
      expect(flagArg(flags, '--advertise-address')).toBe('10.0.1.2');
      expect(flags).toContain('--write-kubeconfig-mode=600');
      expect(flagArg(flags, '--system-default-registry')).toBe('vibecarbon-system.invalid');
      for (const role of ['worker', 'db'] as const) {
        const agent = k3sServerFlags(linode(role), LINODE_VARS, 'agent');
        expect(agent).not.toContain('--advertise-address');
      }
    });
  });

  describe('Vultr scripts', () => {
    const VULTR_VARS = {
      k3s_token: 'token',
      k3s_version: 'v1',
      master_ip: '10.130.5.3',
      PUBLIC_IP: '203.0.113.10',
      PRIVATE_IP: '10.130.5.3',
      // The kernel interface holding the VPC address, found at boot.
      PRIVATE_IFACE: 'enp8s0',
      NODE_ID: '6a3b5f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
    };
    const vultr = (role: Role) =>
      loadBootScript(`vultr-${role === 'master' ? 'master' : 'worker'}-init.sh`, role) ?? '';
    const flagArg = (flags: string[], flag: string) => flags[flags.indexOf(flag) + 1];

    it.each([
      ['master', 'server'],
      ['worker', 'agent'],
      ['db', 'agent'],
    ] as const)(
      '%s runs k3s on the VPC with a Vultr provider-id and no cloud controller',
      (role, kind) => {
        const flags = k3sServerFlags(vultr(role), VULTR_VARS, kind);
        expect(flagArg(flags, '--node-ip')).toBe('10.130.5.3');
        expect(flagArg(flags, '--node-external-ip')).toBe('203.0.113.10');
        expect(flagArg(flags, '--flannel-iface')).toBe('enp8s0');
        expect(flags).toContain(
          '--kubelet-arg=provider-id=vultr://6a3b5f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
        );
        expect(flags).not.toContain('--disable-cloud-controller');
        expect(flags).not.toContain('--kubelet-arg=cloud-provider=external');
        expect(flags.some((flag) => flag.startsWith('--flannel-backend'))).toBe(false);
      },
    );

    it('only the master advertises the private address and carries the mirror flags', () => {
      const flags = k3sServerFlags(vultr('master'), VULTR_VARS);
      expect(flagArg(flags, '--advertise-address')).toBe('10.130.5.3');
      expect(flags).toContain('--write-kubeconfig-mode=600');
      expect(flagArg(flags, '--system-default-registry')).toBe('vibecarbon-system.invalid');
      for (const role of ['worker', 'db'] as const) {
        const agent = k3sServerFlags(vultr(role), VULTR_VARS, 'agent');
        expect(agent).not.toContain('--advertise-address');
      }
    });
  });

  describe('Scaleway scripts', () => {
    const SCALEWAY_VARS = {
      k3s_token: 'token',
      k3s_version: 'v1',
      master_ip: '10.130.5.3',
      PUBLIC_IP: '203.0.113.10',
      PRIVATE_IP: '10.130.5.3',
      NODE_ID: '6a3b5f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
    };
    const scaleway = (role: Role) =>
      loadBootScript(`scaleway-${role === 'master' ? 'master' : 'worker'}-init.sh`, role) ?? '';
    const flagArg = (flags: string[], flag: string) => flags[flags.indexOf(flag) + 1];

    it.each([
      ['master', 'server'],
      ['worker', 'agent'],
      ['db', 'agent'],
    ] as const)(
      '%s runs k3s on the Private Network with a Scaleway provider-id and no cloud controller',
      (role, kind) => {
        // No PRIVATE_IFACE among the vars: an install line naming it would
        // throw. The flannel interface comes from the drop-in's start-time
        // script (_scaleway-metadata.sh), found again at every k3s start.
        const flags = k3sServerFlags(scaleway(role), SCALEWAY_VARS, kind);
        expect(flagArg(flags, '--node-ip')).toBe('10.130.5.3');
        expect(flagArg(flags, '--node-external-ip')).toBe('203.0.113.10');
        expect(flags).toContain(
          '--kubelet-arg=provider-id=scaleway://6a3b5f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
        );
        expect(flags).not.toContain('--flannel-iface');
        expect(flags).not.toContain('--disable-cloud-controller');
        expect(flags).not.toContain('--kubelet-arg=cloud-provider=external');
        expect(flags.some((flag) => flag.startsWith('--flannel-backend'))).toBe(false);
      },
    );

    it('only the master advertises the private address and carries the mirror flags', () => {
      const flags = k3sServerFlags(scaleway('master'), SCALEWAY_VARS);
      expect(flagArg(flags, '--advertise-address')).toBe('10.130.5.3');
      expect(flags).toContain('--write-kubeconfig-mode=600');
      expect(flagArg(flags, '--system-default-registry')).toBe('vibecarbon-system.invalid');
      for (const role of ['worker', 'db'] as const) {
        const agent = k3sServerFlags(scaleway(role), SCALEWAY_VARS, 'agent');
        expect(agent).not.toContain('--advertise-address');
      }
    });
  });

  describe('the k3s token joins agents and nothing else', () => {
    // `--agent-token` lets a node join as an agent only. The server token,
    // which would let a machine join as another server and read the
    // datastore, CA keys included, is left to k3s: it makes a random one on
    // the master, and no second server ever joins. The Docker tier runs it:
    // tests/integration/docker/k3s-agent-token.test.ts.
    /** The line a script installs k3s with, the env before `k3s_install` included. */
    const installLine = (text: string, role: 'server' | 'agent') =>
      text.split('\n').find((line) => new RegExp(`\\bk3s_install ${role} \\\\$`).test(line)) ?? '';

    it('walks every boot script: each k8s provider role boots from one, and each script is one', () => {
      expect(BOOT.length).toBeGreaterThan(0);
      for (const { provider, role, files } of BOOT) {
        expect(files, `${provider}'s ${role}`).toHaveLength(1);
      }
      expect(SERVER_SCRIPTS.filter((f) => AGENT_SCRIPTS.includes(f))).toEqual([]);
      expect([...SERVER_SCRIPTS, ...AGENT_SCRIPTS].sort()).toEqual(bootScriptFiles());
      const vultr = BOOT.filter(({ provider }) => provider === 'vultr');
      expect(vultr.map(({ role, files }) => [role, files])).toEqual([
        ['master', ['vultr-master-init.sh']],
        ['worker', ['vultr-worker-init.sh']],
        ['db', ['vultr-worker-init.sh']],
      ]);
      // Scaleway is walked before its k8s tier is sold (K8S_BUILT_AHEAD, 'boot').
      const scaleway = BOOT.filter(({ provider }) => provider === 'scaleway');
      expect(scaleway.map(({ role, files }) => [role, files])).toEqual([
        ['master', ['scaleway-master-init.sh']],
        ['worker', ['scaleway-worker-init.sh']],
        ['db', ['scaleway-worker-init.sh']],
      ]);
    });

    it.each(SERVER_SCRIPTS)(
      '%s: --agent-token is the k3s token, and no server token is set',
      (file) => {
        const text = read(file);
        const flags = k3sServerFlags(text, named(text));
        expect(flags[flags.indexOf('--agent-token') + 1]).toBe('<k3s_token>');
        expect(flags.filter((f) => /^--(token|agent-token)(=|$)/.test(f))).toEqual([
          '--agent-token',
        ]);
        expect(flags.some((f) => /^--token-file|^-t$/.test(f))).toBe(false);
        expect(installLine(text, 'server')).not.toMatch(/K3S_(AGENT_)?TOKEN/);
      },
    );

    it.each(AGENT_SCRIPTS)('%s: joins with K3S_TOKEN set to the k3s token', (file) => {
      const line = installLine(read(file), 'agent');
      expect(line).toContain(`K3S_TOKEN="\${k3s_token}"`);
      expect(line).not.toContain('K3S_AGENT_TOKEN');
    });
  });

  describe('the apiserver advertises a private address', () => {
    // Pods reach 10.43.0.1 through the `kubernetes` Endpoints, which carry the
    // advertise address. A public one is firewalled to the operator CIDRs.
    it.each(SERVER_SCRIPTS)('%s: --advertise-address is private, never the public IP', (file) => {
      const text = read(file);
      const flags = k3sServerFlags(text, named(text));
      expect(flags).toContain('--advertise-address');
      const addr = flags[flags.indexOf('--advertise-address') + 1];
      expect(addr).not.toBe('<PUBLIC_IP>');
      expect(addr).toMatch(/^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|<PRIVATE_IP>)$/);
    });
  });

  it('refuses a variable it was not given, so a new one cannot run as literal text', () => {
    const { PRIVATE_IFACE: _left, ...rest } = VARS;
    expect(() => k3sServerFlags(script, rest as never)).toThrow(/PRIVATE_IFACE/);
  });

  it('refuses a script with no install line', () => {
    expect(() => k3sServerFlags('echo hi\n', VARS)).toThrow(/no k3s server install line/);
  });
});
