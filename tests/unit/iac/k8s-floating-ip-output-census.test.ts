/**
 * Every k8s program exports a `floatingIp` output exactly when its provider
 * says its clusters have one (`K8S_FLOATING_IP`).
 *
 * The flag is what the rest of the CLI trusts: deployK3s requires the output
 * only where it is set. A program that drops the output on a provider that
 * says it has one fails every deploy at "Pulumi outputs missing floatingIp".
 * So each program is RUN here (Pulumi's mock runtime, no cloud) and its real
 * output keys compared with the flag.
 *
 * The same outputs are then taken where a deploy takes them: deployK3s reads
 * the floating IP through infraFloatingIp, the DNS writers point the domain
 * at clusterIngressIp, and the success save records each k8s-ha side with
 * haSidesRecord. A DigitalOcean or Vultr cluster names no floating IP, points
 * its domain at the master and records none; a Hetzner, Linode or Scaleway
 * cluster points at its floating IP and records it.
 */
import * as pulumi from '@pulumi/pulumi';
import { describe, expect, it } from 'vitest';
import { clusterIngressIp, infraFloatingIp } from '../../../src/lib/deploy/k8s/ingress-ip.js';
import { k8sCensusProviders } from '../../_shared/k8s-built-ahead.js';
import { scalewayPrivateIps } from '../../_shared/scaleway-private-ips.js';

let counter = 0;
/** Every resource the current program run registered: type token and logical name. */
const registered: { type: string; name: string }[] = [];
/** A Scaleway server's IPAM addresses; scaleway-k8s.js refuses a master without one. */
const privateIps = scalewayPrivateIps();
pulumi.runtime.setMocks(
  {
    newResource(args: pulumi.runtime.MockResourceArgs) {
      counter += 1;
      registered.push({ type: args.type, name: args.name });
      // Every address field any of the programs reads, on every resource.
      const ip = `203.0.113.${counter % 250}`;
      const id = String(7_000_000 + counter);
      return {
        id,
        state: {
          ...privateIps(args, id),
          ...args.inputs,
          ipv4Address: ip,
          ipv4AddressPrivate: `10.10.0.${counter % 250}`,
          ipAddress: ip,
          address: ip,
          mainIp: ip,
          internalIp: `10.10.0.${counter % 250}`,
          subnet: ip,
        },
      };
    },
    call(args: pulumi.runtime.MockCallArgs) {
      return args.inputs;
    },
  },
  'vibecarbon',
  'test',
);

type K8sProvider = {
  NAME: string;
  SUPPORTED_TIERS: string[];
  REGIONS: Record<string, unknown>;
  DEFAULT_K8S_NODE_TYPE: string;
  K8S_FLOATING_IP: boolean;
  getK8sProgram: (config: object) => Promise<() => Promise<Record<string, unknown>>>;
};

const { haSidesRecord } = await import('../../../src/lib/deploy/orchestrator.js');
const { k8sHaSideNode } = await import('../../../src/lib/deploy/effects/k8s-ha.js');

/** The k8s sellers, and the programs built ahead of their tier. */
const k8sProviders = k8sCensusProviders('program') as unknown as [string, K8sProvider][];

describe('k8s program outputs match K8S_FLOATING_IP', () => {
  it('there are k8s providers on both sides of the flag', () => {
    const flags = new Set(k8sProviders.map(([, P]) => P.K8S_FLOATING_IP));
    expect(flags).toEqual(new Set([true, false]));
  });

  it.each(k8sProviders)('%s', async (_id, Provider) => {
    registered.length = 0;
    const node = Provider.DEFAULT_K8S_NODE_TYPE;
    const program = await Provider.getK8sProgram({
      projectName: 'acme',
      environment: 'prod',
      sshPublicKey: 'ssh-ed25519 AAAAtest test@example.com',
      location: Object.keys(Provider.REGIONS)[0],
      masterServerType: node,
      dbServerType: node,
      workerServerType: node,
      minWorkers: 1,
      maxWorkers: 2,
      k3sVersion: 'v1.37.2+k3s1',
      apiToken: 'test-token-1234',
      labels: { 'managed-by': 'vibecarbon', 'os-flavor': 'k3s' },
      allowedSshIps: ['203.0.113.5/32'],
      allowedK8sApiIps: ['203.0.113.5/32'],
      k3sToken: 'SENTINEL-k3s-token',
    });
    const outputs = await program();
    expect(Object.keys(outputs)).toContain('masterIp');
    expect(
      Object.keys(outputs).includes('floatingIp'),
      `${Provider.NAME}: floatingIp output vs K8S_FLOATING_IP`,
    ).toBe(Provider.K8S_FLOATING_IP);
    // Registration is asynchronous under the mocks: let every output resolve.
    const infra = (await new Promise((resolve) => pulumi.all(outputs).apply(resolve))) as {
      masterIp: string;
      floatingIp?: string;
    };
    expect(registered.length).toBeGreaterThan(0);

    // What a deploy does with them.
    const floatingIp = infraFloatingIp(infra);
    const cluster = (stack: string) => ({ stack, masterIp: infra.masterIp, floatingIp });
    const ingress = clusterIngressIp(cluster('prod'));
    const record = JSON.parse(
      JSON.stringify(
        haSidesRecord(
          'k8s-ha',
          [
            k8sHaSideNode('primary', cluster('prod-primary'), 'a'),
            k8sHaSideNode('standby', cluster('prod-standby'), 'b'),
          ],
          { minWorkers: 1 },
        ),
      ),
    );
    expect(infra.masterIp).toEqual(expect.any(String));
    if (Provider.K8S_FLOATING_IP) {
      expect(floatingIp).toEqual(expect.any(String));
      expect(floatingIp).toBe(infra.floatingIp);
      expect(ingress).toBe(floatingIp);
      expect(record.primary).toMatchObject({ ingressIp: floatingIp, floatingIp });
      expect(record.standby).toMatchObject({ ingressIp: floatingIp, floatingIp });
    } else {
      expect(floatingIp).toBeUndefined();
      expect(ingress).toBe(infra.masterIp);
      expect(record.primary.ingressIp).toBe(infra.masterIp);
      expect(record.standby.ingressIp).toBe(infra.masterIp);
      expect('floatingIp' in record.primary).toBe(false);
      expect('floatingIp' in record.standby).toBe(false);
    }
  });
});
