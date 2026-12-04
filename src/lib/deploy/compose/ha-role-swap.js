/**
 * Compose-HA role swap: the detector, and the role-aware reconverge plan.
 *
 * A pair is saved as both HA tiers save it (resolvePair): `ha.primary` /
 * `ha.standby` name the stack serving each role, and failover only swaps
 * those (swapHaRoles). Entry names, stacks and WireGuard addresses keep their
 * birth identity (R11: re-addressing would recreate the primary's db).
 * `vibecarbon deploy` then reconverges by role (R12, `planComposeHaReconverge`):
 * the promoted node stays primary and is never stopped or reseeded; the retired
 * node is rebuilt as standby from it. It requires no failover journal, the
 * promoted node out of recovery, and DNS on it. Until streaming is verified,
 * `lastFailover` stays set and another failover or standby re-seed refuses.
 * No I/O here: readers are injected, and it runs before any infra mutation.
 * Why: docs/decisions/2026-12-02-one-saved-shape-for-an-ha-pair-one-reader-one-role-swap.md
 */

import { resolvePair } from '../../cli/resolve-primary.js';
import {
  assertNoFailoverInFlight,
  failoverInFlightNextStep,
  swappedSinceLastDeploy,
} from '../failover-guard.js';
import { tierOrNull } from '../tier-registry.js';

/** The two Pulumi stack suffixes a compose-HA environment is born with. */
const STACKS = ['primary', 'standby'];

/**
 * The stack a servers[] entry (or a resolvePair side) was born as, as its
 * suffix: 'primary' or 'standby', from the entry's recorded `stack`.
 *
 * @param {{stack?: string}|undefined} entry
 * @param {string} _projectName
 * @param {string} environment
 * @returns {'primary'|'standby'|null}
 */
export function composeHaStackOf(entry, _projectName, environment) {
  return STACKS.find((stack) => entry?.stack === `${environment}-${stack}`) ?? null;
}

/**
 * Detect an active compose-HA failover role swap in a persisted environment:
 * the role primary is the node born as the standby stack. Anything less (a
 * pair not on record, any other tier) returns null, because refusing a deploy
 * on a guess is its own outage.
 *
 * @param {object} args
 * @param {string} args.projectName
 * @param {string} args.environment
 * @param {object} args.envConfig - the environment's PERSISTED config
 * @returns {null | {
 *   environment: string,
 *   byStack: { primary: {ip: string|null, role: string, name: string|null},
 *              standby: {ip: string|null, role: string, name: string|null} },
 *   lastFailover: string|null,
 * }}
 */
export function detectComposeHaRoleSwap({ projectName, environment, envConfig } = {}) {
  if (tierOrNull(envConfig) !== 'compose-ha') return null;
  const pair = resolvePair(envConfig, { env: environment });
  if (!pair?.primary || !pair.standby) return null;
  const primaryStack = composeHaStackOf(pair.primary, projectName, environment);
  const standbyStack = composeHaStackOf(pair.standby, projectName, environment);
  if (primaryStack !== 'standby' || standbyStack !== 'primary') return null;
  const node = (side) => ({ ip: side.ip ?? null, role: side.role, name: side.name ?? null });
  return {
    environment,
    byStack: { primary: node(pair.standby), standby: node(pair.primary) },
    lastFailover: envConfig.lastFailover ?? null,
  };
}

/**
 * The way back to two nodes after a compose-HA failover: one deploy. The one
 * place this path is spelled, so the failover refusal, its recovery lines and
 * restore's skip all name the same command.
 *
 * @param {string} environment
 * @returns {string[]}
 */
const COMPOSE_HA_SWAPPED_RECOVERY = (environment) => [
  `Run \`vibecarbon deploy ${environment}\` to get back to two nodes: it keeps the promoted node`,
  'serving as the primary and rebuilds the retired node as the new standby from it,',
  'with no downtime.',
];

/**
 * Render the failover refusal (R4). Until a deploy reconverges, the node with
 * role standby is the retired node, frozen at the failover and not replicating:
 * promoting it would serve a database missing every write since.
 */
function composeHaFailoverRefusalMessage(detail) {
  const { environment, byStack, lastFailover } = detail;
  const liveIp = byStack.standby.ip ?? '(ip unknown)';
  const retiredIp = byStack.primary.ip ?? '(ip unknown)';
  return [
    `Failover refused: "${environment}" already failed over, and no deploy has rebuilt the retired node as the standby yet.`,
    '',
    `  Live node      ${liveIp.padEnd(16)}role "${byStack.standby.role}", born as Pulumi stack "${environment}-standby"`,
    `  Retired node   ${retiredIp.padEnd(16)}role "${byStack.primary.role}", born as Pulumi stack "${environment}-primary"`,
    ...(lastFailover ? [`  Last failover  ${lastFailover}`] : []),
    '',
    `The retired node ${retiredIp} is frozen at the last failover and does not replicate,`,
    'so a second failover would promote a database missing every write since.',
    '',
    ...COMPOSE_HA_SWAPPED_RECOVERY(environment),
  ].join('\n');
}

/**
 * Failover's entry guard. Throws when the environment failed over and no deploy
 * has reconverged it (`lastFailover` is cleared only by a reconverge that
 * verified streaming); returns silently otherwise, including on a swapped pair
 * a deploy already rebuilt, where the reseed dials the role primary's address.
 * Called from failoverComposeHA before any ssh call.
 *
 * @param {{ projectName: string, environment: string, envConfig: object }} args
 */
export function assertNoComposeHaRoleSwap({ projectName, environment, envConfig }) {
  const detail = detectComposeHaRoleSwap({ projectName, environment, envConfig });
  if (!detail || !envConfig?.lastFailover) return;
  throw new Error(composeHaFailoverRefusalMessage(detail));
}

/**
 * The recovery steps `vibecarbon failover` prints after a compose-HA swap.
 * Shares COMPOSE_HA_SWAPPED_RECOVERY with the refusal so the two cannot drift.
 *
 * @param {{envName: string, promotedIp: string, retiredIp: string}} args
 * @returns {string[]}
 */
export function composeHaFailoverRecoveryInstructions({ envName, promotedIp, retiredIp }) {
  return [
    `1. ${promotedIp} is now the primary, every write from here on lands there.`,
    `2. Fix the issue on the retired node (${retiredIp}) but keep it out of service: its`,
    '   database is frozen at the moment of the failover. The moment it answers again, run',
    `   \`vibecarbon status ${envName}\`: that fences it (backups and writes refused) before`,
    '   its own backup cron or WAL archiver can push.',
    `3. Run \`vibecarbon deploy ${envName}\` once ${retiredIp} answers: it keeps ${promotedIp}`,
    `   serving as the primary and rebuilds ${retiredIp} as the new standby from it.`,
  ];
}

/**
 * How to resync a compose-HA standby that restore's re-seed did not (or must
 * not) bring back. `vibecarbon deploy` is the resync in every case: on a failed
 * over environment it is the role-aware reconverge. A failover still in flight
 * has to finish first.
 *
 * @param {{projectName: string, environment: string, envConfig: object}} args
 * @returns {string}
 */
export function composeHaStandbyResyncHint({ projectName, environment, envConfig }) {
  if (envConfig?.ha?.failoverInFlight) {
    return (
      `A failover is still in flight: ${failoverInFlightNextStep(environment)}, ` +
      `then run \`vibecarbon deploy ${environment}\` to rebuild the standby.`
    );
  }
  if (
    detectComposeHaRoleSwap({ projectName, environment, envConfig }) ||
    swappedSinceLastDeploy(envConfig)
  ) {
    return (
      `Run \`vibecarbon deploy ${environment}\`: it rebuilds the standby from the primary by ` +
      'role, with no downtime.'
    );
  }
  return `Run \`vibecarbon deploy ${environment}\` to resync the standby.`;
}

/** The fields of a servers[] entry a reconverge carries, plus its stack. */
function reconvergeNode(entry, stack) {
  return {
    ip: entry.ip ?? null,
    name: entry.name ?? null,
    id: entry.id ?? null,
    region: entry.region ?? null,
    serverType: entry.serverType ?? null,
    firewallId: entry.firewallId ?? null,
    stack,
  };
}

/**
 * Classify a compose-HA deploy (R12): null for a pair that has not failed over
 * since its last deploy and whose roles match its stacks (the normal deploy),
 * otherwise the role mapping the deploy converges to. `promoted` is the node the
 * persisted roles call primary, `retired` the other; each keeps its stack.
 *
 * A swapped pair stays a reconverge on every later deploy too (its roles never
 * match its stacks again), which is idempotent: the reseed is skipped while the
 * standby streams from the primary.
 *
 * @param {{ projectName: string, environment: string, envConfig: object }} args
 * @returns {null | { promoted: object, retired: object }}
 * @throws one line naming `vibecarbon failover` while a failover journal is set
 */
export function planComposeHaReconverge({ projectName, environment, envConfig } = {}) {
  if (tierOrNull(envConfig) !== 'compose-ha') return null;
  assertNoFailoverInFlight({ environment, envConfig });
  const swapped = detectComposeHaRoleSwap({ projectName, environment, envConfig });
  if (!swapped && !swappedSinceLastDeploy(envConfig)) return null;

  const pair = resolvePair(envConfig, { env: environment });
  const promoted = pair?.primary?.entry;
  const retired = pair?.standby?.entry;
  if (!promoted || !retired) return null;
  // Stack identity must be read, never assumed: it picks each stack's Pulumi
  // location and each node's tunnel address.
  const promotedStack = composeHaStackOf(promoted, projectName, environment);
  const retiredStack = composeHaStackOf(retired, projectName, environment);
  if (!promotedStack || !retiredStack) return null;
  return {
    promoted: reconvergeNode(promoted, promotedStack),
    retired: reconvergeNode(retired, retiredStack),
  };
}

/**
 * The reseed-target guard: refuse to wipe a node that may be the serving
 * primary, out of recovery with DNS pointing at it. The target is the retired
 * node by construction; this catches a config that says otherwise.
 *
 * @param {object} args
 * @param {string} args.environment
 * @param {{ ip: string }} args.target - the node about to be reseeded
 * @param {{ inRecovery: boolean|null }} args.state - its replica state
 * @param {string|null} args.domain
 * @param {string[]} args.dnsAnswer - the domain's A records
 */
export function assertReseedTargetNotServing({ environment, target, state, domain, dnsAnswer }) {
  if (state?.inRecovery === false && domain && dnsAnswer.includes(target.ip)) {
    throw new Error(
      `Refusing to reseed ${target.ip}: it is out of recovery and ${domain} resolves to it, so it ` +
        `may be the serving primary. point DNS at the promoted primary only, then rerun ` +
        `vibecarbon deploy ${environment}`,
    );
  }
}

/**
 * The reconverge preconditions (R12), read before any infra mutation: the
 * promoted node is out of recovery, DNS points at it, and the retired node is
 * not serving. Throws one line naming the cause and the fix. The DNS check
 * guards the reseed only, so an already rebuilt retired node skips it. Managed
 * DNS is repointed here (`repointDns`, read back through the provider's API),
 * since a failed failover flip has no other CLI path back; that read-back is
 * what the reseed guard reads. Manual DNS refuses, naming the records to set.
 *
 * @param {object} args
 * @param {{ promoted: { ip: string }, retired: { ip: string } }} args.plan
 * @param {string} args.environment
 * @param {string|null} args.domain
 * @param {(ip: string) => Promise<{ inRecovery: boolean|null, systemIdentifier?: string|null, receiverStatus?: string|null }>} args.readState
 * @param {(hostname: string) => Promise<string[]>} args.resolveA
 * @param {((ip: string) => Promise<{ ok: boolean, reason?: string }>)|null} [args.repointDns]
 * @returns {Promise<{ dnsAnswer: string[]|null }>} the A records the reseed guard
 *   should read (null: no reseed is due, or no domain)
 */
export async function assertComposeHaReconvergeReady({
  plan,
  environment,
  domain,
  readState,
  resolveA,
  repointDns = null,
}) {
  const refuse = (cause) => {
    throw new Error(`Refusing to reconverge "${environment}": ${cause}`);
  };
  const { promoted, retired } = plan;
  const promotedState = await readState(promoted.ip);
  if (promotedState?.inRecovery == null) {
    refuse(
      `could not read the promoted primary's recovery state (${promoted.ip}). check its db is ` +
        `up, then rerun vibecarbon deploy ${environment}`,
    );
  }
  if (promotedState.inRecovery === true) {
    refuse(
      `the promoted node ${promoted.ip} is still in recovery, so the failover never finished ` +
        `promoting it. run \`vibecarbon failover ${environment}\` to finish it, then deploy`,
    );
  }
  if (!domain) return { dnsAnswer: null };
  const retiredState = await readState(retired.ip);
  const rebuilt =
    retiredState?.inRecovery === true &&
    retiredState.receiverStatus === 'streaming' &&
    !!retiredState.systemIdentifier &&
    retiredState.systemIdentifier === promotedState.systemIdentifier;
  if (rebuilt) return { dnsAnswer: null };

  let dnsAnswer;
  if (repointDns) {
    const flip = await repointDns(promoted.ip);
    if (!flip?.ok) {
      refuse(
        `could not point ${domain} at the promoted primary ${promoted.ip} (${flip?.reason ?? 'unknown'}), ` +
          `and the retired node is rebuilt only once DNS stops sending clients to it. fix the ` +
          `DNS provider or token, then rerun vibecarbon deploy ${environment}`,
      );
    }
    dnsAnswer = [promoted.ip];
  } else {
    try {
      dnsAnswer = (await resolveA(domain)) ?? [];
    } catch {
      dnsAnswer = [];
    }
    if (!dnsAnswer.includes(promoted.ip)) {
      refuse(
        `${domain} resolves to ${dnsAnswer.join(', ') || 'nothing'}, not the promoted primary ` +
          `${promoted.ip}, so the failover's DNS flip has not landed. point the A records for ` +
          `${domain} (apex and *.${domain}) at ${promoted.ip}, then rerun vibecarbon deploy ` +
          `${environment}`,
      );
    }
  }
  assertReseedTargetNotServing({
    environment,
    target: retired,
    state: retiredState,
    domain,
    dnsAnswer,
  });
  return { dnsAnswer };
}
