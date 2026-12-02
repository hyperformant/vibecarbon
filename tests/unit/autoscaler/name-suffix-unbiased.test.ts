/**
 * The 8-character suffix of an autoscaler-created server's name
 * (`<cluster>-ca-<suffix>`) draws every character with crypto.randomInt over
 * exactly the 36 base36 characters, so each is equally likely. A random byte
 * modulo 36 gave '0' to '3' 8 chances in 256 and every other character 7.
 *
 * node:crypto's randomInt is replaced with a recorded sequence: the suffix
 * must be exactly that sequence mapped onto the alphabet, one call per
 * character, each asking for a number below 36.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const draws = vi.hoisted(() => ({ next: [] as number[], calls: [] as unknown[][] }));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    randomInt: (...args: unknown[]) => {
      draws.calls.push(args);
      const n = draws.next.shift();
      if (n === undefined) throw new Error('randomInt called more often than the test expected');
      return n;
    },
  };
});

// @ts-expect-error JS module without types
const { GroupManager } = await import('../../../src/autoscaler/groups.js');

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

function manager() {
  const provider = {
    createServer: vi.fn(() => new Promise(() => {})),
    deleteServer: vi.fn(),
    listServers: vi.fn().mockResolvedValue([]),
    findFirewallByName: vi.fn().mockResolvedValue({ id: 777 }),
    listNetworks: vi.fn().mockResolvedValue([{ id: 999, name: 'acme-prod-network' }]),
  };
  const config = {
    provider: 'testprov',
    providerIdPrefix: 'testprov://',
    clusterName: 'acme-prod',
    nodeGroups: {
      'worker-pool': {
        minSize: 0,
        maxSize: 4,
        serverType: 'cx23',
        region: 'nbg1',
        image: 'ubuntu-26.04',
        cloudInit: '#cloud-config\n',
        serverLabels: { 'managed-by': 'vibecarbon' },
        nodeLabels: {},
        taints: [],
        podsPerNode: 110,
      },
    },
    sshKeyName: 'acme-prod-nbg1-key',
    firewallName: 'acme-prod-firewall',
    networkName: 'acme-prod-network',
  };
  return new GroupManager({ config, provider, providerIdPrefix: 'testprov://', log: () => {} });
}

describe('autoscaler server name suffix', () => {
  beforeEach(() => {
    draws.next = [];
    draws.calls = [];
  });

  it('is eight randomInt(36) draws mapped onto base36, the extremes included', async () => {
    const sequence = [0, 35, 3, 4, 10, 25, 34, 1];
    draws.next = [...sequence];
    const gm = manager();
    await gm.increaseSize('worker-pool', 1);
    const [node] = gm.nodeGroupNodes('worker-pool');
    const suffix = sequence.map((n) => ALPHABET[n]).join('');
    expect(node.id).toBe(`pending:acme-prod-ca-${suffix}`);
    expect(draws.calls).toEqual(Array.from({ length: 8 }, () => [36]));
    expect(draws.next).toEqual([]);
  });
});
