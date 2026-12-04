/**
 * What the e2e lifecycle asserts about an HA environment's replication
 * firewall rule (UDP 51821 from the peer's recorded database address, read by
 * replicationPeerIpFor), from the outside, on both HA tiers. The firewall read
 * (checkReplicationFirewalls) asks each side's firewall for the other side's
 * address; what a k8s-ha scale's ups did is read from the scale's output
 * (checkScaleUpsKeptReplicationRule). Which writer each read proves, per step
 * and provider: docs/internals.md, "The HA replication firewall rule".
 *
 * Firewalls and markers are named by STACK (`<project>-<stack>-firewall`,
 * `scale.k8s.<stack>`): a failover swaps the roles, never the stacks. The
 * non-HA tiers run none of these checks.
 */
import { isHATier, isK8sTier } from '../../../src/lib/deploy/tier-registry.js';
import {
  parseReplicationRuleNotices,
  replicationPeerIpFor,
} from '../../../src/lib/iac/program-inputs.js';
import { parsePerfLines } from '../metrics/reporter.js';
import type { VerificationResult } from '../scenarios/types.js';

/** The slice of a provider the firewall read needs. */
export interface ReplicationFirewallProvider {
  findFirewallByName(name: string): Promise<object | null>;
  buildReplicationFirewallRules(firewall: object, peerIp: string): unknown[] | null;
}

type HaSideRecord = { stack?: string; dbIp?: string } & Record<string, unknown>;

/** The slice of `environments[env]` the checks need. */
export type HaEnvRecord = { ha?: { primary?: HaSideRecord; standby?: HaSideRecord } } & Record<
  string,
  unknown
>;

/** One side: its stack, and the peer address its firewall must admit or why there is none. */
type Side = { stack: string; peerIp: string } | { stack: string; problem: string };

/** Each side's stack and its peer's recorded database address. */
function sidesOf(envName: string, envConfig: HaEnvRecord): Side[] {
  return (['primary', 'standby'] as const).map((role) => {
    const stack = envConfig.ha?.[role]?.stack ?? `${envName}-${role}`;
    try {
      const peerIp = replicationPeerIpFor(envConfig, stack);
      return peerIp
        ? { stack, peerIp }
        : { stack, problem: `stack ${stack}: the record holds no database address for its peer` };
    } catch (err) {
      return { stack, problem: err instanceof Error ? err.message : String(err) };
    }
  });
}

/**
 * Check each side's firewall admits the other side's recorded database node.
 * Never throws: an unreadable firewall, a missing peer address or a rule that
 * is not there is a failed result naming the stack and the expected address.
 */
export async function checkReplicationFirewalls(opts: {
  provider: ReplicationFirewallProvider | null;
  projectName: string;
  envName: string;
  envConfig: HaEnvRecord;
}): Promise<VerificationResult[]> {
  const { provider, projectName, envName, envConfig } = opts;
  const results: VerificationResult[] = [];
  for (const side of sidesOf(envName, envConfig)) {
    const { stack } = side;
    const checkName = `replication_firewall:${stack}`;
    const firewallName = `${projectName}-${stack}-firewall`;
    const fail = (errorMessage: string): VerificationResult => ({
      checkName,
      status: 'fail',
      errorMessage,
      details: { stack, firewallName },
    });
    if ('problem' in side) {
      results.push(fail(side.problem));
      continue;
    }
    const { peerIp } = side;
    if (!provider) {
      results.push(fail(`stack ${stack}: no provider instance to read ${firewallName} with`));
      continue;
    }
    try {
      const firewall = await provider.findFirewallByName(firewallName);
      if (!firewall) {
        results.push(fail(`stack ${stack}: firewall ${firewallName} not found or unreadable`));
        continue;
      }
      const missing = provider.buildReplicationFirewallRules(firewall, peerIp) !== null;
      results.push(
        missing
          ? fail(
              `stack ${stack}: firewall ${firewallName} does not admit UDP 51821 from the peer database node ${peerIp}`,
            )
          : { checkName, status: 'pass', details: { stack, firewallName, peerIp } },
      );
    } catch (err) {
      results.push(
        fail(
          `stack ${stack}: reading ${firewallName} threw: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
  }
  return results;
}

/** A firewall resource's `<Type>` in a per-resource marker. */
const FIREWALL_TYPE = /Firewall|SecurityGroup/;

/**
 * Check each side's scale up kept the replication rule, from the scale CLI's
 * output. Its converge must say it declares the rule from the peer the record
 * names. Where `rulesReadBackInPlace`, its up must also have changed no
 * firewall resource. A side whose up left no `scale.k8s.<stack>.upStack`
 * marker fails too: with perf tracing off, or no up run, an absent firewall
 * marker would prove nothing.
 */
export function checkScaleUpsKeptReplicationRule(opts: {
  /** The scale CLI's stdout and stderr. */
  output: string;
  envName: string;
  envConfig: HaEnvRecord;
  /** The provider's K8S_FIREWALL_RULES_READ_BACK_IN_PLACE. */
  rulesReadBackInPlace: boolean;
}): VerificationResult[] {
  const perf = parsePerfLines(opts.output).map((e) => e.name);
  const declared = parseReplicationRuleNotices(opts.output);
  return sidesOf(opts.envName, opts.envConfig).map((side) => {
    const { stack } = side;
    const checkName = `scale_up_kept_replication_rule:${stack}`;
    const fail = (errorMessage: string): VerificationResult => ({
      checkName,
      status: 'fail',
      errorMessage,
      details: { stack },
    });
    if ('problem' in side) return fail(side.problem);
    const { peerIp } = side;
    const stem = `scale.k8s.${stack}.upStack`;
    if (!perf.includes(stem)) {
      return fail(
        `stack ${stack}: no [perf] ${stem} marker, so the scale's up was not read for a ` +
          `firewall change (expected peer database node ${peerIp})`,
      );
    }
    const said = declared.get(stack);
    if (said !== peerIp) {
      return fail(
        `stack ${stack}: the scale's converge ${said ? `declared the rule from ${said}` : 'declared no replication rule'}, ` +
          `not from the peer database node ${peerIp}, so its up reset the firewall without it`,
      );
    }
    const changed = perf
      .filter((name) => name.startsWith(`${stem}.resource.`))
      .map((name) => name.slice(`${stem}.resource.`.length))
      .filter((resource) => {
        const [type, name] = resource.split('.');
        return name !== undefined && FIREWALL_TYPE.test(type);
      });
    if (changed.length > 0 && opts.rulesReadBackInPlace) {
      return fail(
        `stack ${stack}: the scale's up changed ${changed.join(', ')}, so its program did not ` +
          `declare the rules REST wrote (UDP 51821 from the peer database node ${peerIp} among them)`,
      );
    }
    return {
      checkName,
      status: 'pass',
      details: { stack, peerIp, ...(changed.length > 0 && { rewrote: changed }) },
    };
  });
}

/**
 * The checks verify-scale adds for `mode`: on both HA tiers, replication and
 * the firewall read; on k8s-ha, on a provider whose program declares its
 * rules inline (`OPERATOR_RULES_AFTER_UP === false`), also what the scale's
 * ups kept (a compose-ha scale runs no up). None for the non-HA tiers. The
 * checks are injected so the gating is testable without SSH or a cloud.
 */
export async function runScaleHaChecks(opts: {
  mode: string;
  inlineFirewallRules: boolean;
  replication: () => Promise<VerificationResult[]>;
  firewalls: () => Promise<VerificationResult[]>;
  scaleUps: () => VerificationResult[];
}): Promise<VerificationResult[]> {
  if (!isHATier(opts.mode)) return [];
  return [
    ...(await opts.replication()),
    ...(await opts.firewalls()),
    ...(isK8sTier(opts.mode) && opts.inlineFirewallRules ? opts.scaleUps() : []),
  ];
}

/** The firewall read verify-failover and reconverge-deploy add: both HA tiers. */
export async function runHaFirewallChecks(opts: {
  mode: string;
  firewalls: () => Promise<VerificationResult[]>;
}): Promise<VerificationResult[]> {
  if (!isHATier(opts.mode)) return [];
  return opts.firewalls();
}
