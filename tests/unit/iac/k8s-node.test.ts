/**
 * k8sNode: the labels and user data each k8s Pulumi program gives a node.
 * One case per caller shape: plain role vars (Linode's project tag, Hetzner's
 * fixed master address), an Output among them (Hetzner's floating IP, the
 * master's private address on DigitalOcean, Vultr and Scaleway), and none
 * (the DigitalOcean, Vultr and Scaleway masters).
 */
import * as pulumi from '@pulumi/pulumi';
import { describe, expect, it, vi } from 'vitest';
import { k8sNode } from '../../../src/lib/iac/k8s-node.js';
import { resolveOutputs } from '../../_shared/pulumi-secrets.js';

const { created } = vi.hoisted(() => ({
  created: [] as Array<{ type: string; name: string; args: unknown }>,
}));
for (const [pkg, prefix] of [
  ['@pulumi/hcloud', 'hcloud'],
  ['@pulumi/digitalocean', 'digitalocean'],
  ['@ediri/vultr', 'vultr'],
  ['@pulumi/linode', 'linode'],
  ['@pulumiverse/scaleway', 'scaleway'],
]) {
  vi.doMock(pkg, async () =>
    (await import('../../_shared/pulumi-recorder.js')).recorderModule(prefix, created),
  );
}

pulumi.runtime.setMocks(
  {
    newResource: (args) => ({ id: `${args.name}-id`, state: args.inputs }),
    call: (args) => args.inputs,
  },
  'project',
  'stack',
  false,
);

/** A provider whose renders say which getter ran and with what. */
const calls: Array<[string, Record<string, unknown>]> = [];
const render = (getter: string) => async (vars: Record<string, unknown>) => {
  calls.push([getter, vars]);
  return `${getter} ${JSON.stringify(vars)}`;
};
const Provider = {
  getK8sMasterUserData: render('master'),
  getK8sWorkerUserData: render('worker'),
  getK8sDbUserData: render('db'),
} as never;

const cluster = {
  clusterName: 'acme-prod',
  labels: { project: 'acme', environment: 'prod', 'managed-by': 'vibecarbon' },
  k3sVersion: 'v1.37.2+k3s1',
  k3sToken: 'tok',
};
const BASE = { k3s_version: 'v1.37.2+k3s1', k3s_token: 'tok' };

describe('k8sNode', () => {
  it('labels each role on top of the stack labels, the cluster name last (tag order)', () => {
    const labels = (role: 'master' | 'worker' | 'db') =>
      Object.entries(k8sNode(Provider, cluster, role).labels);
    const stack = Object.entries(cluster.labels);
    expect(labels('master')).toEqual([...stack, ['role', 'master'], ['cluster', 'acme-prod']]);
    expect(labels('db')).toEqual([
      ...stack,
      ['role', 'db'],
      ['node-pool', 'db-pool'],
      ['cluster', 'acme-prod'],
    ]);
    expect(labels('worker')).toEqual([
      ...stack,
      ['role', 'worker'],
      ['node-pool', 'worker-pool'],
      ['cluster-autoscaler/node', 'static'],
      ['cluster', 'acme-prod'],
    ]);
  });

  it('a role label never overrides the cluster name, nor a stack label the role', () => {
    const node = k8sNode(
      Provider,
      { ...cluster, labels: { role: 'x', cluster: 'y', project: 'acme' } },
      'db',
    );
    expect(node.labels).toEqual({
      role: 'db',
      cluster: 'acme-prod',
      project: 'acme',
      'node-pool': 'db-pool',
    });
  });

  it('renders the role through its own getter with the k3s version and token', async () => {
    calls.length = 0;
    expect(await resolveOutputs(k8sNode(Provider, cluster, 'master').userData)).toBe(
      `master ${JSON.stringify(BASE)}`,
    );
    await resolveOutputs(k8sNode(Provider, cluster, 'worker', { master_ip: '10.0.1.2' }).userData);
    await resolveOutputs(k8sNode(Provider, cluster, 'db', { master_ip: '10.0.1.1' }).userData);
    expect(calls).toEqual([
      ['master', BASE],
      ['worker', { ...BASE, master_ip: '10.0.1.2' }],
      ['db', { ...BASE, master_ip: '10.0.1.1' }],
    ]);
  });

  it('awaits Outputs among the role vars and passes plain ones through', async () => {
    calls.length = 0;
    const node = k8sNode(Provider, cluster, 'master', {
      floating_ip: pulumi.output('203.0.113.9'),
      project_name: 'acme',
    });
    await resolveOutputs(node.userData);
    const worker = k8sNode(Provider, cluster, 'worker', {
      master_ip: pulumi.secret('10.10.0.11'),
    });
    await resolveOutputs(worker.userData);
    expect(calls).toEqual([
      ['master', { ...BASE, floating_ip: '203.0.113.9', project_name: 'acme' }],
      ['worker', { ...BASE, master_ip: '10.10.0.11' }],
    ]);
  });
});

describe('every k8s program labels its nodes through k8sNode', () => {
  const k8s = {
    projectName: 'acme',
    environment: 'prod',
    sshPublicKey: 'ssh-ed25519 AAAA',
    labels: {},
    allowedSshIps: ['203.0.113.7/32'],
    allowedK8sApiIps: ['203.0.113.7/32'],
    k3sVersion: 'v1.37.2+k3s1',
    masterServerType: 'x',
    dbServerType: 'x',
    workerServerType: 'x',
    minWorkers: 2,
    k3sToken: 'tok',
  };
  it.each([
    ['hetzner', 'buildHetznerK8sProgram', 'fsn1'],
    ['digitalocean', 'buildDigitalOceanK8sProgram', 'nyc3'],
    ['linode', 'buildLinodeK8sProgram', 'us-east'],
    ['vultr', 'buildVultrK8sProgram', 'ewr'],
    ['scaleway', 'buildScalewayK8sProgram', 'fr-par-1'],
  ])('%s: each node carries its role and the cluster name', async (id, builder, location) => {
    const mod = await import(`../../../src/lib/iac/programs/${id}-k8s.js`);
    created.length = 0;
    await mod[builder]({ ...k8s, location })();
    const nodes = created.filter(({ name }) => /^(master|db|worker-\d+)$/.test(name));
    expect(nodes.map(({ name }) => name).sort()).toEqual(['db', 'master', 'worker-1', 'worker-2']);
    for (const { name, args } of nodes) {
      const { labels, tags } = args as { labels?: Record<string, string>; tags?: string[] };
      // Hetzner takes a label map; the others a list of `key:value` tags.
      const flat = labels ? Object.entries(labels).map(([k, v]) => `${k}:${v}`) : tags;
      const role = name.replace(/-\d+$/, '');
      expect(flat, `${id} ${name}`).toEqual(
        expect.arrayContaining(['project:acme', `role:${role}`, 'cluster:acme-prod']),
      );
    }
  });
});
