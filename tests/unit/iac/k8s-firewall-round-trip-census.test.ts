/**
 * Census: after any REST write to an HA side's firewall, k8s-ha cluster or
 * compose-ha server, the next up plans no rule change.
 *
 * Every up refreshes first (src/lib/iac/index.js prepareStackForUp), so the
 * live rule list, REST-written rules included, lands in state, and the up
 * then resets the firewall to the rules its program declares. Hetzner,
 * DigitalOcean, Linode and Scaleway declare their inbound rules inline on
 * one resource, in both their k8s and compose programs. Two REST writers
 * touch those rules: the operator push (applyOperatorCidrs: `vibecarbon
 * access`, the deploy) and the HA replication opener
 * (buildReplicationFirewallRules: UDP 51821 from the peer's database node,
 * on compose-ha the peer server). The operator rules survive because every
 * program builder declares them from the saved operatorCidrs. The
 * replication rule had no saved input, so every k8s-ha scale dropped it on
 * both clusters and every failover on the standby, every compose-ha up after
 * the first dropped it on both servers, and on Hetzner (`replaceOnChanges:
 * ['*']`) each of those ups replaced the whole firewall. Now the programs
 * declare it from the peer's recorded address (replicationPeerIpFor).
 *
 * That only holds while the declared rule equals what REST writes, field for
 * field and in order: a rule differing in a description, a port string, a
 * CIDR form or its place keeps the drop alive. So each program is RUN here
 * (Pulumi's mock runtime, no cloud), its declared inbound rules mapped to the
 * provider's REST wire shape, and checked against the provider's own REST
 * writers.
 *
 * A provider whose programs leave the operator rules to REST
 * (OPERATOR_RULES_AFTER_UP: Vultr) keeps REST as the only writer of all
 * three ports (ruling RV5): its programs must declare none of them.
 *
 * Walks the registry, not a hand list: the k8s providers
 * (k8sCensusProviders) and every provider that sells compose-ha. Each must
 * have a wire mapping below or be a REST-only writer.
 */
import { join } from 'node:path';
import * as pulumi from '@pulumi/pulumi';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROVIDERS } from '../../../src/lib/providers/index.js';
import { canonicalScalewayRule } from '../../../src/lib/providers/scaleway.js';
import { buildProgramConfig } from '../../../src/lib/scale-plan.js';
import { k8sCensusProviders } from '../../_shared/k8s-built-ahead.js';
import { escapeRegExp } from '../../_shared/regexp.js';
import { listedRule, SCALEWAY_SMTP_DROPS } from '../../_shared/scaleway-listed-rules.js';
import { scalewayPrivateIps } from '../../_shared/scaleway-private-ips.js';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';
import { CODE, findCalls, functionRanges, lex, matchBracket } from '../helpers/js-call-scan.js';

let counter = 0;
const registered: { type: string; name: string; inputs: Record<string, unknown> }[] = [];
/** A Scaleway server's IPAM addresses; scaleway-k8s.js refuses a master without one. */
const privateIps = scalewayPrivateIps();
pulumi.runtime.setMocks(
  {
    newResource(args: pulumi.runtime.MockResourceArgs) {
      counter += 1;
      registered.push({ type: args.type, name: args.name, inputs: args.inputs });
      const ip = `192.0.2.${counter % 250}`;
      const id = String(8_000_000 + counter);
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

type Rule = Record<string, unknown>;
type Registered = (typeof registered)[number];

type Program = (config: object) => Promise<() => Promise<Record<string, unknown>>>;
type K8sProvider = {
  NAME: string;
  REGIONS: Record<string, unknown>;
  DEFAULT_K8S_NODE_TYPE: string;
  DEFAULT_COMPOSE_TYPE: string;
  OPERATOR_RULES_AFTER_UP: boolean;
  getK8sProgram: Program;
  getComposeProgram: Program;
  new (
    token: string,
  ): {
    buildReplicationFirewallRules: (firewall: object, peerIp: string) => Rule[] | null;
    applyOperatorCidrs: (args: { firewallName: string; cidrs: string[] }) => Promise<boolean>;
    findFirewallByName: (name: string) => Promise<object | null>;
    setFirewallRules: (id: unknown, rules: Rule[], basis?: object) => Promise<void>;
  };
};

const PEER = '203.0.113.7';
const NEW_PEER = '198.51.100.70';
const OPERATOR = ['203.0.113.5/32', '2001:db8::1/128'];
const REPLICATION_PORT = '51821';
const OPERATOR_PORTS = ['22', '6443'];

/** A defined-values-only copy: the API leaves an unset field out, as these mappings do. */
const present = (o: Rule): Rule =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/**
 * Per provider: the Pulumi type of the one resource that holds the inbound
 * rules, how its declared rules read on the provider's REST API (what the
 * refresh and every REST writer see), and the firewall object that
 * provider's findFirewallByName returns around them. Nothing else: the REST
 * rules are always made by the provider's own writers.
 *
 * `canon`, where a provider has one, is how two rule lists compare: the API
 * lists a rule in its own spelling, so what REST writes and what the API
 * lists are equal when they mean the same rules, in the same order. Without
 * one, they compare field for field.
 */
const INLINE: Record<
  string,
  {
    type: string;
    toWire: (inputs: Record<string, unknown>) => Rule[];
    wrap: (rules: Rule[]) => object;
    canon?: (rules: Rule[]) => unknown[];
  }
> = {
  // hcloud `rules[]` -> the Hetzner API's firewall `rules[]`. The API reads an
  // unset description back as none: a rule REST wrote has no description key.
  hetzner: {
    type: 'hcloud:index/firewall:Firewall',
    toWire: (inputs) =>
      (inputs.rules as Rule[]).map((r) =>
        present({
          direction: r.direction,
          protocol: r.protocol,
          port: r.port,
          source_ips: r.sourceIps ?? [],
          destination_ips: r.destinationIps ?? [],
          description: r.description,
        }),
      ),
    wrap: (rules) => ({ id: 1, rules }),
  },
  // digitalocean `inboundRules[]` -> the DigitalOcean API's `inbound_rules[]`.
  digitalocean: {
    type: 'digitalocean:index/firewall:Firewall',
    toWire: (inputs) =>
      (inputs.inboundRules as Rule[]).map((r) =>
        present({
          protocol: r.protocol,
          ports: r.portRange,
          sources: present({
            addresses: r.sourceAddresses,
            droplet_ids: r.sourceDropletIds,
            load_balancer_uids: r.sourceLoadBalancerUids,
            kubernetes_ids: r.sourceKubernetesIds,
            tags: r.sourceTags,
          }),
        }),
      ),
    wrap: (rules) => ({ id: 'fw', inbound_rules: rules, outbound_rules: [] }),
  },
  // linode `inbounds[]` (plural ipv4s/ipv6s) -> the Linode API's ordered
  // `rules.inbound[]` (`addresses.{ipv4,ipv6}`).
  linode: {
    type: 'linode:index/firewall:Firewall',
    toWire: (inputs) =>
      (inputs.inbounds as Rule[]).map((r) =>
        present({
          label: r.label,
          description: r.description,
          action: r.action,
          protocol: r.protocol,
          ports: r.ports,
          addresses: present({ ipv4: r.ipv4s, ipv6: r.ipv6s }),
        }),
      ),
    wrap: (rules) => ({
      id: 1,
      rules: { inbound: rules, inbound_policy: 'DROP', outbound: [], outbound_policy: 'ACCEPT' },
    }),
  },
  // scaleway `inboundRules[]` (one port, one ipRange each) -> the Instance
  // API's security-group rules as it lists them: a host range bare, a single
  // port with `dest_port_to: null`, after the six non-editable outbound SMTP
  // drops every group lists first (terraform-provider-scaleway v2.92.1
  // cassettes, internal/services/instance/testdata/security-group-basic and
  // security-group-rules-ip-ranges; tests/_shared/scaleway-listed-rules.ts).
  // Around them, the augmented group ScalewayProvider.findFirewallByName
  // returns (`zone` and `rules` added). Compared through the provider's own
  // canonical rule form, and only the editable rules: a PUT sets those, and
  // the SMTP drops stay whatever it sends.
  scaleway: {
    type: 'scaleway:instance/securityGroup:SecurityGroup',
    toWire: (inputs) =>
      (inputs.inboundRules as Rule[]).map((r, i) =>
        listedRule(r as Parameters<typeof listedRule>[0], i + 1),
      ),
    wrap: (rules) => ({ id: 'sg', zone: 'fr-par-1', rules: [...SCALEWAY_SMTP_DROPS, ...rules] }),
    canon: (rules) => rules.filter((r) => r.editable !== false).map(canonicalScalewayRule),
  },
};

type Tier = 'k8s' | 'compose';

/**
 * Per tier: the providers walked, and the config one HA side's program is
 * built from (the `prod-primary` stack), before the case's own fields.
 */
const TIERS: Record<
  Tier,
  {
    providers: [string, K8sProvider][];
    build: (P: K8sProvider, extra: object) => ReturnType<Program>;
  }
> = {
  k8s: {
    providers: k8sCensusProviders('program') as unknown as [string, K8sProvider][],
    build: (P, extra) =>
      P.getK8sProgram({
        projectName: 'acme',
        environment: 'prod-primary',
        sshPublicKey: 'ssh-ed25519 AAAAtest test@example.com',
        existingSshKeyId: '4242',
        location: Object.keys(P.REGIONS)[0],
        masterServerType: P.DEFAULT_K8S_NODE_TYPE,
        dbServerType: P.DEFAULT_K8S_NODE_TYPE,
        workerServerType: P.DEFAULT_K8S_NODE_TYPE,
        minWorkers: 1,
        maxWorkers: 2,
        k3sVersion: 'v1.37.2+k3s1',
        labels: { 'managed-by': 'vibecarbon', 'os-flavor': 'k3s' },
        allowedSshIps: OPERATOR,
        allowedK8sApiIps: OPERATOR,
        k3sToken: 'SENTINEL-k3s-token',
        ...extra,
      }),
  },
  // As haProvisionServers builds each compose-ha side's program.
  compose: {
    providers: (Object.entries(PROVIDERS) as unknown as [string, K8sProvider][]).filter(([, P]) =>
      (P as unknown as { SUPPORTED_TIERS: string[] }).SUPPORTED_TIERS.includes('compose-ha'),
    ),
    build: (P, extra) =>
      P.getComposeProgram({
        projectName: 'acme',
        environment: 'prod-primary',
        sshPublicKey: 'ssh-ed25519 AAAAtest test@example.com',
        existingSshKeyId: '4242',
        location: Object.keys(P.REGIONS)[0],
        serverType: P.DEFAULT_COMPOSE_TYPE,
        labels: { 'managed-by': 'vibecarbon', role: 'primary' },
        allowedSshIps: OPERATOR,
        ...extra,
      }),
  },
};
const TIER_IDS = Object.keys(TIERS) as Tier[];
const inlineOf = (tier: Tier) =>
  TIERS[tier].providers.filter(([, P]) => !P.OPERATOR_RULES_AFTER_UP);
const restOnlyOf = (tier: Tier) =>
  TIERS[tier].providers.filter(([, P]) => P.OPERATOR_RULES_AFTER_UP);
/** `[tier, id, Provider]` for every provider of every tier `pick` returns. */
const cases = (pick: (tier: Tier) => [string, K8sProvider][]) =>
  TIER_IDS.flatMap((tier) => pick(tier).map(([id, P]) => [tier, id, P] as const));

/** Run one HA side's program under the mocks; every resource it registered. */
async function run(
  tier: Tier,
  Provider: K8sProvider,
  extra: Record<string, unknown>,
): Promise<Registered[]> {
  registered.length = 0;
  const program = await TIERS[tier].build(Provider, extra);
  const outputs = await program();
  // Registration is asynchronous under the mocks: let every output resolve,
  // then wait until no more resources arrive.
  await new Promise((resolve) => pulumi.all(Object.values(outputs)).apply(resolve));
  for (let seen = -1; seen !== registered.length; ) {
    seen = registered.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return [...registered];
}

/** A rule list as its provider compares two (INLINE `canon`), or as given. */
const canon = (id: string, rules: Rule[] | null) =>
  rules === null ? null : (INLINE[id].canon ?? ((r: Rule[]) => r))(rules);

/** The declared inbound rules in REST wire shape, in declared order. */
async function declared(
  tier: Tier,
  id: string,
  Provider: K8sProvider,
  extra: Record<string, unknown>,
) {
  const { type, toWire } = INLINE[id];
  const firewalls = (await run(tier, Provider, extra)).filter((r) => r.type === type);
  expect(firewalls, `${Provider.NAME} ${tier}: one ${type}`).toHaveLength(1);
  return toWire(firewalls[0].inputs);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('HA firewall round trip census', () => {
  it.each(TIER_IDS)(
    'every %s provider either declares its rules inline here or leaves them to REST',
    (tier) => {
      expect(
        inlineOf(tier)
          .map(([id]) => id)
          .sort(),
      ).toEqual(Object.keys(INLINE).sort());
    },
  );

  // Where a refresh does not read the rules back in place, the first up after
  // a REST insert rewrites the group to the declared list, and the e2e scale
  // check takes the declared peer as its proof instead of the markers
  // (tests/e2e/checks/scale-ha.ts). Scaleway's provider rebuilds a rule it
  // finds at another index (ScalewayProvider.K8S_FIREWALL_RULES_READ_BACK_IN_PLACE).
  it('only Scaleway reads its inline rules back out of place', () => {
    expect(
      inlineOf('k8s')
        .filter(
          ([, P]) =>
            !(P as unknown as { K8S_FIREWALL_RULES_READ_BACK_IN_PLACE: boolean })
              .K8S_FIREWALL_RULES_READ_BACK_IN_PLACE,
        )
        .map(([id]) => id),
    ).toEqual(['scaleway']);
  });

  describe.each(cases(inlineOf))(
    '%s %s: the declared list is what REST leaves',
    (tier, id, Provider) => {
      const provider = () => new Provider('census-token');

      it('a side with no recorded peer declares no replication rule', async () => {
        const rules = await declared(tier, id, Provider, {});
        expect(JSON.stringify(rules)).not.toContain(REPLICATION_PORT);
      });

      it('a side with a recorded peer declares the rule from that address, once', async () => {
        const rules = await declared(tier, id, Provider, { replicationPeerIp: PEER });
        const replication = rules.filter((r) => JSON.stringify(r).includes(REPLICATION_PORT));
        expect(replication).toHaveLength(1);
        expect(JSON.stringify(replication[0])).toContain(PEER);
      });

      it('the first deploy: REST adds exactly the rule the next up declares, in the order the REST writers produce', async () => {
        const without = await declared(tier, id, Provider, {});
        const withPeer = await declared(tier, id, Provider, { replicationPeerIp: PEER });
        // What the deploy's REST opener writes on the firewall the first up
        // made (no peer recorded yet), compared whole and in order with what
        // the next up declares once the peer is recorded.
        const written = provider().buildReplicationFirewallRules(
          INLINE[id].wrap(structuredClone(without)),
          PEER,
        );
        expect(canon(id, written)).toEqual(canon(id, withPeer));
      });

      it('once declared, the REST opener has nothing to write', async () => {
        const withPeer = await declared(tier, id, Provider, { replicationPeerIp: PEER });
        expect(
          provider().buildReplicationFirewallRules(INLINE[id].wrap(withPeer), PEER),
        ).toBeNull();
      });

      it('a replaced peer: REST moves the rule to the new address, which the next up declares', async () => {
        const old = await declared(tier, id, Provider, { replicationPeerIp: PEER });
        const next = await declared(tier, id, Provider, { replicationPeerIp: NEW_PEER });
        expect(
          canon(
            id,
            provider().buildReplicationFirewallRules(
              INLINE[id].wrap(structuredClone(old)),
              NEW_PEER,
            ),
          ),
        ).toEqual(canon(id, next));
      });

      it('the operator push with the saved CIDRs PUTs the declared list back unchanged', async () => {
        const withPeer = await declared(tier, id, Provider, { replicationPeerIp: PEER });
        const p = provider();
        vi.spyOn(p, 'findFirewallByName').mockResolvedValue(
          INLINE[id].wrap(structuredClone(withPeer)),
        );
        const set = vi.spyOn(p, 'setFirewallRules').mockResolvedValue(undefined);
        expect(
          await p.applyOperatorCidrs({
            firewallName: 'acme-prod-primary-firewall',
            cidrs: OPERATOR,
          }),
        ).toBe(true);
        expect(set).toHaveBeenCalledTimes(1);
        expect(canon(id, set.mock.calls[0][1])).toEqual(canon(id, withPeer));
      });

      // `vibecarbon access` saves the new list, then pushes it (operator-ip.js):
      // the next up builds the program from the saved list, and must declare
      // exactly what the push left, the replication rule included.
      it.each([
        ['moved addresses', ['198.51.100.9/32', '2001:db8::9/128']],
        ['an IPv4 address only', ['198.51.100.9/32']],
      ])(
        'the operator push with new CIDRs (%s) PUTs what the program declares from them',
        async (_what, cidrs) => {
          const before = await declared(tier, id, Provider, { replicationPeerIp: PEER });
          const after = await declared(tier, id, Provider, {
            replicationPeerIp: PEER,
            allowedSshIps: cidrs,
            allowedK8sApiIps: cidrs,
          });
          expect(after, 'the new CIDRs change the declared list').not.toEqual(before);
          const p = provider();
          vi.spyOn(p, 'findFirewallByName').mockResolvedValue(
            INLINE[id].wrap(structuredClone(before)),
          );
          const set = vi.spyOn(p, 'setFirewallRules').mockResolvedValue(undefined);
          expect(
            await p.applyOperatorCidrs({ firewallName: 'acme-prod-primary-firewall', cidrs }),
          ).toBe(true);
          expect(set).toHaveBeenCalledTimes(1);
          expect(canon(id, set.mock.calls[0][1])).toEqual(canon(id, after));
        },
      );
    },
  );

  describe.each(cases(restOnlyOf))(
    '%s %s: REST is the only writer (RV5)',
    (tier, _id, Provider) => {
      it('the program declares none of 22, 6443 or 51821, peer or no peer', async () => {
        const resources = await run(tier, Provider, { replicationPeerIp: PEER });
        const firewallInputs = resources
          .filter((r) => /firewall/i.test(r.type))
          .map((r) => r.inputs);
        expect(firewallInputs.length).toBeGreaterThan(0);
        const ports = new Set<string>();
        const walk = (v: unknown) => {
          if (Array.isArray(v)) v.forEach(walk);
          else if (v && typeof v === 'object') {
            for (const [k, x] of Object.entries(v)) {
              if (/^(port|ports|portRange|destPortFrom|destPortTo)$/.test(k)) ports.add(String(x));
              walk(x);
            }
          }
        };
        walk(firewallInputs);
        expect(ports.size).toBeGreaterThan(0);
        for (const port of [...OPERATOR_PORTS, REPLICATION_PORT])
          expect([...ports]).not.toContain(port);
        expect(JSON.stringify(firewallInputs)).not.toContain(PEER);
      });
    },
  );
});

// ── Every program build site reads the peer through the one helper ─────────

type Site = {
  file: string;
  line: number;
  args: string;
  fn: string;
  fnText: string;
  /** the call's offset in fnText */
  at: number;
};

/** Every call of `<method>(` in a source text (a member call included), with its function. */
function buildSitesIn(file: string, text: string, method = 'getK8sProgram'): Site[] {
  const { mask, errors } = lex(text);
  if (errors.length > 0) throw new Error(`${file}: cannot scan soundly: ${errors[0]}`);
  const ranges = functionRanges(text, mask);
  const sites: Site[] = [];
  for (const m of text.matchAll(new RegExp(`(?<![\\w$])${method}\\s*\\(`, 'g'))) {
    const at = m.index ?? 0;
    if (mask[at] !== CODE) continue;
    const paren = at + m[0].length - 1;
    const close = matchBracket(text, mask, paren);
    if (close === -1) throw new Error(`${file}: ${method}( never closes`);
    // `static async getK8sProgram(config) {`: a definition, not a call.
    if (/^\s*\{/.test(text.slice(close + 1))) continue;
    const fn = ranges
      .filter((r) => r.start <= at && at <= r.end)
      .sort((a, b) => b.start - a.start)[0];
    if (!fn) throw new Error(`${file}: ${method}( outside any function`);
    sites.push({
      file,
      line: text.slice(0, at).split('\n').length,
      args: text.slice(paren + 1, close).trim(),
      fn: fn.name,
      fnText: text.slice(fn.start, fn.end + 1),
      at: at - fn.start,
    });
  }
  return sites;
}

/**
 * What is wrong with one build site: the function that builds the program
 * must read the peer with replicationPeerIpFor for the stack its up runs,
 * and hand the result to the program through the config it spreads.
 */
function peerInputProblems(site: Site): string[] {
  const where = `${site.file}:${site.line} (${site.fn})`;
  const problems: string[] = [];
  const reads = findCalls(site.fnText, ['replicationPeerIpFor']);
  const ups = findCalls(site.fnText, ['upStack']);
  if (reads.length !== 1)
    problems.push(`${where}: ${reads.length} replicationPeerIpFor( calls, want 1`);
  if (ups.length !== 1) problems.push(`${where}: ${ups.length} upStack( calls, want 1`);
  if (reads.length === 1 && ups.length === 1 && reads[0].args[1] !== ups[0].args[0]) {
    problems.push(
      `${where}: the peer is read for ${reads[0].args[1]}, the up runs ${ups[0].args[0]}`,
    );
  }
  if (!/^\{\s*\.\.\.programConfig\b/.test(site.args)) {
    problems.push(`${where}: the program is not built from ...programConfig`);
  }
  const { mask } = lex(site.fnText);
  const decl = /\bconst programConfig\s*=\s*/.exec(site.fnText);
  if (!decl || mask[decl.index] !== CODE) {
    problems.push(`${where}: no programConfig is built here`);
  } else {
    const rest = site.fnText.slice(decl.index + decl[0].length);
    const open = decl.index + decl[0].length + rest.search(/[({]/);
    const value = site.fnText.slice(open, matchBracket(site.fnText, mask, open) + 1);
    const field = configFieldValue(mask, open, value);
    if (field === null) {
      problems.push(`${where}: programConfig carries no replicationPeerIp`);
    } else if (reads.length === 1 && !isTheRead(site.fnText, field, reads[0].at)) {
      problems.push(
        `${where}: programConfig's replicationPeerIp is not what replicationPeerIpFor( returned`,
      );
    }
  }
  return problems;
}

/**
 * The `replicationPeerIp` property of the config value at `open` (a code
 * position): where its value starts, or the variable a shorthand names. Null
 * when the config has no such property.
 */
function configFieldValue(
  mask: Uint8Array,
  open: number,
  value: string,
): { at: number } | { name: string } | null {
  for (const m of value.matchAll(/(?<![\w$.])replicationPeerIp(?![\w$])\s*(:)?\s*/g)) {
    const at = open + (m.index ?? 0);
    if (mask[at] !== CODE) continue;
    if (m[1]) return { at: at + m[0].length };
    if (/^[,}]/.test(value.slice((m.index ?? 0) + m[0].length))) {
      return { name: 'replicationPeerIp' };
    }
  }
  return null;
}

/**
 * Whether the config field carries the read's result: its value is the
 * `replicationPeerIpFor(` call itself, or a variable the call is assigned to
 * (`x = replicationPeerIpFor(`, `const x = ...`).
 */
function isTheRead(text: string, field: { at: number } | { name: string }, readAt: number) {
  let name: string;
  if ('at' in field) {
    if (field.at === readAt) return true;
    const ident = /^([A-Za-z_$][\w$]*)\s*[,}\n]/.exec(text.slice(field.at));
    if (!ident) return false;
    name = ident[1];
  } else {
    name = field.name;
  }
  return new RegExp(`(?<![\\w$.])${escapeRegExp(name)}\\s*=\\s*$`).test(text.slice(0, readAt));
}

describe('every k8s program build site declares the peer from the one helper', () => {
  const sites = sourceFiles(join(REPO_ROOT, 'src'), {
    exts: ['.js', '.mjs'],
    relativeTo: REPO_ROOT,
  })
    .filter((file) => readRepoFile(file).includes('getK8sProgram'))
    .flatMap((file) => buildSitesIn(file, readRepoFile(file)));

  it('the build sites are the two ups that run a k8s program', () => {
    expect(sites.map((s) => `${s.file} ${s.fn}`).sort()).toEqual([
      'src/lib/deploy/k8s/k3s.js deployK3sSteps',
      'src/lib/iac/converge-cluster.js convergeClusterInfra',
    ]);
  });

  it.each(sites.map((s) => [`${s.file}:${s.line}`, s] as const))(
    '%s reads replicationPeerIpFor for its own stack',
    (_where, site) => {
      expect(peerInputProblems(site)).toEqual([]);
    },
  );

  it('buildProgramConfig hands replicationPeerIp to the program unchanged', () => {
    const config = buildProgramConfig({
      projectName: 'acme',
      environment: 'prod-standby',
      sshPublicKey: 'ssh-ed25519 AAAA',
      allowedCidrs: OPERATOR,
      existingSshKeyId: '4242',
      location: 'hel1',
      newValues: {},
      currentMasterType: 'cx23',
      currentDbType: 'cx23',
      currentWorkerType: 'cx23',
      persistedMinWorkers: 1,
      persistedMaxWorkers: 3,
      k3sVersion: 'v1.37.2+k3s1',
      labels: {},
      replicationPeerIp: PEER,
    });
    expect(config.replicationPeerIp).toBe(PEER);
  });

  // The pin bites: each site fails the moment its read goes or drifts.
  describe('bite', () => {
    const site = (file: string) => {
      const found = sites.find((s) => s.file === file);
      if (!found) throw new Error(`no build site in ${file}`);
      return found;
    };
    const mutate = (file: string, from: RegExp, to: string) => {
      const s = site(file);
      const fnText = s.fnText.replace(from, to);
      expect(fnText, `${file}: the mutation applies`).not.toBe(s.fnText);
      return peerInputProblems({ ...s, fnText });
    };

    it.each(['src/lib/deploy/k8s/k3s.js', 'src/lib/iac/converge-cluster.js'])(
      '%s: no read, a read for another stack, or a config without it all fail',
      (file) => {
        expect(mutate(file, /replicationPeerIpFor\(([^,]+), [^)]+\)/, 'undefined')).not.toEqual([]);
        expect(
          mutate(file, /replicationPeerIpFor\(([^,]+), [^)]+\)/, 'replicationPeerIpFor($1, x)'),
        ).not.toEqual([]);
        expect(mutate(file, /\breplicationPeerIp(\s*[:,])/, 'peerIpUnused$1')).not.toEqual([]);
      },
    );

    it.each([
      [
        'src/lib/deploy/k8s/k3s.js',
        'the field set to something else, the read beside it',
        /replicationPeerIp: replicationPeerIpFor\(/,
        'replicationPeerIp: undefined, unread: replicationPeerIpFor(',
      ],
      [
        'src/lib/iac/converge-cluster.js',
        'the shorthand replaced by another value',
        /^(\s*)replicationPeerIp,$/m,
        '$1replicationPeerIp: undefined,',
      ],
      [
        'src/lib/iac/converge-cluster.js',
        'the read assigned to another variable',
        /\breplicationPeerIp = replicationPeerIpFor\(/,
        'const unread = replicationPeerIpFor(',
      ],
    ])('%s: %s fails', (file, _what, from, to) => {
      expect(mutate(file, from, to)).toContainEqual(
        expect.stringContaining("programConfig's replicationPeerIp is not what"),
      );
    });
  });
});

/**
 * What is wrong with one compose-ha build site: its config must hand the
 * program `replicationPeerIp: replicationPeerIpFor(<record>, S)`, where S is
 * the stack the program is built for (its `environment`), and the up that
 * runs the program must run S. A compose-ha deploy builds both sides' programs
 * in one function, so each is read from its own call.
 */
function composePeerProblems(site: Site): string[] {
  const where = `${site.file}:${site.line} (${site.fn})`;
  const stack = /(?<![\w$.])environment:\s*([^,\n]+),/.exec(site.args)?.[1]?.trim();
  if (!stack) return [`${where}: the program's environment (its stack) is not read`];
  const problems: string[] = [];
  const reads = findCalls(site.args, ['replicationPeerIpFor']);
  if (reads.length !== 1) {
    problems.push(`${where}: ${reads.length} replicationPeerIpFor( calls, want 1`);
  } else if (reads[0].args[1] !== stack) {
    problems.push(`${where}: the peer is read for ${reads[0].args[1]}, the program is ${stack}`);
  }
  if (!/(?<![\w$.])replicationPeerIp:\s*replicationPeerIpFor\(/.test(site.args)) {
    problems.push(`${where}: replicationPeerIp is not what replicationPeerIpFor( returned`);
  }
  const program = /(?:const|let)\s+([\w$]+)\s*=\s*await\s+[\w$.]+$/.exec(
    site.fnText.slice(0, site.at),
  )?.[1];
  const ups = findCalls(site.fnText, ['upStack']).filter((u) => u.args[1] === program);
  if (ups.length !== 1) {
    problems.push(`${where}: ${ups.length} upStack( calls run ${program ?? 'the program'}, want 1`);
  } else if (ups[0].args[0] !== stack) {
    problems.push(`${where}: the program is ${stack}, the up runs ${ups[0].args[0]}`);
  }
  return problems;
}

describe('every compose-ha program build site declares the peer from the one helper', () => {
  const sites = sourceFiles(join(REPO_ROOT, 'src'), {
    exts: ['.js', '.mjs'],
    relativeTo: REPO_ROOT,
  })
    .filter((file) => readRepoFile(file).includes('getComposeProgram'))
    .flatMap((file) => buildSitesIn(file, readRepoFile(file), 'getComposeProgram'));
  const HA_FILE = 'src/lib/deploy/effects/compose-ha.js';
  const haSites = sites.filter((s) => s.file === HA_FILE);

  // Single compose's stack has no peer (replicationPeerIpFor is undefined
  // for it), so its program declares no rule and reads none.
  it("the build sites are single compose's one and compose-ha's two", () => {
    expect(sites.map((s) => `${s.file} ${s.fn}`).sort()).toEqual([
      `${HA_FILE} haProvisionServers`,
      `${HA_FILE} haProvisionServers`,
      'src/lib/deploy/effects/index.js provisionServer',
    ]);
  });

  it.each(haSites.map((s) => [`${s.file}:${s.line}`, s] as const))(
    '%s reads replicationPeerIpFor for the stack it builds and ups',
    (_where, site) => {
      expect(composePeerProblems(site)).toEqual([]);
    },
  );

  // The pin bites: each site fails the moment its read goes or drifts.
  describe('bite', () => {
    const mutated = (site: Site, part: 'args' | 'fnText', from: RegExp, to: string) => {
      const text = site[part].replace(from, to);
      expect(text, `${site.file}:${site.line}: the mutation applies`).not.toBe(site[part]);
      return composePeerProblems({ ...site, [part]: text });
    };

    it.each(haSites.map((s) => [`${s.file}:${s.line}`, s] as const))(
      '%s: no read, a read for another stack, another field or another up all fail',
      (_where, site) => {
        expect(mutated(site, 'args', /replicationPeerIpFor\([^)]+\)/, 'undefined')).not.toEqual([]);
        expect(
          mutated(
            site,
            'args',
            /replicationPeerIpFor\(([^,]+), [^)]+\)/,
            'replicationPeerIpFor($1, x)',
          ),
        ).not.toEqual([]);
        expect(mutated(site, 'args', /\breplicationPeerIp:/, 'peerIpUnused:')).not.toEqual([]);
        // Each program handed to the other stack's up.
        expect(
          mutated(site, 'fnText', /(upStack\(`\$\{environment\}-)(primary|standby)(`)/g, '$1x$3'),
        ).not.toEqual([]);
      },
    );
  });
});
