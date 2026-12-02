/**
 * Scenario-level env overrides for the e2e matrix.
 *
 * The baseline matrix (tests/config.ts) runs each cloud's scenarios on that
 * cloud's OWN native DNS backend (Hetzner on Hetzner DNS, DigitalOcean on
 * DigitalOcean DNS, and so on for all five), exercising every native DNS
 * path we ship. A run that wants one DNS backend for everything (to keep
 * DNS variance out of perf numbers, say) can pin every scenario to one
 * provider / one base domain:
 *
 *   E2E_DNS_PROVIDER=hetzner   → every scenario uses Hetzner DNS
 *   E2E_DOMAIN=carbonstack.dev → every scenario's base domain (env prefixes
 *                                still namespace subdomains: ci1.<domain>…)
 *
 * Both are no-ops when unset: the matrix keeps each cloud on its own DNS.
 */
import { DNS_PROVIDERS } from '../../../src/lib/dns-provider.js';

/**
 * DNS backends a run may be pinned to: the rows of the `DNS_PROVIDERS`
 * registry (src/lib/dns-provider.js), read and not copied, so a backend
 * added there can be pinned without an edit here (a hand-kept copy left
 * Scaleway out). `manual` is not a row: pinning the whole matrix to
 * hand-edited DNS is not a thing a run can do.
 *
 * Membership here is NOT a promise that the provider has an e2e base domain:
 * pinning to a backend with no entry in the domains map fails loudly in
 * `resolveBaseDomain` rather than silently producing `x.undefined`.
 */
const PROVIDERS: readonly string[] = Object.keys(DNS_PROVIDERS);

/** Force every scenario onto one DNS provider (E2E_DNS_PROVIDER). */
export function overrideDnsProvider<T extends { dnsProvider: string }>(
  scenarios: readonly T[],
  provider: string | undefined,
): readonly T[] {
  const p = provider?.trim();
  if (!p) return scenarios;
  if (!PROVIDERS.includes(p)) {
    throw new Error(`E2E_DNS_PROVIDER must be one of ${PROVIDERS.join(', ')}; got '${p}'`);
  }
  return scenarios.map((s) => ({ ...s, dnsProvider: p }));
}

/**
 * Base domain for a scenario: E2E_DOMAIN override, else the provider map.
 *
 * A DNS provider with no domains-map entry throws. It used to return
 * `undefined`, which the single caller (runner.ts) interpolated into the
 * scenario's domain — the scenario then provisioned against the literal
 * domain `<name>.undefined`, failing tens of minutes later at cert
 * issuance with an error naming neither the scenario nor the missing key.
 * Every DNS backend in `PROVIDERS` above needs a delegated zone before a
 * scenario can name it; this is where that debt comes due.
 */
export function resolveBaseDomain(
  domains: Readonly<Record<string, string | undefined>>,
  dnsProvider: string,
  domainOverride: string | undefined,
): string {
  const d = domainOverride?.trim();
  if (d) return d;
  const mapped = domains[dnsProvider];
  if (!mapped) {
    throw new Error(
      `No e2e base domain configured for DNS provider '${dnsProvider}' — ` +
        `add a '${dnsProvider}' entry to testConfig.e2e.domains (tests/config.ts) ` +
        `pointing at a delegated zone, or set E2E_DOMAIN to override every scenario. ` +
        `Configured: ${Object.keys(domains).join(', ') || '(none)'}.`,
    );
  }
  return mapped;
}
