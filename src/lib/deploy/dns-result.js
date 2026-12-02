/**
 * The deploy-side consumer of a DNS backend's setupSimple / setupHA result.
 *
 * Those functions never throw: a refused record write comes back as
 * `{ success: false, error }`. A caller that ignores the result prints "DNS A
 * record set" over a write the provider refused, and the deploy runs on to a
 * certificate and health probe that can never pass. Every caller goes through
 * here so a refused write fails the deploy with a one-line cause. A
 * health-check-only refusal is not a failure: the backend warns and still
 * reports success.
 *
 * It also holds the two record writers built on that rule: writeApexRecord
 * (compose and single k8s) and writeHaRecords (compose-ha and k8s-ha).
 */
import {
  DNS_PROVIDERS,
  getDnsProvider,
  haHealthCheckName,
  hasAutomatedDns,
} from '../dns-provider.js';
import { perfAsync } from '../perf.js';

/**
 * @param {{ success?: boolean, error?: string }|null|undefined} result
 * @param {string} what - what was being set up, e.g. "DNS A record for app.example.com"
 * @returns {object} the result, when it succeeded
 * @throws {Error} one line naming what failed and why
 */
export function requireDnsSetup(result, what) {
  if (result?.success === false) {
    throw new Error(`${what} was not set: ${result.error || 'the DNS provider refused the write'}`);
  }
  return result;
}

/**
 * Write a domain's apex and wildcard records at one address, once. Compose
 * and single-cluster k8s make this same write: after the 0.0.0.0 warm-up
 * write of the same record has settled (never race it), gated on
 * { domain, dnsProvider, serverIp } under the caller's own step name, and a
 * refused write is thrown.
 *
 * What differs stays with each caller: `step` (both names are on disk in
 * every project's state file) and `write`, the call to the backend, because
 * each shows progress its own way.
 *
 * @param {{
 *   step: string,
 *   domain: string,
 *   dnsProvider: string,
 *   ip: string,
 *   state: import('./state.js').StateTracker,
 *   dnsWarmupPromise: Promise<unknown>,
 *   getDnsProvider: (id: string) => Promise<object>,
 *   write: (setupSimple: Function) => Promise<{ success?: boolean, error?: string }>,
 * }} o
 * @returns {Promise<{written: boolean}>} written: false when the gate skipped it
 */
export async function writeApexRecord({
  step,
  domain,
  dnsProvider,
  ip,
  state,
  dnsWarmupPromise,
  getDnsProvider,
  write,
}) {
  await perfAsync('deploy.dns.warm', async () => {
    await dnsWarmupPromise;
  });
  const inputs = { domain, dnsProvider, serverIp: ip };
  if (state.shouldSkip(step, inputs)) return { written: false };
  state.startStep(step, inputs);
  const { setupSimple } = await getDnsProvider(dnsProvider);
  requireDnsSetup(
    await perfAsync('deploy.dns.create', () => write(setupSimple)),
    `DNS A record for ${domain}`,
  );
  state.completeStep(step, { serverIp: ip });
  return { written: true };
}

/**
 * Whether an HA deploy writes its records itself: a domain, a managed DNS
 * provider, and that provider's token and zone id.
 *
 * @param {{ domain?: string|null, dnsProvider?: string|null, dnsToken?: string|null,
 *   dnsZoneId?: string|null }} dns
 * @returns {boolean}
 */
export const writesHaRecords = ({ domain, dnsProvider, dnsToken, dnsZoneId }) =>
  Boolean(domain && hasAutomatedDns(dnsProvider) && dnsToken && dnsZoneId);

/**
 * The one line an HA deploy prints when its managed DNS provider has no token
 * or zone id to write the records with: the operator sets them by hand.
 *
 * @param {string} dnsProvider
 * @returns {string}
 */
export const haRecordsSkipped = (dnsProvider) =>
  `${DNS_PROVIDERS[dnsProvider].name} HA DNS skipped (missing token or zone id): configure DNS manually`;

/**
 * The address a node's records point at: a k8s side's ingress IP (its
 * floating IP, or on DigitalOcean and Vultr its master's own, recorded on
 * the node as `ingressIp`), else the node's own IP (a compose server).
 *
 * @param {{ ip?: string, ingressIp?: string }} node
 * @returns {string|undefined}
 */
export const haRecordTarget = (node) => node.ingressIp || node.ip;

/**
 * Write an HA pair's records, both HA tiers' one writer: the provider's
 * setupHA puts the apex and wildcard at the role primary, and on Cloudflare
 * one health check per node, named by the node's stack (haHealthCheckName,
 * the names destroy deletes), so a failover that swaps the roles keeps each
 * name. It waits for the 0.0.0.0 warm-up write of the same apex record first
 * (never race it), and a refused write throws: a deploy must not run on to a
 * certificate and health probe that can never pass. What a caller does around
 * it stays its own: k8s-ha records the targets on disk before the write,
 * compose-ha did at persist-pending-config.
 *
 * @param {{ projectName: string, domain: string, dnsProvider: string, dnsToken: string,
 *   dnsZoneId: string }} dns
 * @param {Array<{ role: string, stack: string, ip?: string, ingressIp?: string }>} nodes
 *   the deploy's nodes: the pair's role primary and role standby
 * @param {{ warmup?: Promise<unknown>, onProgress?: (msg: string) => void }} [opts]
 *   onProgress: the caller owns the line, so setupHA starts no spinner of its own
 * @returns {Promise<{ primaryIp: string, standbyIp: string }>} where the records point
 */
export async function writeHaRecords(dns, nodes, { warmup, onProgress } = {}) {
  const pair = ['primary', 'standby'].map((role) => nodes.find((n) => n.role === role));
  await warmup;
  const { setupHA } = await getDnsProvider(dns.dnsProvider);
  const result = await perfAsync('deploy.ha.dns.setup', () =>
    setupHA(
      dns.dnsToken,
      dns.dnsZoneId,
      dns.domain,
      pair.map((node) => ({
        healthCheck: haHealthCheckName(dns.projectName, node.stack),
        ip: haRecordTarget(node),
      })),
      { onProgress },
    ),
  );
  requireDnsSetup(
    result,
    `${DNS_PROVIDERS[dns.dnsProvider].name} HA DNS records for ${dns.domain}`,
  );
  return { primaryIp: haRecordTarget(pair[0]), standbyIp: haRecordTarget(pair[1]) };
}
