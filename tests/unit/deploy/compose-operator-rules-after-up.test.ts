/**
 * One writer per firewall rule, on compose as on k8s (ruling RV5). On a
 * provider whose programs leave the operator rules to REST
 * (OPERATOR_RULES_AFTER_UP: Vultr), the compose program declares no SSH
 * rule, and the compose and compose-ha deploys write it right after their
 * up, before their first ssh, with the function deployK3s calls
 * (writeOperatorRulesAfterUp; k8s-operator-rules-after-up.test.ts holds what
 * that does).
 *
 * The deploys are driven for real here, with `upStack` faked at its
 * boundary: the fake RUNS the program it is handed (Pulumi's mock runtime,
 * no cloud) and makes the firewall group the program declares on the fake
 * Vultr firewall API, which refuses a repeated rule as Vultr does. The REST
 * writer is the provider's own. So what the first ssh finds on the firewall
 * is what a deploy would leave there.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as pulumi from '@pulumi/pulumi';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubNoServers } from '../../_shared/no-servers.js';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';
import { vultrFirewallApi } from '../../_shared/vultr-firewall-api.js';

const fake = vi.hoisted(() => ({
  fetchWithRetry: vi.fn(),
  upStack: vi.fn(),
  waitForSSH: vi.fn(),
  seedKnownHosts: vi.fn(),
}));
vi.mock('../../../src/lib/fetch-retry.js', async (orig) => ({
  ...((await orig()) as object),
  fetchWithRetry: (...args: unknown[]) => fake.fetchWithRetry(...args),
}));
vi.mock('../../../src/lib/iac/index.js', async (orig) => ({
  ...((await orig()) as object),
  upStack: fake.upStack,
}));
vi.mock('../../../src/lib/deploy/compose/index.js', async (orig) => ({
  ...((await orig()) as object),
  waitForSSH: fake.waitForSSH,
}));
vi.mock('../../../src/lib/host-keys.js', async (orig) => ({
  ...((await orig()) as object),
  seedKnownHosts: fake.seedKnownHosts,
}));
vi.mock('../../../src/lib/deploy/utils.js', async (orig) => ({
  ...((await orig()) as object),
  generateSSHKeyPair: () => {},
}));

const { EFFECTS } = await import('../../../src/lib/deploy/effects/index.js');
const { planDeploy } = await import('../../../src/lib/deploy/plan/deploy-plan.js');
// @ts-expect-error: JS module without types
const { StateTracker, COMPOSE_HA_INFRA_STEP } = await import('../../../src/lib/deploy/state.js');
const { PROVIDERS } = await import('../../../src/lib/providers/index.js');
const { VultrProvider } = await import('../../../src/lib/providers/vultr.js');

type Registered = { type: string; name: string; inputs: Record<string, unknown> };
const registered: Registered[] = [];
pulumi.runtime.setMocks(
  {
    newResource(args: pulumi.runtime.MockResourceArgs) {
      registered.push({ type: args.type, name: args.name, inputs: args.inputs });
      const ip = '192.0.2.9';
      return {
        // Named after the resource, so two runs of a program hand a rule the same group id.
        id: `${args.name}-id`,
        state: { ...args.inputs, ipv4Address: ip, ipAddress: ip, address: ip, mainIp: ip },
      };
    },
    call: (args: pulumi.runtime.MockCallArgs) => args.inputs,
  },
  'vibecarbon',
  'test',
);

/** Run a program under the mocks; the firewall resources it registered. */
async function firewallsOf(program: () => Promise<Record<string, unknown>>) {
  registered.length = 0;
  const outputs = await program();
  // Registration is asynchronous under the mocks: let every output resolve,
  // then wait until no more resources arrive.
  await new Promise((resolve) => pulumi.all(Object.values(outputs)).apply(resolve));
  for (let seen = -1; seen !== registered.length; ) {
    seen = registered.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return registered
    .filter((r) => /firewall|securityGroup/i.test(r.type))
    .map(({ type, name, inputs }) => ({ type, name, inputs }));
}

type ComposeProvider = {
  NAME: string;
  REGIONS: Record<string, unknown>;
  DEFAULT_COMPOSE_TYPE: string;
  OPERATOR_RULES_AFTER_UP: boolean;
  getComposeProgram: (config: object) => Promise<() => Promise<Record<string, unknown>>>;
};
const providers = Object.entries(PROVIDERS) as unknown as [string, ComposeProvider][];

const OPERATOR = [{ cidr: '203.0.113.5/32' }, { cidr: '2001:db8::1/128' }];
const OPERATOR_ADDRESSES = ['203.0.113.5', '2001:db8::1'];

const declared = async (Provider: ComposeProvider, cidrs: string[]) =>
  firewallsOf(
    await Provider.getComposeProgram({
      projectName: 'acme',
      environment: 'prod',
      sshPublicKey: 'ssh-ed25519 AAAAtest test@example.com',
      location: Object.keys(Provider.REGIONS)[0],
      serverType: Provider.DEFAULT_COMPOSE_TYPE,
      labels: { 'managed-by': 'vibecarbon' },
      allowedSshIps: cidrs,
    }),
  );

/** Every port a firewall resource's inputs name, under any provider's key. */
function portsIn(value: unknown, ports = new Set<string>()) {
  if (Array.isArray(value)) for (const v of value) portsIn(v, ports);
  else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (/^(port|ports|portRange)$/.test(key)) ports.add(String(v));
      portsIn(v, ports);
    }
  }
  return ports;
}

describe('every compose program writes the operator SSH rule itself, or leaves it to REST', () => {
  it('Vultr only leaves it to REST', () => {
    expect(providers.filter(([, P]) => P.OPERATOR_RULES_AFTER_UP).map(([id]) => id)).toEqual([
      'vultr',
    ]);
  });

  it.each(providers.filter(([, P]) => !P.OPERATOR_RULES_AFTER_UP))(
    '%s: the program declares port 22 from every operator address',
    async (_id, Provider) => {
      const firewalls = await declared(
        Provider,
        OPERATOR.map((e) => e.cidr),
      );
      expect([...portsIn(firewalls)]).toContain('22');
      for (const address of OPERATOR_ADDRESSES)
        expect(JSON.stringify(firewalls)).toContain(address);
    },
  );

  describe.each(providers.filter(([, P]) => P.OPERATOR_RULES_AFTER_UP))(
    '%s: REST is the only writer',
    (_id, Provider) => {
      it('the program declares no operator port and names no operator address', async () => {
        const firewalls = await declared(
          Provider,
          OPERATOR.map((e) => e.cidr),
        );
        // The web rules are still the program's.
        expect([...portsIn(firewalls)].sort()).toEqual(['443', '80']);
        for (const address of OPERATOR_ADDRESSES) {
          expect(JSON.stringify(firewalls)).not.toContain(address);
        }
      });

      // `vibecarbon access add` saves the list, and the next up builds the
      // program from it: the same resources under the same names, so that up
      // creates no rule, and none REST made meanwhile.
      it('another operator list declares the same rules under the same names', async () => {
        const one = await declared(Provider, ['203.0.113.5/32']);
        const three = await declared(Provider, [
          '198.51.100.9/32',
          '203.0.113.5/32',
          '2001:db8::1/128',
        ]);
        expect(three).toEqual(one);
      });
    },
  );
});

// ── The deploys, on Vultr ──────────────────────────────────────────────────

const API = 'https://api.vultr.com/v2';
const IPS: Record<string, string> = {
  prod: '203.0.113.10',
  'prod-primary': '203.0.113.11',
  'prod-standby': '203.0.113.12',
};

/** What happened, in order: each up, each REST rule write, each ssh. */
let events: string[];
/** The firewall groups Vultr lists, by stack. */
let groups: Map<
  string,
  { id: string; description: string; api: ReturnType<typeof vultrFirewallApi> }
>;
/** The stacks whose group the up makes under a name the deploy does not look for. */
let misnamed: Set<string>;
/** Vultr refuses every rule create. */
let refuseCreates: boolean;
let keyPath: string;
let dir: string;
let cwd: string;

beforeEach(() => {
  events = [];
  groups = new Map();
  misnamed = new Set();
  refuseCreates = false;
  dir = createTempDir('compose-operator-rules-');
  cwd = process.cwd();
  process.chdir(dir);
  mkdirSync(join(dir, '.vibecarbon'));
  keyPath = join(dir, '.vibecarbon', 'deploy_key_prod');
  writeFileSync(keyPath, 'PRIVATE', { mode: 0o600 });
  writeFileSync(`${keyPath}.pub`, 'ssh-ed25519 AAAAtest test@example.com\n');
  stubNoServers();
  vi.spyOn(VultrProvider.prototype, 'createSSHKey').mockResolvedValue('key-1' as never);

  // The up: run the program it was handed and make the group it declares.
  fake.upStack.mockImplementation(async (stack: string, program: () => Promise<never>) => {
    const firewalls = await firewallsOf(program);
    const description = misnamed.has(stack) ? `other-${stack}-firewall` : `acme-${stack}-firewall`;
    const id = `gid-${stack}`;
    const api = vultrFirewallApi({ groupId: id, description });
    for (const r of firewalls.filter((f) => /firewallRule/.test(f.type))) {
      api.create({
        ip_type: r.inputs.ipType,
        protocol: r.inputs.protocol,
        subnet: r.inputs.subnet,
        subnet_size: r.inputs.subnetSize,
        port: r.inputs.port,
        notes: r.inputs.notes,
      });
    }
    api.calls.length = 0;
    groups.set(stack, { id, description, api });
    events.push(`up ${stack}`);
    return { outputs: { serverIp: IPS[stack], serverId: `srv-${stack}`, firewallId: id } };
  });

  fake.fetchWithRetry.mockImplementation(async (url: string, init?: RequestInit) => {
    const path = url.slice(API.length).split('?')[0];
    const method = init?.method ?? 'GET';
    if (method === 'GET' && path === '/firewalls') {
      const firewall_groups = [...groups.values()].map(({ id, description }) => ({
        id,
        description,
      }));
      return { ok: true, status: 200, json: async () => ({ firewall_groups, meta: {} }) };
    }
    const group = [...groups.values()].find((g) => path.startsWith(`/firewalls/${g.id}/`));
    if (!group) throw new Error(`unexpected ${method} ${path}`);
    if (method === 'POST' && refuseCreates) {
      return { ok: false, status: 500, json: async () => ({ error: 'Internal error' }) };
    }
    const before = group.api.calls.length;
    const res = await group.api.fetch(url, init);
    for (const c of group.api.calls.slice(before)) {
      events.push(`rest ${c.method} ${group.description} ${c.rule}`);
    }
    return res;
  });

  fake.waitForSSH.mockImplementation(async (ip: string) => {
    events.push(`ssh ${ip}`);
    return true;
  });
  fake.seedKnownHosts.mockImplementation(async (_path: string, ip: string) => {
    events.push(`keyscan ${ip}`);
    return true;
  });
});

afterEach(() => {
  process.chdir(cwd);
  for (const mock of Object.values(fake)) mock.mockReset();
  vi.restoreAllMocks();
});

const WEB = [
  'v4 tcp 0.0.0.0/0 443 https',
  'v4 tcp 0.0.0.0/0 80 http',
  'v6 tcp ::/0 443 https',
  'v6 tcp ::/0 80 http',
];
const SSH = ['v4 tcp 203.0.113.5/32 22 operator-22', 'v6 tcp 2001:db8::1/128 22 operator-22'];
const sshWrites = (stack: string) => [
  `rest POST acme-${stack}-firewall v4 tcp 203.0.113.5/32 22`,
  `rest POST acme-${stack}-firewall v6 tcp 2001:db8::1/128 22`,
];

describe('Vultr compose: provision-server writes the SSH rule after its up, before its first ssh', () => {
  const ctx = (): Record<string, unknown> => ({
    projectConfig: { projectName: 'acme', operatorCidrs: OPERATOR },
    environment: 'prod',
    region: 'ewr',
    serverType: undefined,
    apiToken: 'test-token',
    s3Config: { bucket: 'b', region: 'ewr' },
    sshKeyPath: keyPath,
    envConfig: { provider: 'vultr' },
    state: { invalidateStep: () => {} },
    serverIp: null,
  });

  it('the up, then the rule for every operator address, then the ssh wait and the host-key scan', async () => {
    let atFirstSsh: string[] | undefined;
    fake.waitForSSH.mockImplementationOnce(async (ip: string) => {
      atFirstSsh = groups.get('prod')?.api.summary();
      events.push(`ssh ${ip}`);
      return true;
    });

    await EFFECTS.provisionServer(ctx());

    expect(events).toEqual([
      'up prod',
      ...sshWrites('prod'),
      'ssh 203.0.113.10',
      'keyscan 203.0.113.10',
    ]);
    // What the first ssh finds: the operator is let in on 22, the web is the
    // program's, and a compose server gets no Kubernetes API rule.
    expect(atFirstSsh).toEqual([...WEB, ...SSH].sort());
  });

  it('a firewall Vultr does not list stops the deploy with its own message, before any ssh', async () => {
    misnamed.add('prod');
    await expect(EFFECTS.provisionServer(ctx())).rejects.toThrow(
      "The up made the firewall acme-prod-firewall, but Vultr does not list it, so the operator's SSH rules could not be written. Run the deploy again: it writes them after the up.",
    );
    expect(events).toEqual(['up prod']);
    expect(fake.waitForSSH).not.toHaveBeenCalled();
    expect(fake.seedKnownHosts).not.toHaveBeenCalled();
  });

  it('a rule Vultr refuses to make stops the deploy with the write’s message, before any ssh', async () => {
    refuseCreates = true;
    await expect(EFFECTS.provisionServer(ctx())).rejects.toThrow(
      /Vultr firewall rule create failed: Internal error/,
    );
    expect(fake.waitForSSH).not.toHaveBeenCalled();
    expect(fake.seedKnownHosts).not.toHaveBeenCalled();
  });
});

describe('Vultr compose-ha: provision-servers writes the SSH rule on both firewalls before the step completes', () => {
  const ctx = (state: unknown): Record<string, unknown> => ({
    projectConfig: { projectName: 'acme', operatorCidrs: OPERATOR },
    environment: 'prod',
    sshKeyPath: keyPath,
    region: 'ewr',
    secondaryRegion: 'ord',
    serverType: VultrProvider.DEFAULT_COMPOSE_TYPE,
    serverTypeRequested: true,
    apiToken: 'test-token',
    imageRef: 'ghcr.io/owner/repo:tag',
    envConfig: { provider: 'vultr' },
    s3Config: { stateBucket: 'state-a' },
    state,
    onProgress: () => {},
  });

  it('both ups, then the rule for every operator address on each side', async () => {
    const state = new StateTracker('acme', 'prod');
    await EFFECTS.haProvisionServers(ctx(state));

    expect(events.slice(0, 2).sort()).toEqual(['up prod-primary', 'up prod-standby']);
    expect(events.slice(2)).toEqual([...sshWrites('prod-primary'), ...sshWrites('prod-standby')]);
    for (const side of ['prod-primary', 'prod-standby']) {
      expect(groups.get(side)?.api.summary(), side).toEqual([...WEB, ...SSH].sort());
    }
    expect(state.getStepResult(COMPOSE_HA_INFRA_STEP)).toBeTruthy();
  });

  it('a side whose firewall Vultr does not list stops the deploy, and the next run does both ups again', async () => {
    const state = new StateTracker('acme', 'prod');
    misnamed.add('prod-standby');
    await expect(EFFECTS.haProvisionServers(ctx(state))).rejects.toThrow(
      /acme-prod-standby-firewall, but Vultr does not list it/,
    );
    // The step never completed, so nothing lets the next deploy skip its ups.
    expect(state.getStepResult(COMPOSE_HA_INFRA_STEP)).toBeFalsy();
  });

  it('the first ssh is a later step of the plan', () => {
    const steps = planDeploy('compose-ha').map((s: { name: string }) => s.name);
    const provision = steps.indexOf('provision-servers');
    expect(provision).toBeGreaterThanOrEqual(0);
    for (const reach of ['wait-for-ssh', 'seed-known-hosts']) {
      expect(steps.indexOf(reach), reach).toBeGreaterThan(provision);
    }
  });
});

// A third place that runs a compose program's up would make a firewall no
// operator can reach on Vultr: every one writes the rules after its up.
describe('every function that builds a compose program writes the operator rules after its up', () => {
  const sites = sourceFiles(join(REPO_ROOT, 'src'), {
    exts: ['.js', '.mjs'],
    relativeTo: REPO_ROOT,
  }).filter((file) => /await Provider\.getComposeProgram\(\{/.test(readRepoFile(file)));

  it('the build sites are the compose and compose-ha provision effects', () => {
    expect(sites.sort()).toEqual([
      'src/lib/deploy/effects/compose-ha.js',
      'src/lib/deploy/effects/index.js',
    ]);
  });

  it.each(sites)('%s', (file) => {
    const src = readRepoFile(file);
    const write = src.indexOf('await writeOperatorRulesAfterUp({');
    expect(write).toBeGreaterThan(src.lastIndexOf('upStack('));
    expect(src.indexOf('await writeOperatorRulesAfterUp({', write + 1)).toBe(-1);
  });
});
