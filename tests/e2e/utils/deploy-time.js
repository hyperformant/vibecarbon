/**
 * What a cold deploy's budget measures, read from its `[perf]` lines. One
 * module, so the check (tests/e2e/checks/deploy-budget.ts) and the calibrator
 * (scripts/calibrate-deploy-budgets.js) measure the same quantity.
 *
 * `deploy.total` holds two waits that are not the deploy's work: the TLS
 * first look (`deploy.tls.ready` plus `deploy.tls.snapshot`) and the
 * provider's server create (`[perf] <stem>.resource.<Type>.<name>`,
 * lib/iac/resource-timing.js). Only the longest server create comes out:
 * creates run in parallel, so if our code serialized them again (ff9a3a00
 * once did) the extra time still counts against the deploy.
 */

import { timedTypeName } from '../../../src/lib/iac/resource-timing.js';
import { getProviderClass } from '../../../src/lib/providers/index.js';

const TLS_FIRST_LOOK = new Set(['deploy.tls.ready', 'deploy.tls.snapshot']);

/**
 * The `<Type>` a provider's server creates are timed under, from the server
 * type it declares (SERVER_RESOURCE_TYPE): `Server` on Hetzner, `Droplet` on
 * DigitalOcean.
 *
 * @param {string} provider
 * @returns {string}
 */
export function serverTimingType(provider) {
  const token = getProviderClass(provider).SERVER_RESOURCE_TYPE;
  if (!token) throw new Error(`provider ${provider} declares no SERVER_RESOURCE_TYPE`);
  return timedTypeName(token);
}

/**
 * The `[perf]` name of one of the provider's server creates during a deploy:
 * `deploy.<stem>.resource.<Type>.<name>`.
 *
 * @param {string} provider
 * @returns {RegExp}
 */
export function serverCreatePattern(provider) {
  return new RegExp(`^deploy\\..+\\.resource\\.${serverTimingType(provider)}\\.[^.]+$`);
}

/**
 * The deploy's times in ms, from its `[perf]` entries.
 *
 * `ownedMs` (deploy.total minus the TLS first look and the longest server
 * create) and `endToEndMs` (deploy.total minus the longest server create) are
 * null when either marker they need is missing: a cold deploy always creates
 * its servers, so a log without a server create cannot tell the provider's
 * wait from ours, and is never measured as if it had none.
 *
 * @param {ReadonlyArray<{ name: string, ms: number }>} perf
 * @param {string} provider
 * @returns {{
 *   totalMs: number | null,
 *   tlsMs: number,
 *   serverCreate: { name: string, ms: number } | null,
 *   ownedMs: number | null,
 *   endToEndMs: number | null,
 * }}
 */
export function deployTimes(perf, provider) {
  const isServerCreate = serverCreatePattern(provider);
  let totalMs = null;
  let tlsMs = 0;
  let serverCreate = null;
  for (const { name, ms } of perf) {
    if (name === 'deploy.total') totalMs = Math.max(totalMs ?? ms, ms);
    else if (TLS_FIRST_LOOK.has(name)) tlsMs += ms;
    else if (isServerCreate.test(name) && ms > (serverCreate?.ms ?? -1)) {
      serverCreate = { name, ms };
    }
  }
  const measured = totalMs !== null && serverCreate !== null;
  return {
    totalMs,
    tlsMs,
    serverCreate,
    ownedMs: measured ? totalMs - tlsMs - serverCreate.ms : null,
    endToEndMs: measured ? totalMs - serverCreate.ms : null,
  };
}
