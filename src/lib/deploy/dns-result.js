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
 */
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
